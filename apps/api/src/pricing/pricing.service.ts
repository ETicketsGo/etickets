import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FeeMode } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { createHash } from 'node:crypto';
import { scheduleFingerprint } from './fee-schedule-fingerprint';
import {
  DEFAULT_FEE_TIERS,
  DEFAULT_PROCESSING_FEE_RATE,
  isCostRecovery,
  type ProcessingFeeRate,
  scheduleTiers,
  type FeeCalcResult,
  type FeePlace,
  type FeeTier,
} from './fee-calculator';
import { TaxClassificationError, type TaxPlace } from './tax-calculator';
import {
  appliedFeePolicy,
  calculateFeesWithPolicy,
  type AppliedFeePolicy,
  type FeePolicyContext,
  type FeePolicyRow,
} from './fee-policy';
import { FeePolicyResolver } from './fee-policy-resolver.service';
import { costRecoveryFeeMinorAsync } from './processing-cost';
import {
  isDefaultProcessingRate,
  ProcessingFeeSettingsService,
} from './processing-fee-settings.service';
import {
  TAX_PROVIDER,
  type TaxProvider,
  type TaxQuoteRequest,
  type TaxQuoteResult,
} from '../tax/tax-provider.interface';
import { AppException, ErrorCodes } from '../common/errors';
import { BUYER_SALE_NOT_OPEN, SALE_NOT_OPEN_REASON } from './cinema-policy/sale-eligibility';
import type { PolicyEffect } from './cinema-policy/apply-policy';

/** How `quote` may consult platform fee policies. See `PricingService.resolveFeeTiers`. */
export type FeePolicySelection = { context: FeePolicyContext } | { pinned: FeePolicyRow | null };

/** A quote, plus the platform fee policy that priced it when one did. */
export type PricedFees = FeeCalcResult & {
  /** Internal: which policy, for the booking snapshot. Strip before showing a buyer. */
  appliedFeePolicy?: AppliedFeePolicy;
  /** The schedule's booking fee for this order, before any cinema cap. */
  baseBookingFeeMinor?: number | null;
  /** How much of it the policy took off, before any cinema cap. */
  feeWaivedMinor?: number | null;
  /**
   * Fingerprint of the fee schedule that priced this (`scheduleFingerprint`). A quote hands it
   * to the buyer's client and the booking compares it, so a schedule published between the two
   * is refused rather than charged silently. Internal: stripped from the buyer's fee object.
   */
  feeScheduleVersion?: string;
  /**
   * The payment processing fee rate that priced `paymentFeeMinor` (percent + fixed part per
   * booking). Snapshotted on the booking so a later re-price uses the same rate.
   */
  paymentFeeRate?: ProcessingFeeRate;
};

/**
 * The quote's fee version: the booking-fee schedule's fingerprint, and the processing fee rate
 * when it is not the default. Left exactly as it was at the default rate, so a deploy (which
 * seeds the default) changes no version and refuses no checkout in flight; once an
 * administrator sets another rate, a quote made before the change is refused at booking and the
 * buyer re-quotes instead of being charged a fee they were not shown.
 */
