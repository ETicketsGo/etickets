import { FeeMode } from '@eticketsgo/shared-types';
import { calculateFees, type FeeTier, type ProcessingFeeRate } from './fee-calculator';

/**
 * How a price is advertised BEFORE checkout — on a listing card, an event page, a search
 * result.
 *
 * ── WHY THIS IS NOT A CHECKOUT CONCERN ─────────────────────────────────────────────
 * Several US states now require the total price including mandatory fees to be shown
 * upfront, and federal rules have moved the same way. The word that matters is *upfront*:
 * the requirement is about the number a buyer sees when they are deciding, not the
 * breakdown they see once they have decided. A platform that itemises correctly at
 * checkout and advertises a bare ticket price on the listing has complied with nothing.
 *
 * So this is a display MODE that changes what the listing endpoints return, and the
 * checkout breakdown is unaffected either way — a buyer still sees exactly what they are
 * paying for, because an all-in headline that cannot be broken down is its own problem.
 *
 *   `itemised` (default) — advertise the ticket face price. Fees appear at checkout.
 *   `all_in`             — advertise ticket + mandatory customer-borne fees.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DECIDE ─────────────────────────────────────────
 * Which mode a market requires. That is a question for the owner and their counsel, it
 * differs by state, and it is moving. The platform's job is to be able to do either
 * faithfully, and to make the choice a single explicit setting rather than something
 * scattered across a dozen templates.
 *
 * Tax is NOT included even in `all_in`. Tax is not a fee the seller sets — it depends on
 * the buyer's location, which is unknown while they are browsing, and quoting a
 * jurisdiction's tax to somebody in a different one would be worse than omitting it.
 * Where a market requires tax-inclusive display, that is a tax-service question and is
 * handled through the tax provider seam, not by guessing here.
 */
export type PriceDisplayMode = 'itemised' | 'all_in';

export const DEFAULT_PRICE_DISPLAY_MODE: PriceDisplayMode = 'itemised';

export interface AdvertisedPriceInput {
  /** The ticket's face price, in integer minor units. */
  basePriceMinor: number;
  mode: PriceDisplayMode;
  /** How fees are borne for this event. Only CUSTOMER_PAYS and SHARED reach the buyer. */
  feeMode: FeeMode;
  tiers?: FeeTier[];
  paymentFeeBps?: number;
  /** The processing fee's fixed part per booking (one ticket advertised = one booking). */
  paymentFeeFixedMinor?: number;
  /** The whole processing rate (wins over the two above): COST_RECOVERY is priced as checkout does. */
  processingRate?: ProcessingFeeRate;
  currency?: string;
}

/**
 * The number to advertise for one ticket.
 *
 * Computed for a SINGLE ticket, because that is what "from £X" means and because booking
 * fees are tiered on order value — advertising a per-ticket share of a multi-ticket order's
 * fee would be a number no buyer could ever be charged.
 */
export function advertisedPriceMinor(input: AdvertisedPriceInput): number {
  if (input.mode !== 'all_in') return input.basePriceMinor;
  if (input.basePriceMinor <= 0) return input.basePriceMinor;

  const quote = calculateFees({
    subtotalMinor: input.basePriceMinor,
    feeMode: input.feeMode,
    tiers: input.tiers,
    paymentFeeBps: input.paymentFeeBps,
    paymentFeeFixedMinor: input.paymentFeeFixedMinor,
    ...(input.processingRate ? { processingRate: input.processingRate } : {}),
    currency: input.currency,
  });
  // `totalMinor` is net subtotal + the customer's share of fees, with no tax configured.
  // Fees the ORGANIZER absorbs are excluded automatically, which is correct: they are not
  // mandatory charges to the buyer and including them would overstate the price.
  return quote.totalMinor;
}

/** Parse the configured mode, refusing an unrecognised value rather than guessing. */
export function parsePriceDisplayMode(raw: string | undefined): PriceDisplayMode {
  if (raw === undefined || raw === '') return DEFAULT_PRICE_DISPLAY_MODE;
  if (raw === 'itemised' || raw === 'all_in') return raw;
  throw new Error(
    `Unknown PRICE_DISPLAY_MODE '${raw}'. Use 'itemised' or 'all_in'. ` +
      `Defaulting would advertise the wrong price in whichever market this is set for.`,
  );
}

