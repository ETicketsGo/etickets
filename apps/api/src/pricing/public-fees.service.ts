import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import {
  countryMatches,
  FeeMode,
  LEGAL_ENTITIES,
  marketFor,
  type Market,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';
import {
  applicableTiers,
  calculateFees,
  DEFAULT_PROCESSING_FEE_RATE,
  feeTierFromRule,
  isCostRecovery,
  type FeeTierType,
  type ProcessingFeeRate,
} from './fee-calculator';
import { ProcessingFeeSettingsService } from './processing-fee-settings.service';
import { scheduleFingerprint } from './fee-schedule-fingerprint';
import { paidTicketCount } from './pricing.service';

/**
 * The platform fee schedule as the public Pricing & Fees page shows it, and an estimate from it.
 *
 * ── ONE SOURCE OF TRUTH ─────────────────────────────────────────────────────────────
 * The page reads the SAME rows checkout reads (`FeeRule`, active, in the market's currency),
 * through the SAME scope rule (`applicableTiers`) and prices with the SAME function
 * (`calculateFees`). Nothing here holds a number. An admin who publishes a new schedule through
 * the maker-checker flow changes this answer within `CACHE_MS`, with no deploy.
 *
 * ── WHAT AN ESTIMATE IS, AND IS NOT ─────────────────────────────────────────────────
 * The schedule at the country level, paid by the attendee, with no tax. It does NOT know an
 * event, so it cannot apply:
 *   - an organizer's or event's fee policy (those only ever LOWER the fee, `fee-policy.ts`);
 *   - a state or region band (a region-scoped band beats the national one at checkout);
 *   - a regulated cinema fee cap;
 *   - tax, which depends on the venue's state and the ticket's category.
 * The response says so (`excludes`), and the page repeats it. Checkout remains the only number
 * a buyer is charged, and it shows its own full breakdown before payment.
 */

/** Countries with a public fee page: the markets where an ETicketsGo company operates. */
export function publicFeeMarkets(): Market[] {
  return Object.keys(LEGAL_ENTITIES)
    .map((code) => marketFor(code))
    .filter((m): m is Market => m !== null)
    .sort((a, b) => (a.code === 'IN' ? -1 : b.code === 'IN' ? 1 : a.code.localeCompare(b.code)));
}

export interface PublicFeeBand {
  minMinor: number;
  maxMinor: number | null;
  type: FeeTierType;
  /** FLAT: per order. FIXED_PER_TICKET / COMBINED: per paid ticket. PERCENT: unused (0). */
  feeMinor: number;
  percentBps: number | null;
  minFeeMinor: number | null;
  maxFeeMinor: number | null;
}

export interface PublicFeeSchedule {
  country: string;
  countryName: string;
  currency: string;
  /** False when no band is published for this market; the page then says so and estimates nothing. */
  configured: boolean;
  /** Which amount picks the band: each ticket's own price (since 2026-12-03). */
  bandBasis: 'TICKET_PRICE';
  bands: PublicFeeBand[];
  /** Bands for a single state or region exist, and win over these where they apply. */
  hasRegionalBands: boolean;
  /** The payment processing line: this share of (tickets after discount + platform fee)... */
  paymentProcessingBps: number;
  /** ...plus this fixed amount once per order (minor units; 0 when there is none). */
  paymentProcessingFixedMinor: number;
  /**
   * FLAT: the two above. COST_RECOVERY: the line is the payment provider's own cost on the total
   * the buyer pays, at `paymentProcessingProvider`'s rates (its tax on the fee included).
   */
  paymentProcessingMode: 'FLAT' | 'COST_RECOVERY';
  paymentProcessingProvider: { percentBps: number; fixedMinor: number; taxOnFeeBps: number } | null;
  /** Changes whenever the published schedule changes. */
  scheduleVersion: string;
  /** The company that operates ETicketsGo in this market (registry in shared-types). */
  operator: string;
}

export interface PublicFeeEstimate {
  country: string;
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  netSubtotalMinor: number;
  paidTickets: number;
  platformFeeMinor: number;
  paymentProcessingMinor: number;
  /** What the attendee pays before tax when the event passes fees on. */
  totalBeforeTaxMinor: number;
  /** The band that priced it when one band priced every ticket; null otherwise. */
  band: PublicFeeBand | null;
  /** Every band that priced part of the order, with its tickets and what it charged. */
  bands: { band: PublicFeeBand; ticketCount: number; feeMinor: number }[];
  scheduleVersion: string;
  excludes: ('TAX' | 'EVENT_OR_ORGANIZER_FEE_POLICY' | 'REGIONAL_BAND' | 'REGULATED_CINEMA_CAP')[];
}

const CACHE_MS = 60_000;

type Row = Parameters<typeof feeTierFromRule>[0] & {
  id: string;
  country: string;
  region: string;
  active: boolean;
  minMinor: number;
};

@Injectable()
export class PublicFeesService {
  private cache = new Map<string, { at: number; rows: Row[] }>();

  constructor(
    private readonly prisma: PrismaService,
    /** The market's processing fee rate; absent (a hand-built test), the default 2%. */
    @Optional() private readonly processingFees?: ProcessingFeeSettingsService,
  ) {}

  /** The rate checkout charges in this currency, cached as briefly as the bands. */
  private async processingRate(currency: string): Promise<ProcessingFeeRate> {
    return this.processingFees
      ? this.processingFees.cachedRateFor(currency)
      : { ...DEFAULT_PROCESSING_FEE_RATE };
  }

  private market(country: string): Market {
    const market = marketFor(country);
    if (!market || !publicFeeMarkets().some((m) => m.code === market.code)) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'We do not publish a fee schedule for that country.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return market;
  }

  /** The same rows `PricingService.loadTiers` reads, briefly cached (the schedule is tiny). */
  private async rows(currency: string, now = Date.now()): Promise<Row[]> {
    const hit = this.cache.get(currency);
    if (hit && now - hit.at < CACHE_MS) return hit.rows;
    const rows = (await this.prisma.feeRule.findMany({
      where: { active: true, currency },
      orderBy: { minMinor: 'asc' },
    })) as Row[];
    this.cache.set(currency, { at: now, rows });
    return rows;
  }

  async schedules(): Promise<PublicFeeSchedule[]> {
    return Promise.all(publicFeeMarkets().map((m) => this.schedule(m.code)));
  }

  async schedule(country: string): Promise<PublicFeeSchedule> {
    const market = this.market(country);
    const rows = await this.rows(market.currency);
    const rate = await this.processingRate(market.currency);
    // Country level, no region: exactly the bands a sale at a venue in this country with no
    // regional band of its own is priced by.
    const national = applicableTiers(rows, { country: market.name });
    const hasRegionalBands = rows.some(
      (r) =>
        r.region.trim() !== '*' &&
        (r.country.trim() === '*' || countryMatches(market.name, r.country)),
    );
    return {
      country: market.code,
      countryName: market.name,
      currency: market.currency,
      configured: national.length > 0,
      bandBasis: 'TICKET_PRICE',
      bands: [...national].sort((a, b) => a.minMinor - b.minMinor).map(publicBand),
      hasRegionalBands,
      paymentProcessingBps: rate.percentBps,
      paymentProcessingFixedMinor: rate.fixedMinor,
      // COST_RECOVERY: the fee is the provider's cost on the total charged, at these rates.
      paymentProcessingMode: isCostRecovery(rate) ? 'COST_RECOVERY' : 'FLAT',
      paymentProcessingProvider: isCostRecovery(rate)
        ? {
            percentBps: rate.provider.percentBps,
            fixedMinor: rate.provider.fixedMinor,
            taxOnFeeBps: rate.provider.taxOnFeeBps,
          }
        : null,
      scheduleVersion: scheduleFingerprint(rows),
      operator: (LEGAL_ENTITIES[market.code] ?? LEGAL_ENTITIES.US).legalName,
    };
  }

  async estimate(input: {
    country: string;
    lines: { unitPriceMinor: number; quantity: number }[];
    discountMinor?: number;
  }): Promise<PublicFeeEstimate> {
    const market = this.market(input.country);
    const rows = await this.rows(market.currency);
    const national = applicableTiers(rows, { country: market.name });
    if (national.length === 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'No fee schedule is published for this country yet.',
        HttpStatus.CONFLICT,
      );
    }
    const tiers = national.map(feeTierFromRule);
    const subtotalMinor = input.lines.reduce((s, l) => s + l.unitPriceMinor * l.quantity, 0);
    const paidTickets = paidTicketCount(input.lines);
    const rate = await this.processingRate(market.currency);
    const fees = calculateFees({
      processingRate: rate,
      subtotalMinor,
      discountMinor: input.discountMinor ?? 0,
      feeMode: FeeMode.CUSTOMER_PAYS,
      tiers,
      ticketCount: paidTickets,
      currency: market.currency,
      lines: input.lines,
    });
    const bands = (fees.feeBands ?? []).map((p) => ({
      band: publicBand({ ...p.tier, feeType: p.tier.type, feePercentBps: p.tier.percentBps }),
      ticketCount: p.ticketCount,
      feeMinor: p.feeMinor,
    }));
    return {
      country: market.code,
      currency: market.currency,
      subtotalMinor: fees.subtotalMinor,
      discountMinor: fees.discountMinor,
      netSubtotalMinor: fees.netSubtotalMinor,
      paidTickets,
      platformFeeMinor: fees.bookingFeeMinor,
      paymentProcessingMinor: fees.paymentFeeMinor,
      totalBeforeTaxMinor: fees.netSubtotalMinor + fees.customerFeeMinor,
      band: bands.length === 1 ? bands[0].band : null,
      bands,
      scheduleVersion: scheduleFingerprint(rows),
      excludes: ['TAX', 'EVENT_OR_ORGANIZER_FEE_POLICY', 'REGIONAL_BAND', 'REGULATED_CINEMA_CAP'],
    };
  }
}

function publicBand(rule: Parameters<typeof feeTierFromRule>[0]): PublicFeeBand {
  const t = feeTierFromRule(rule);
  return {
    minMinor: t.minMinor,
    maxMinor: t.maxMinor,
    type: t.type ?? 'FLAT',
    feeMinor: t.feeMinor,
    percentBps: t.percentBps ?? null,
    minFeeMinor: t.minFeeMinor ?? null,
    maxFeeMinor: t.maxFeeMinor ?? null,
  };
}