export function feeVersion(scheduleVersion: string, rate: ProcessingFeeRate): string {
  if (isDefaultProcessingRate(rate)) return scheduleVersion;
  return createHash('sha256')
    .update(
      JSON.stringify(
        isCostRecovery(rate)
          ? [scheduleVersion, 'COST_RECOVERY', rate.provider]
          : [scheduleVersion, rate.percentBps, rate.fixedMinor],
      ),
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * The quote as a buyer may see it: the policy's KIND and the amount it took off, never its id,
 * version or order limit - those describe a commercial arrangement with the organizer.
 */
export function buyerFees(fees: PricedFees): FeeCalcResult & {
  feePolicyKind?: string;
  feeWaivedMinor?: number | null;
} {
  const {
    appliedFeePolicy: applied,
    baseBookingFeeMinor: _base,
    feeScheduleVersion: _version,
    ...rest
  } = fees;
  void _base;
  void _version;
  return applied ? { ...rest, feePolicyKind: applied.kind } : rest;
}

@Injectable()
export class PricingService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TAX_PROVIDER) private readonly tax: TaxProvider,
    private readonly config: ConfigService,
    /*
      ON THE END and optional, so every hand-built PricingService in a test keeps working and
      prices exactly as before (no policy). PricingModule always provides it, which the
      module-graph test pins.
    */
    @Optional() private readonly feePolicies?: FeePolicyResolver,
    /*
      Optional on the end for the same reason: a hand-built PricingService prices at the default
      processing rate (2%, no fixed part), as every booking did before the rate was per market.
    */
    @Optional() private readonly processingFees?: ProcessingFeeSettingsService,
  ) {}

  /** The market's live processing fee rate (the default when none is configured). */
  async processingRate(currency: string): Promise<ProcessingFeeRate> {
    return this.processingFees
      ? this.processingFees.rateFor(currency)
      : { ...DEFAULT_PROCESSING_FEE_RATE };
  }

  /**
   * Active fee tiers for one currency, cheapest band first.
   *
   * Filtering by currency is load-bearing, not tidiness. Fee amounts are integer MINOR
   * units, so a ₹5 booking fee and a $5 booking fee are stored as 500 each while meaning
   * entirely different sums, and the bands (₹0–₹199 vs $0–$1.99) do not correspond at all.
   * Before multi-currency rules existed this query returned every active rule regardless of
   * currency, which was harmless only because the table held nothing but INR. The moment
   * USD/CAD/AUD rows are seeded, an unfiltered query would interleave four currencies'
   * bands and charge whichever happened to match the subtotal first.
   *
   * Falls back to the built-in India defaults when a currency has no configured rules, which
   * preserves the previous behaviour for an empty table.
   */
  /**
   * The fee bands that apply where this sale is happening.
   *
   * ── WHY LOCATION AND NOT ONLY CURRENCY ─────────────────────────────────────────
   * Fees were selected by currency alone, which is not the unit anybody regulates. Several
   * Indian states cap what may be charged for booking a cinema ticket online, and the cap
   * differs by state — so one INR band cannot be correct for the whole country.
   *
   * ── THE MOST SPECIFIC BAND WINS, NOT THE MOST SPECIFIC SET ─────────────────────
   * Ordering (and the reason it changed) lives in `applicableTiers`, so live pricing and the
   * advertised "from" price cannot drift apart: both call it.
   */
  private async loadTiers(
    currency: string,
    place: FeePlace = {},
  ): Promise<{ tiers: FeeTier[]; feeScheduleVersion: string }> {
    const rules = await this.prisma.feeRule.findMany({
      where: { active: true, currency },
      orderBy: { minMinor: 'asc' },
    });
    // The fingerprint of every active band in the currency, not only the ones that applied
    // here: cheap, and any published change to the schedule changes it.
    const feeScheduleVersion = scheduleFingerprint(rules);
    if (rules.length === 0) return { tiers: DEFAULT_FEE_TIERS, feeScheduleVersion };
    return { tiers: scheduleTiers(rules, place), feeScheduleVersion };
  }

  /**
   * The bands that price this sale, and the platform fee policy (if any) that overrides them.
   *
   * Precedence: an EVENT policy, then an ORGANIZATION policy, then the schedule (`loadTiers`).
   * `pinned` re-prices an existing booking under the policy it was snapshotted with - or under
   * none, when it had none - and never looks for a new one: a booking does not gain or lose a
   * waiver because somebody changed the policies after it was priced.
   */
  async resolveFeeTiers(
    currency: string,
    place: FeePlace,
    feePolicy?: FeePolicySelection,
  ): Promise<{ tiers: FeeTier[]; policy: FeePolicyRow | null; feeScheduleVersion: string }> {
    const { tiers, feeScheduleVersion } = await this.loadTiers(currency, place);
    if (!feePolicy || !this.feePolicies) return { tiers, policy: null, feeScheduleVersion };
    if ('pinned' in feePolicy) return { tiers, policy: feePolicy.pinned, feeScheduleVersion };
    return {
      tiers,
      policy: await this.feePolicies.resolve(currency, feePolicy.context),
      feeScheduleVersion,
    };
  }

  /**
   * Compute fees (and any configured tax) for a quote using the currently active DB rules
   * for `currency`. Defaults to INR so existing callers that do not pass one behave exactly
   * as before — and with no tax rules configured, the result is identical to before tax
   * existed in this codebase.
   */
  /**
   * The provider's quote, with a ticket it cannot rate turned into a refusal.
   *
   * ── WHY A REFUSAL AND NOT A RATE ─────────────────────────────────────────────────
   * Where tax depends on what a ticket is (India's cinema, sport and performance rates), a
   * ticket with no classification, or one no active rule covers, used to be taxed at the 18%
   * catch-all - an assumed rate on a real customer's money. It now refuses with a stable code.
   *
   * The buyer reads the same "not open for online booking" sentence any unsellable show gives,
   * with the same `reason`, because the fix is the organizer's or the platform's and never
   * theirs; the code and the blockers say which, for the console and the logs.
   */
  private async quoteTax(request: TaxQuoteRequest): Promise<TaxQuoteResult> {
    try {
      return await this.tax.quote(request);
    } catch (err) {
      if (!(err instanceof TaxClassificationError)) throw err;
      throw new AppException(
        err.code === 'TAX_CLASSIFICATION_MISSING'
          ? ErrorCodes.TAX_CLASSIFICATION_MISSING
          : ErrorCodes.TAX_RULE_NOT_FOUND,
        BUYER_SALE_NOT_OPEN,
        HttpStatus.CONFLICT,
        {
          reason: SALE_NOT_OPEN_REASON,
          blockers: [err.code],
          // The categories involved, never a rate: there is no rate to report.
          categories: [...new Set(err.gaps.map((g) => g.category))],
        },
      );
    }
  }

  async quote(
    subtotalMinor: number,
    feeMode: FeeMode,
    discountMinor = 0,
    currency = 'INR',
    taxPlace: TaxPlace = {},
    /**
     * The order broken into ticket kinds, when the caller knows it.
     *
     * Optional so every existing caller keeps working, but a rule with a PRICE BAND cannot
     * be applied without it and will refuse rather than rate a whole order in one band.
     * India bands cinema admission at ₹100 and sporting admission at ₹500, per ticket.
     */
    admissionLines?: { unitPriceMinor: number; quantity: number; category?: string | null }[],
    /**
     * What a jurisdiction's cinema pricing order does to this money, already resolved.
     *
     * Resolved by the caller rather than here, because resolution needs the CINEMA — its
     * classification and local body — and this service prices carts, not venues. Absent, and
     * for every non-cinema order, nothing below changes at all.
     */
    policy?: PolicyEffect,
    /**
     * Which platform fee policy may override the schedule: resolve one for this event and
     * organization now (`context`), or re-price under the one a booking already carries
     * (`pinned`). Omitted, no policy is consulted and the result is exactly as before.
     */
    feePolicy?: FeePolicySelection,
    /**
     * The processing fee rate to price at. Omitted, the market's live rate (a new booking);
     * given, that rate - a re-price of an existing booking passes the rate it was sold at
     * (`bookingProcessingRate`), so a rate changed since never reaches it.
     */
    processingRate?: ProcessingFeeRate,
  ): Promise<PricedFees> {
    // The venue's location decides the fee schedule, for the same reason it decides the
    // admission's place of supply: a cap applies to the sale that happens there.
    const {
      tiers,
      policy: feePolicyRow,
      feeScheduleVersion,
    } = await this.resolveFeeTiers(
      currency,
      { country: taxPlace.country, region: taxPlace.region },
      feePolicy,
    );
    const paymentFeeRate = processingRate ?? (await this.processingRate(currency));
    // Fees first, with no tax, because tax is levied on what the customer is actually
    // charged — the discounted ticket price plus their share of the fees. A fee policy
    // replaces the BOOKING fee only; the payment fee and tax below are computed from it.
    /*
      Everything from the fees to the tax, for one processing fee. FLAT prices once at the
      market's percentage. COST_RECOVERY searches the least fee that covers the provider's cost
      on the total the buyer is then charged (processing-cost.ts), re-running this with each
      candidate: tax added on top of the fee is part of that total, and the tax provider is
      asynchronous, so the search runs here rather than inside the pure calculator.
    */
    const priceAt = async (paymentFeeOverrideMinor?: number) => {
      const override = calculateFeesWithPolicy({
        subtotalMinor,
        feeMode,
        discountMinor,
        currency,
        ticketCount: paidTicketCount(admissionLines),
        // The processing fee: the same rate whether or not a policy lowers the booking fee (a
        // WAIVE policy waives the booking fee only, never the processing fee).
        processingRate: paymentFeeRate,
        ...(paymentFeeOverrideMinor !== undefined ? { paymentFeeOverrideMinor } : {}),
        ...(policy?.maxBookingFeeMinor != null
          ? { maxBookingFeeMinor: policy.maxBookingFeeMinor }
          : {}),
        // Each paid ticket's fee band is chosen by its own price (fee-calculator.ts).
        ...(admissionLines
          ? {
              lines: admissionLines.map((l) => ({
                unitPriceMinor: l.unitPriceMinor,
                quantity: l.quantity,
              })),
            }
          : {}),
        baseTiers: tiers,
        policy: feePolicyRow ? { ...feePolicyRow, applied: appliedFeePolicy(feePolicyRow) } : null,
      });
      // The per-band detail stays inside pricing: checkout reports the fee lines it always has.
      const { feeBands: _feeBands, ...uncapped } = override.fees;
      void _feeBands;

      /*
        ── A JURISDICTION MAY LIMIT OR FORBID THE PLATFORM'S FEE ────────────────────────
        Applied here, BEFORE tax, because tax is levied on what the customer is actually
        charged. Capping afterwards would tax a fee nobody paid.

        `maxOnlineFeeMinor === null` means unrestricted and the tiers stand exactly as before.
        Zero is a real answer — the fee is not permitted, or the jurisdiction's position has
        not been confirmed and the platform declines to assume its own schedule is lawful
        there. Whatever the customer is not charged, the organizer does not absorb either:
        this reduces the charge, it does not move it.
      */
      const cap = policy?.maxOnlineFeeMinor ?? null;
      // A capped fee is no longer what its per-ticket terms say, so its breakdown is not carried.
      const { platformFeeBreakdown: _breakdown, ...uncappedPlain } = uncapped;
      void _breakdown;
      const fees =
        cap === null || uncapped.customerFeeMinor <= cap
          ? uncapped
          : {
              ...uncappedPlain,
              customerFeeMinor: cap,
              // Kept proportional so the itemisation still explains the total it belongs to.
              bookingFeeMinor: Math.min(uncapped.bookingFeeMinor, cap),
              paymentFeeMinor: Math.max(0, cap - Math.min(uncapped.bookingFeeMinor, cap)),
            };

      const maintenanceMinor = policy?.maintenanceMinor ?? 0;
      const maintenanceAddedMinor = policy?.maintenanceAddedMinor ?? 0;

      /*
        Tax comes from the configured provider rather than from a rule table read inline.

        With TAX_PROVIDER=manual — the default — the provider reads exactly the same TaxRule
        rows this method used to read, so the result is unchanged. The indirection buys the
        thing that matters later: swapping to a tax service for the US market becomes a
        configuration change and an adapter, with no edit to the money model, the booking, the
        receipt or the refund path.
      */
      const { taxLines, taxMinor, taxAddedMinor } = await this.quoteTax({
        // Spread first, then pin the currency: `taxPlace.currency` is nullable and a caller
        // leaving it unset must not blank out the currency the quote is actually priced in.
        /*
          The platform's own state is configuration, not something a caller knows — so it is
          stamped here rather than threaded through every call site. A caller that already set
          one wins, which keeps the seam testable.
        */
        context: {
          platformRegion: this.config.get<string>('PLATFORM_TAX_REGION') ?? null,
          ...taxPlace,
          currency,
        },
        netSubtotalMinor: fees.netSubtotalMinor,
        /*
          The pre-discount subtotal, so tax is charged on what the buyer pays. Tickets are rated
          per line at their list price (a price band is decided by the ticket's price), and
          without this a coupon lowered the total but not the GST: ₹100 off a ₹799 seat left the
          tax base at the full price — invoices overstated tax on every discounted booking (QA).
        */
        grossSubtotalMinor: subtotalMinor,
        customerFeeMinor: fees.customerFeeMinor,
        /*
          Rated whether the charge is inside the ticket price or added to it. A TaxRule
          naming MAINTENANCE decides if it is taxed at all — the platform asserts nothing
          about that, and passing it only makes the question answerable by configuration.
        */
        maintenanceMinor,
        admissionLines,
        lines: [{ reference: 'tickets', kind: 'admission', amountMinor: fees.netSubtotalMinor }],
      });
      return {
        override,
        fees,
        maintenanceMinor,
        maintenanceAddedMinor,
        taxLines,
        taxMinor,
        taxAddedMinor,
      };
    };
    const chargedTotal = (p: Awaited<ReturnType<typeof priceAt>>) =>
      p.fees.netSubtotalMinor + p.fees.customerFeeMinor + p.maintenanceAddedMinor + p.taxAddedMinor;
    let priced: Awaited<ReturnType<typeof priceAt>>;
    if (isCostRecovery(paymentFeeRate)) {
      let last: Awaited<ReturnType<typeof priceAt>> | undefined;
      await costRecoveryFeeMinorAsync(async (f) => {
        last = await priceAt(f);
        return chargedTotal(last);
      }, paymentFeeRate.provider);
      priced = last!;
    } else {
      priced = await priceAt();
    }
    const {
      override,
      fees,
      maintenanceMinor,
      maintenanceAddedMinor,
      taxLines,
      taxMinor,
      taxAddedMinor,
    } = priced;

    /*
      `taxAddedMinor`, not `taxMinor`.

      An INCLUSIVE tax is already inside the ticket price — the ₹250 on the poster contains
      its GST — so adding it here would charge it a second time and raise every Indian price
      by the rate. An exclusive tax reports the same number in both fields, so this is
      identical to the previous line for every market that adds tax at the till.
    */
    /*
      ── ONE ROW FOR THE PLATFORM FEE ───────────────────────────────────────────────
      A customer wants to know what the platform costs them, once. Splitting that into a fee
      and a tax on the fee, two rows apart, asks them to do arithmetic to answer it — and on a
      ₹40 fee the two numbers are ₹40.00 and ₹7.20, neither of which is the answer.

      So the fee is also reported ALL-IN, with the rate that is inside it, and the storefront
      renders "Platform fee (incl. GST 18%)  ₹47.20".

      Reported ALONGSIDE the itemisation rather than instead of it. A tax invoice must still
      show the taxable value and the rate, and `taxLines` is untouched — this is a second view
      of the same money, not a replacement for it.

      Only tax charged ON THE FEE counts here. Admission tax belongs to the ticket, and
      folding it in would make the fee look like most of the order.
    */
    const feeTaxLines = taxLines.filter((l) => l.basis === 'FEES');
    const feeTaxMinor = feeTaxLines.reduce((sum, l) => sum + l.amountMinor, 0);
    // CGST 9% + SGST 9% is one 18% levy to a reader, so the components are summed.
    const feeTaxRateBasisPoints = feeTaxLines.reduce((sum, l) => sum + l.rateBasisPoints, 0);
    // Added tax makes the fee cost more; inclusive tax was already inside it.
    const addedFeeTaxMinor = feeTaxLines
      .filter((l) => !l.inclusive)
      .reduce((sum, l) => sum + l.amountMinor, 0);

    return {
      ...fees,
      // Only when a policy priced this, so every order priced by the schedule is unchanged.
      ...(override.policy
        ? {
            appliedFeePolicy: override.policy,
            baseBookingFeeMinor: override.baseBookingFeeMinor,
            feeWaivedMinor: override.feeWaivedMinor,
          }
        : {}),
      taxLines,
      taxMinor,
      /**
       * What the platform fee costs the customer in total, tax included.
       *
       * Equal to `customerFeeMinor` when the fee's tax is inclusive (it was already inside)
       * and to fee + tax when it is added. Either way it is the single number to show.
       */
      customerFeeInclusiveMinor: fees.customerFeeMinor + addedFeeTaxMinor,
      /** The combined rate inside that figure — 1800 for an 18% GST, 0 when untaxed. */
      feeTaxRateBasisPoints,
      feeTaxMinor,
      maintenanceMinor,
      maintenanceTreatment: policy?.maintenanceTreatment ?? 'NOT_APPLICABLE',
      /*
        `maintenanceAddedMinor`, not `maintenanceMinor`.

        An INCLUDED charge is already inside the ticket price the customer is paying, exactly
        as an inclusive tax is. Adding it here would charge it a second time on every order in
        every included-charge market — the same mistake, in a different column, that inclusive
        tax has already produced twice on this platform.
      */
      totalMinor:
        fees.netSubtotalMinor + fees.customerFeeMinor + maintenanceAddedMinor + taxAddedMinor,
      feeScheduleVersion: feeVersion(feeScheduleVersion, paymentFeeRate),
      paymentFeeRate,
    };
  }
}

/**
 * Paid tickets in an order: the quantity on every line whose unit price is above zero.
 *
 * Read from the same admission lines the tax engine rates, which `create`, `quote` and the
 * coupon re-price all build from the cart (or from the booking's own stored items), so the
 * three cannot count differently. A free ticket in a mixed cart is not counted. With no lines
 * (a caller that does not know the cart), the order is one ticket - the answer every fee type
 * but COMBINED and FIXED_PER_TICKET ignore anyway.
 */
export function paidTicketCount(
  lines?: readonly { unitPriceMinor: number; quantity: number }[],
): number {
  if (!lines) return 1;
  return lines.reduce((n, l) => n + (l.unitPriceMinor > 0 ? Math.max(0, l.quantity) : 0), 0);
}