/*
  ── THE MODE IS PER MARKET (issue #785) ────────────────────────────────────────────
  One global mode could not be right in two markets at once. The FTC rule on unfair or
  deceptive fees (16 CFR Part 464, in force since 2025-05-12) requires a US live-event ticket
  to be advertised at its TOTAL price, every mandatory fee in it, more prominently than any
  other price. India has no such rule and its storefront must stay exactly as it is.

  So the mode is resolved for each event from its market: the venue's country, else the
  ticket currency (the currency follows the venue, so the two agree). In order:

    1. PRICE_DISPLAY_MODE_BY_MARKET, an explicit per-market setting ("USD=all_in,INR=itemised";
       keys are an ISO country code like US or an ISO currency like USD; a country wins);
    2. the built-in market default below: the US is all-in;
    3. PRICE_DISPLAY_MODE, the old global setting, for every other market (default itemised).

  Display only. Nothing here changes what is charged: a mode decides which number is the
  headline, never the number checkout charges (that is always `POST /bookings/quote`).
*/

/** Markets whose default display is fixed by law rather than by the global setting. */
export const MARKET_PRICE_DISPLAY_DEFAULTS: Readonly<Record<string, PriceDisplayMode>> =
  Object.freeze({ US: 'all_in', USD: 'all_in' });

/** Where an event is sold, for choosing its display mode. Either part may be unknown. */
export interface PriceMarket {
  /** ISO 4217, from the event's ticket types. */
  currency?: string | null;
  /** ISO 3166 alpha-2 of the venue's country, when it is a declared market. */
  countryCode?: string | null;
}

/**
 * Parse PRICE_DISPLAY_MODE_BY_MARKET: comma-separated `KEY=mode` pairs. Refuses anything it
 * cannot read, for the same reason as the global setting: a guessed mode advertises the
 * wrong price in a market without anyone noticing.
 */
export function parsePriceDisplayByMarket(
  raw: string | undefined,
): Readonly<Record<string, PriceDisplayMode>> {
  const out: Record<string, PriceDisplayMode> = {};
  if (raw === undefined || raw.trim() === '') return out;
  for (const pair of raw.split(',')) {
    const [rawKey, rawMode, extra] = pair.split('=').map((s) => s.trim());
    const key = rawKey?.toUpperCase();
    if (!key || !/^[A-Z]{2,3}$/.test(key) || rawMode === undefined || extra !== undefined) {
      throw new Error(
        `Unreadable PRICE_DISPLAY_MODE_BY_MARKET entry '${pair.trim()}'. ` +
          `Use KEY=mode pairs such as 'USD=all_in,INR=itemised' (KEY: ISO country or currency).`,
      );
    }
    try {
      out[key] = parsePriceDisplayMode(rawMode);
    } catch {
      throw new Error(
        `Unknown mode '${rawMode}' for ${key} in PRICE_DISPLAY_MODE_BY_MARKET. ` +
          `Use 'itemised' or 'all_in'.`,
      );
    }
  }
  return out;
}

/** The configured display policy: resolves the mode for one market. Pure; build it once. */
export class PriceDisplayPolicy {
  private readonly global: PriceDisplayMode;
  private readonly byMarket: Readonly<Record<string, PriceDisplayMode>>;

  constructor(globalRaw: string | undefined, byMarketRaw: string | undefined) {
    this.global = parsePriceDisplayMode(globalRaw);
    this.byMarket = parsePriceDisplayByMarket(byMarketRaw);
  }

  modeFor(market: PriceMarket): PriceDisplayMode {
    const country = market.countryCode?.trim().toUpperCase() || null;
    const currency = market.currency?.trim().toUpperCase() || null;
    for (const table of [this.byMarket, MARKET_PRICE_DISPLAY_DEFAULTS]) {
      if (country && table[country]) return table[country];
      if (currency && table[currency]) return table[currency];
    }
    return this.global;
  }
}
