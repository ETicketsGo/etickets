import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { marketFor, type FeeMode } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { scheduleTiers, type FeePlace } from './fee-calculator';
import { advertisedPriceMinor, PriceDisplayPolicy, type PriceDisplayMode } from './price-display';
import { policyFeeTiers, type FeePolicyRow } from './fee-policy';
import { FeePolicyResolver } from './fee-policy-resolver.service';
import { ProcessingFeeSettingsService } from './processing-fee-settings.service';
import { PricingService } from './pricing.service';

/**
 * A fee waiver or override is advertised only while it is safely alive: not within this long of
 * its end, and not within `POLICY_ORDER_MARGIN` orders of its cap. A card is read before the
 * buyer reaches checkout (and a catalogue page may be cached for up to a minute), so a waiver
 * that could run out in between would advertise a price lower than the one charged. Leaving it
 * out only ever makes the advertised price the HIGHER of the two.
 */
export const POLICY_END_MARGIN_MS = 60 * 60_000;
export const POLICY_ORDER_MARGIN = 5;

/** Whether a resolved fee policy may lower an advertised price (see the margins above). */
export function advertisablePolicy(policy: FeePolicyRow | null, now: Date): FeePolicyRow | null {
  if (!policy) return null;
  if (policy.endsAt && policy.endsAt.getTime() - now.getTime() <= POLICY_END_MARGIN_MS) {
    return null;
  }
  if (policy.maxOrders !== null && policy.maxOrders - policy.usedOrders <= POLICY_ORDER_MARGIN) {
    return null;
  }
  return policy;
}

/**
 * The price a listing advertises, under the display mode of the event's market.
 *
 * ── WHY ONE SERVICE RATHER THAN THE HELPER AT EACH CALL SITE ───────────────────────
 * A buyer sees "from $27.02" on a search result, a recommendation carousel, a movie page and
 * an event card. If some of those apply the all-in rule and others do not, the platform is
 * advertising two different prices for the same ticket. Funnelling every surface through one
 * object makes that mistake visible: a new listing endpoint either injects this or it does not.
 *
 * ── THE ALL-IN PRICE IS THE CHECKOUT'S OWN QUOTE (issue #785) ──────────────────────
 * In an all-in market the price is `PricingService.quote` for one ticket, minus any tax ADDED
 * on top (government charges may be shown separately under 16 CFR 464). Same live fee bands,
 * live processing rate (FLAT or COST_RECOVERY, whose gross-up includes that added tax), same
 * fee-policy resolution - so the card cannot drift from the checkout. Nothing is cached here:
 * an earlier version cached fee bands for the process lifetime, and a band raised by an
 * administrator went on advertising the old, lower total until a restart. The cost is a few
 * small reads per card, and only in all-in markets; an itemised market (India) reads nothing.
 */
@Injectable()
export class AdvertisedPriceService {
  private readonly policy: PriceDisplayPolicy;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    /** Optional on the end, as in PricingService; PricingModule always provides it. */
    @Optional() private readonly feePolicies?: FeePolicyResolver,
    /** The market's processing fee rate; absent, the default 2%. */
    @Optional() private readonly processingFees?: ProcessingFeeSettingsService,
    /**
     * The checkout's quote, which prices the all-in figure. Optional and last for hand-built
     * test harnesses, which fall back to the same calculator with the same live inputs.
     */
    @Optional() private readonly pricing?: PricingService,
  ) {
    // Parsed once, at construction. An unrecognised value is refused rather than defaulted,
    // because defaulting would advertise the wrong price in whichever market it was set for.
    this.policy = new PriceDisplayPolicy(
      config.get<string>('PRICE_DISPLAY_MODE'),
      config.get<string>('PRICE_DISPLAY_MODE_BY_MARKET'),
    );
  }

  /**
   * How prices are shown for an event sold in this currency at a venue in this country
   * (issue #785): `all_in` in the US, the configured mode elsewhere. Sent to the storefront
   * beside every price so it can say "incl. fees" and keep the fee breakdown secondary.
   */
  modeFor(currency: string | null | undefined, country?: string | null): PriceDisplayMode {
    return this.policy.modeFor({ currency, countryCode: marketFor(country)?.code ?? null });
  }

  /**
   * The advertised price for one ticket, in the display mode of its market. Returns the input
   * unchanged where that mode is `itemised` (India today), without touching the database - so
   * those markets cost nothing and advertise exactly what they did before.
   */
  async forTicket(
    basePriceMinor: number | null,
    feeMode: FeeMode,
    currency = 'INR',
    /** The venue's country and region, so the card quotes the fee the checkout will charge. */
    place: FeePlace = {},
    /** The event and its organizer, so a fee waiver shows as the checkout applies it. */
    seller: { eventId?: string | null; organizationId?: string | null } = {},
  ): Promise<number | null> {
    if (this.modeFor(currency, place.country) !== 'all_in') return basePriceMinor;
    return this.allInForTicket(basePriceMinor, feeMode, currency, place, seller);
  }

  /**
   * One ticket's ALL-IN price - face price plus every fee the buyer must pay (booking fee and
   * processing fee) - whatever the market's mode: the checkout quote for one ticket, less any
   * tax added on top of it. Never lower than that quote's pre-tax amount: a fee policy that
   * could expire or run out before checkout is left out (`advertisablePolicy`).
   */
  async allInForTicket(
    basePriceMinor: number | null,
    feeMode: FeeMode,
    currency = 'INR',
    place: FeePlace = {},
    seller: { eventId?: string | null; organizationId?: string | null } = {},
  ): Promise<number | null> {
    if (basePriceMinor === null || basePriceMinor <= 0) return basePriceMinor;
    const now = new Date();
    const policy = advertisablePolicy(await this.resolvePolicy(currency, seller, now), now);
    if (this.pricing) {
      try {
        const quote = await this.pricing.quote(
          basePriceMinor,
          feeMode,
          0,
          currency,
          { country: place.country ?? null, region: place.region ?? null },
          [{ unitPriceMinor: basePriceMinor, quantity: 1 }],
          undefined,
          { pinned: policy },
        );
        // Tax added on top is shown separately (and before payment) at checkout; tax already
        // inside the price stays in it.
        const addedTax = quote.taxLines
          .filter((line) => !line.inclusive)
          .reduce((sum, line) => sum + line.amountMinor, 0);
        return quote.totalMinor - addedTax;
      } catch {
        // A ticket the checkout cannot price is refused there; the card falls back below.
      }
    }
    return this.calculated(basePriceMinor, feeMode, currency, place, policy);
  }

  /** The same arithmetic from the same live inputs, for a harness without PricingService. */
  private async calculated(
    basePriceMinor: number,
    feeMode: FeeMode,
    currency: string,
    place: FeePlace,
    policy: FeePolicyRow | null,
  ): Promise<number> {
    const rate = this.processingFees ? await this.processingFees.rateFor(currency) : null;
    const processing = rate ? { processingRate: rate } : {};
    const rules = await this.prisma.feeRule.findMany({
      where: { active: true, currency },
      orderBy: { minMinor: 'asc' },
    });
    const at = (tiers: ReturnType<typeof scheduleTiers>) =>
      advertisedPriceMinor({
        basePriceMinor,
        mode: 'all_in',
        feeMode,
        tiers,
        currency,
        ...processing,
      });
    const base = at(scheduleTiers(rules, place));
    // The lower of the two, as the checkout charges (`calculateFeesWithPolicy`).
    return policy ? Math.min(base, at(policyFeeTiers(policy))) : base;
  }

  private async resolvePolicy(
    currency: string,
    seller: { eventId?: string | null; organizationId?: string | null },
    at: Date,
  ): Promise<FeePolicyRow | null> {
    if (!this.feePolicies || (!seller.eventId && !seller.organizationId)) return null;
    return this.feePolicies.resolve(currency, { ...seller, at });
  }
}
