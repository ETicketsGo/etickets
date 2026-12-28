import { countryMatches, FeeMode, type MaintenanceTreatment } from '@eticketsgo/shared-types';
import { computeTax, type TaxLine, type TaxPlace, type TaxRuleInput } from './tax-calculator';
import { costRecoveryFeeMinor, type ProviderCostRate } from './processing-cost';

/**
 * How a band charges: a fixed amount per order (FLAT), a share of the order (PERCENT), both
 * (COMBINED: a share of the order plus a fixed amount for each paid ticket), or a fixed amount
 * for each paid ticket and nothing else (FIXED_PER_TICKET).
 */
export type FeeTierType = 'FLAT' | 'PERCENT' | 'COMBINED' | 'FIXED_PER_TICKET';

/** A tiered platform booking-fee rule. All money in minor units (paise). */
export interface FeeTier {
  minMinor: number;
  /** Inclusive upper bound; null means "and above". */
  maxMinor: number | null;
  /**
   * FLAT: the fee, once per order. PERCENT: unused. COMBINED: the fixed part, charged once per
   * paid ticket. FIXED_PER_TICKET: the fee for each paid ticket.
   */
  feeMinor: number;
  /** Omitted means FLAT, so every band written before percentages behaves exactly as before. */
  type?: FeeTierType;
  /** PERCENT and COMBINED: the share of the order in basis points (500 = 5%). */
  percentBps?: number | null;
  /**
   * PERCENT, COMBINED and FIXED_PER_TICKET, optional: the least this band charges for the whole
   * order. Null (the default) is no minimum.
   */
  minFeeMinor?: number | null;
  /** The same, the most this band charges for the whole order. Null is no maximum. */
  maxFeeMinor?: number | null;
}

/**
 * A stored fee rule as a band, in one place.
 *
 * Two loaders turn rows into bands - live pricing and the advertised "from" price - and each
 * used to copy three fields by hand. A new field added to one and forgotten in the other would
 * make the card and the checkout charge differently for the same ticket, so both use this.
 */
export function feeTierFromRule(rule: {
  minMinor: number;
  maxMinor: number | null;
  feeMinor: number;
  feeType?: FeeTierType | string | null;
  feePercentBps?: number | null;
  minFeeMinor?: number | null;
  maxFeeMinor?: number | null;
}): FeeTier {
  return {
    minMinor: rule.minMinor,
    maxMinor: rule.maxMinor,
    feeMinor: rule.feeMinor,
    type: tierType(rule.feeType),
    percentBps: rule.feePercentBps ?? null,
    minFeeMinor: rule.minFeeMinor ?? null,
    maxFeeMinor: rule.maxFeeMinor ?? null,
  };
}

/** A stored type as a band type. Anything unknown or missing is FLAT, as every old row was. */
function tierType(t: FeeTierType | string | null | undefined): FeeTierType {
  return t === 'PERCENT' || t === 'COMBINED' || t === 'FIXED_PER_TICKET' ? t : 'FLAT';
}

/** Whether a band type charges per paid ticket (and so explains itself with a breakdown). */
export function isPerTicketType(t: FeeTierType | string | null | undefined): boolean {
  return t === 'COMBINED' || t === 'FIXED_PER_TICKET';
}

/**
 * What one band charges on an order of `amountMinor`.
 *
 * FLAT returns its amount, exactly as every band did before percentages existed.
 *
 * PERCENT takes its share of the order, rounded to the nearest minor unit (half up), then held
 * between the band's floor and ceiling when it has them. Rounded once, on the whole order, and
 * never per ticket: rounding each ticket and adding them up drifts from the rate the admin set.
 * The floor is applied before the ceiling, so a band misconfigured with floor above ceiling
 * still charges no more than its ceiling - money the customer is told is the most, is the most.
 */
export function feeForTier(tier: FeeTier, amountMinor: number, ticketCount = 1): number {
  if (isPerTicketType(tier.type)) {
    return perTicketFeeParts(tier, amountMinor, ticketCount).totalMinor;
  }
  if (tier.type !== 'PERCENT') return tier.feeMinor;
  return applyFeeLimits(percentOf(amountMinor, tier.percentBps), tier).feeMinor;
}

/**
 * Hold a whole-order fee between a band's optional minimum and maximum.
 *
 * The minimum is applied before the maximum, exactly as PERCENT bands always have, so a band
 * misconfigured with minimum above maximum still charges no more than its maximum - the most
 * the customer is told is the most. (The admin console and API refuse that configuration; this
 * is only the order of operations.) `limitApplied` says which limit, if any, changed the fee.
 */
export function applyFeeLimits(
  computedMinor: number,
  limits: Pick<FeeTier, 'minFeeMinor' | 'maxFeeMinor'>,
): { feeMinor: number; limitApplied: 'MIN' | 'MAX' | null } {
  let fee = computedMinor;
  if (limits.minFeeMinor != null) fee = Math.max(fee, limits.minFeeMinor);
  if (limits.maxFeeMinor != null) fee = Math.min(fee, limits.maxFeeMinor);
  return {
    feeMinor: fee,
    limitApplied: fee > computedMinor ? 'MIN' : fee < computedMinor ? 'MAX' : null,
  };
}

/** `bps` basis points of an amount, rounded half up to the nearest minor unit. */
function percentOf(amountMinor: number, bps: number | null | undefined): number {
  return Math.round((Math.max(0, amountMinor) * Math.max(0, bps ?? 0)) / 10_000);
}

/**
 * How a per-ticket fee (COMBINED or FIXED_PER_TICKET) was worked out, as the booking snapshots
 * it.
 *
 * Only present on a result whose booking fee came from such a band or policy, so every order
 * priced any other way returns exactly the shape it always did.
 *
 * The limit fields are present only when the band or policy HAS a minimum or maximum, so a
 * COMBINED fee with none snapshots exactly what it did before limits existed.
 */
export interface PlatformFeeBreakdown {
  type: 'COMBINED' | 'FIXED_PER_TICKET';
  /** COMBINED: the percentage. FIXED_PER_TICKET: always 0. */
  percentBps: number;
  fixedPerTicketMinor: number;
  /** The paid tickets the fixed part was charged on. */
  ticketCount: number;
  /** `percentBps` of the order after discount, rounded half up once. 0 for FIXED_PER_TICKET. */
  percentPartMinor: number;
  /** `fixedPerTicketMinor * ticketCount`. Exact; nothing to round. */
  fixedPartMinor: number;
  /** The configured minimum for the whole order, when there is one. */
  minFeeMinor?: number | null;
  /** The configured maximum for the whole order, when there is one. */
  maxFeeMinor?: number | null;
  /**
   * Which limit changed the fee: 'MIN' raised it, 'MAX' lowered it, null neither. Present
   * whenever a limit is configured. When set, the charged fee is NOT the sum of the parts.
   */
  limitApplied?: 'MIN' | 'MAX' | null;
}

/**
 * A per-ticket band. COMBINED: a share of the order plus a fixed amount per paid ticket.
 * FIXED_PER_TICKET: the fixed amount per paid ticket alone.
 *
 * ── THE ARITHMETIC ─────────────────────────────────────────────────────────────────
 *   fee = round_half_up(order_after_discount * bps / 10000) + fixed * paid_tickets
 *
 * Example (owner's): one Rs 1,000 ticket at 3% + Rs 5 = Rs 30 + Rs 5 = Rs 35 (3500 paise).
 * Three of them = Rs 90 + Rs 15 = Rs 105.
 *
 * ── WHY THE PERCENTAGE IS ROUNDED ONCE, ON THE ORDER ───────────────────────────────
 * The same rule a PERCENT band has always followed. Taking 3% of each ticket and adding them
 * up is the same number before rounding (a percentage of a sum is the sum of the
 * percentages); rounding each ticket separately can only add rounding drift, at most half a
 * minor unit per ticket, and needs the order discount shared out between tickets first. One
 * rounding on the order total is exact to the rate the admin set. Rounding is to the
 * currency's minor unit, because every amount here is already in minor units: paise for INR,
 * cents for USD, yen for JPY.
 *
 * The fixed part is a whole number of minor units times a count, so it never rounds.
 *
 * ── WHAT A "TICKET" IS ─────────────────────────────────────────────────────────────
 * A paid admission: quantity on a line whose unit price is above zero. A free ticket in a mixed
 * cart is not charged the fixed part. An order with nothing to pay is never charged at all
 * (`calculateFees` answers zero before it reads any band).
 *
 * ── FIXED_PER_TICKET ───────────────────────────────────────────────────────────────
 *   fee = fixed * paid_tickets
 * The same per-ticket part with no percentage: Rs 5 per ticket is Rs 15 for three tickets. It is
 * a different type from FLAT, which charges its amount ONCE per order whatever the ticket count
 * (and keeps doing exactly that).
 *
 * ── OPTIONAL MINIMUM AND MAXIMUM (owner decision 2026-10-29) ───────────────────────
 * Both unset by default. When set, they hold the WHOLE-ORDER fee, after the parts are added up
 * (`applyFeeLimits`): "3% + Rs 5 per ticket, at least Rs 20, at most Rs 500". The parts are
 * still reported as computed, and `limitApplied` says the charge differs from their sum.
 */
export function perTicketFeeParts(
  tier: Pick<FeeTier, 'type' | 'feeMinor' | 'percentBps' | 'minFeeMinor' | 'maxFeeMinor'>,
  amountMinor: number,
  ticketCount: number,
): PlatformFeeBreakdown & { totalMinor: number } {
  const type = tier.type === 'FIXED_PER_TICKET' ? 'FIXED_PER_TICKET' : 'COMBINED';
  const tickets = Math.max(0, Math.floor(ticketCount));
  const fixedPerTicketMinor = Math.max(0, tier.feeMinor);
  const percentBps = type === 'COMBINED' ? Math.max(0, tier.percentBps ?? 0) : 0;
  const percentPartMinor = type === 'COMBINED' ? percentOf(amountMinor, percentBps) : 0;
  const fixedPartMinor = fixedPerTicketMinor * tickets;
  const hasLimits = tier.minFeeMinor != null || tier.maxFeeMinor != null;
  const limited = applyFeeLimits(percentPartMinor + fixedPartMinor, tier);
  return {
    type,
    percentBps,
    fixedPerTicketMinor,
    ticketCount: tickets,
    percentPartMinor,
    fixedPartMinor,
    ...(hasLimits
      ? {
          minFeeMinor: tier.minFeeMinor ?? null,
          maxFeeMinor: tier.maxFeeMinor ?? null,
          limitApplied: limited.limitApplied,
        }
      : {}),
    totalMinor: limited.feeMinor,
  };
}

/** A COMBINED band's parts. Kept for callers that name the type; see `perTicketFeeParts`. */
export function combinedFeeParts(
  tier: Pick<FeeTier, 'feeMinor' | 'percentBps' | 'minFeeMinor' | 'maxFeeMinor'>,
  amountMinor: number,
  ticketCount: number,
): PlatformFeeBreakdown & { totalMinor: number } {
  return perTicketFeeParts({ ...tier, type: 'COMBINED' }, amountMinor, ticketCount);
}

/** Where a sale happens, as a fee band is scoped: the VENUE's country and region. */
export interface FeePlace {
  country?: string | null;
  region?: string | null;
}

/** A stored band's scope, as both fee loaders read it. */
export interface ScopedRule extends FeePlace {
  country: string;
  region: string;
  minMinor: number;
}

/** '*' (or blank) is "anywhere"; anything else must equal the place, ignoring case. */
function scopeMatches(ruleValue: string, actual: string | null | undefined): boolean {
  const value = (ruleValue ?? '*').trim();
  if (value === '*' || value === '') return true;
  if (actual == null || actual.trim() === '') return false;
  return value.toUpperCase() === actual.trim().toUpperCase();
}

/**
 * The same test for a country, in any spelling.
 *
 * A band is scoped from a dropdown of market names ("India"), and a venue's country is free
 * text that has been "IN", "india" and "Bharat" in this database. A fee that applies or does
 * not depending on how somebody typed a country is a fee nobody can predict.
 */
function countryScopeMatches(ruleValue: string, actual: string | null | undefined): boolean {
  const value = (ruleValue ?? '*').trim();
  if (value === '*' || value === '') return true;
  if (actual == null || actual.trim() === '') return false;
  return countryMatches(actual, value);
}

/** A named region counts for more than a named country, which counts for more than '*'. */
function specificity(rule: { country: string; region: string }): number {
  return (rule.region !== '*' ? 2 : 0) + (rule.country !== '*' ? 1 : 0);
}

/**
 * The bands that apply where a sale happens, most specific first.
 *
 * ── WHY SPECIFICITY IS PER BAND AND NOT PER SET ────────────────────────────────────
 * This used to keep ONLY the most specific bands and throw the rest away, so the winning
 * scope replaced a broader schedule wholesale. It looked tidy and it mispriced real money:
 * on QA the INR schedule was four national bands plus two India-scoped ones, and the two
 * shadowed the four. An order of Rs 700 had no band left to match, fell through to the last
 * band in the list - "3% of the order above Rs 2,000" - and was charged Rs 21 instead of the
 * Rs 15 the admin console displayed.
 *
 * Adding one band for one place is the normal way an admin works, and it must not silently
 * delete the schedule around it. So specificity decides WHICH band wins for an amount both
 * cover, and ranges nobody covered more narrowly keep the broader band. Sorted most specific
 * first and `resolveBookingFee` takes the first match, which is exactly that rule.
 */
export function applicableTiers<T extends ScopedRule>(rules: T[], place: FeePlace = {}): T[] {
  return rules
    .filter(
      (r) => countryScopeMatches(r.country, place.country) && scopeMatches(r.region, place.region),
    )
    .sort((a, b) => specificity(b) - specificity(a) || a.minMinor - b.minMinor);
}

/**
 * The tiers that price a sale at `place` from these stored bands, exactly as checkout picks
 * them: the applicable bands most specific first, or the built-in defaults when none apply.
 * Shared by live pricing and the admin's draft-schedule preview, so a preview cannot use a
 * second pricing rule.
 */
export function scheduleTiers(
  rules: (ScopedRule & Parameters<typeof feeTierFromRule>[0])[],
  place: FeePlace = {},
): FeeTier[] {
  const applicable = applicableTiers(rules, place);
  return applicable.length === 0 ? DEFAULT_FEE_TIERS : applicable.map(feeTierFromRule);
}

/** India seed defaults (section 13). Subtotal-tiered booking fee. */
export const DEFAULT_FEE_TIERS: FeeTier[] = [
  { minMinor: 0, maxMinor: 19_900, feeMinor: 500 }, // ₹0–₹199 -> ₹5
  { minMinor: 20_000, maxMinor: 49_900, feeMinor: 1_000 }, // ₹200–₹499 -> ₹10
  { minMinor: 50_000, maxMinor: 99_900, feeMinor: 1_500 }, // ₹500–₹999 -> ₹15
  { minMinor: 100_000, maxMinor: null, feeMinor: 2_000 }, // ₹1000+ -> ₹20 max
];

/**
 * The payment processing fee every booking was charged before it became a per-market setting
 * (2%, no fixed part). Still the answer for a currency with no stored setting and for a booking
 * made before the rate was snapshotted (`Booking.paymentFeeBps` null).
 */
export const DEFAULT_PAYMENT_FEE_BPS = 200;

/**
 * How a market's processing fee is worked out:
 *   - FLAT: a percentage of (tickets after discount + booking fee) plus a fixed part, as every
 *     booking was priced before cost recovery (`percentBps`, `fixedMinor`);
 *   - COST_RECOVERY: exactly the payment provider's cost on what the buyer is charged
 *     (`provider`, see processing-cost.ts). Never more: it is not a revenue source.
 */
export type ProcessingFeeMode = 'FLAT' | 'COST_RECOVERY';

/** How a market's payment processing fee is charged. */
export interface ProcessingFeeRate {
  /** Omitted is FLAT: every rate written before cost recovery. */
  mode?: ProcessingFeeMode;
  /** FLAT: percentage of (tickets after discount + booking fee), in basis points: 250 is 2.5%. */
  percentBps: number;
  /** FLAT: charged once per booking (never per ticket), in minor units: 30 is 30 cents. */
  fixedMinor: number;
  /** The provider's rates: what COST_RECOVERY recovers. Ignored by FLAT. */
  provider?: ProviderCostRate | null;
}

/** Whether a rate prices by the provider's cost (and has the provider's rates to do it). */
export function isCostRecovery(
  rate: ProcessingFeeRate | null | undefined,
): rate is ProcessingFeeRate & { provider: ProviderCostRate } {
  return !!rate && rate.mode === 'COST_RECOVERY' && !!rate.provider;
}

/** Today's rate, and the fallback for any currency without a stored setting. */
export const DEFAULT_PROCESSING_FEE_RATE: Readonly<ProcessingFeeRate> = Object.freeze({
  percentBps: DEFAULT_PAYMENT_FEE_BPS,
  fixedMinor: 0,
});

/**
 * The payment processing fee on one booking.
 *
 *   round half up(percentBps x base / 10000) + fixedMinor
 *
 * where `base` is the tickets after discount plus the booking fee (the amount before this fee
 * and before tax). Rounded ONCE, to a whole minor unit (paisa, cent); `Math.round` on a
 * non-negative number rounds .5 up. The fixed part is added once per booking whatever the
 * number of tickets, and nothing at all is charged when there is nothing to pay (a free event,
 * free tickets, a 100% coupon): a free booking stays free.
 */
export function processingFeeMinor(
  netSubtotalMinor: number,
  bookingFeeMinor: number,
  rate: ProcessingFeeRate,
): number {
  if (netSubtotalMinor <= 0) return 0;
  const base = netSubtotalMinor + bookingFeeMinor;
  return Math.round((rate.percentBps * base) / 10_000) + rate.fixedMinor;
}

/** One kind of ticket in an order, for choosing its fee band. */
export interface FeeLine {
  unitPriceMinor: number;
  quantity: number;
}

/** How one band priced the tickets that fell in it. */
export interface FeeBandPart {
  tier: FeeTier;
  /** Paid tickets in this band. */
  ticketCount: number;
  /** Their share of the order after discount: what a percentage in this band is taken of. */
  amountMinor: number;
  /** What this band charged them (after its own minimum and maximum, if it has them). */
  feeMinor: number;
}

export interface FeeCalcInput {
  subtotalMinor: number;
  feeMode: FeeMode;
  discountMinor?: number;
  tiers?: FeeTier[];
  paymentFeeBps?: number;
  /** The fixed part of the processing fee, once per booking, in minor units. Default 0. */
  paymentFeeFixedMinor?: number;
  /**
   * The whole processing fee rate. When given it wins over `paymentFeeBps` and
   * `paymentFeeFixedMinor`; a COST_RECOVERY rate prices the fee at the provider's cost on what
   * the buyer is charged here (tickets after discount, their share of the fees, and the tax
   * these `taxRules` add).
   */
  processingRate?: ProcessingFeeRate;
  /**
   * The processing fee already worked out by the caller (PricingService, whose tax is
   * asynchronous, finds the cost-recovery fee itself and passes each candidate here). Zero
   * whenever there is nothing to pay.
   */
  paymentFeeOverrideMinor?: number;
  /**
   * The most the booking fee may be, whatever the bands say (a re-priced cost-recovery booking
   * keeps the booking fee it was charged at most). The processing fee is then worked out on the
   * capped booking fee. Omitted or null: no ceiling.
   */
  maxBookingFeeMinor?: number | null;
  /**
   * Paid tickets in the order, for a COMBINED or FIXED_PER_TICKET band's per-ticket part. Every
   * other band type (FLAT included: it is per order) ignores it. Omitted means one, which is what a single-ticket price (the advertised "from"
   * price) is.
   */
  ticketCount?: number;
  /**
   * The order's tickets, one entry per ticket kind: what each costs and how many. Each paid
   * ticket's fee band is chosen by ITS OWN price (see `calculateFees`). Omitted, the order is
   * read as `ticketCount` tickets of equal price - exact for a single ticket and for every
   * caller that prices one ticket kind at a time.
   *
   * Amounts in the subtotal beyond these lines (add-ons and bundles) are not tickets: they pay
   * no platform fee, though the payment processing fee still covers them.
   */
  lines?: readonly FeeLine[];
  /** ISO 4217 currency; flows through to the result. Defaults to INR (seed market). */
  currency?: string;
  /**
   * Tax rules to apply, already loaded from configuration. Omitted or empty means no tax,
   * which is the shipped default — see tax-calculator.ts for why nothing is assumed.
   */
  taxRules?: TaxRuleInput[];
  /** Where/when the sale happens, for matching those rules. */
  taxPlace?: TaxPlace;
}

export interface FeeCalcResult {
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  /** Net of discount — the amount fees are computed on. */
  netSubtotalMinor: number;
  bookingFeeMinor: number;
  paymentFeeMinor: number;
  /** Fee amount the customer pays on top of the net subtotal. */
  customerFeeMinor: number;
  /** Fee amount the organizer absorbs. */
  organizerFeeMinor: number;
  /** Itemised tax, one entry per applicable rule. Empty unless tax is configured. */
  taxLines: TaxLine[];
  /**
   * The platform fee ALL-IN — what it actually costs the customer, tax included.
   *
   * One number rather than two, because "what does this platform charge me" has one answer
   * and neither ₹40.00 nor ₹7.20 is it. Equal to `customerFeeMinor` when the fee's tax was
   * already inside it.
   */
  customerFeeInclusiveMinor?: number;
  /** The combined rate inside that figure — 1800 for an 18% GST, 0 when untaxed. */
  feeTaxRateBasisPoints?: number;
  /** The tax component of the all-in fee. */
  feeTaxMinor?: number;
  /** Total tax the customer pays, the sum of `taxLines`. Zero unless tax is configured. */
  taxMinor: number;
  /**
   * A statutory per-ticket maintenance charge for the whole order, if a jurisdiction's
   * cinema pricing order imposes one. Zero everywhere else.
   *
   * Reported separately from the subtotal and from the fees, and never folded into either:
   * platform-revenue reporting sums the fee columns, and a statutory charge counted as
   * ETicketsGo income would misstate revenue.
   */
  maintenanceMinor?: number;
  /** Whether that amount is already inside the ticket price or was added to the total. */
  maintenanceTreatment?: MaintenanceTreatment;
  /** Amount charged to the customer, tax included. */
  totalMinor: number;
  /**
   * How the booking fee was worked out, when a COMBINED or FIXED_PER_TICKET band or policy set
   * it. Absent for every other fee, so those results are unchanged.
   */
  platformFeeBreakdown?: PlatformFeeBreakdown;
  /**
   * Each band that priced part of the order, in band order. Empty when nothing was charged.
   * A FLAT band is charged once per order (see `calculateFees`), so its part may read 0 when
   * a larger FLAT band in the same order took the charge.
   */
  feeBands?: FeeBandPart[];
}

/**
 * What the configured bands charge on this amount.
 *
 * First match wins, and the caller orders the bands so the most specific scope is tried
 * first. When nothing matches - a schedule with a hole in it - the NEAREST band by amount is
 * used: the highest band that starts at or below this order, or the lowest band when the
 * order is smaller than every band.
 *
 * It used to take the last band in the list instead, which was the largest band only while
 * the list happened to be sorted by amount. Once bands are ordered by scope it is not, and
 * "last in the list" charged a Rs 100 order under a band written for orders above Rs 2,000.
 */
export function resolveBookingTier(amountMinor: number, tiers: FeeTier[]): FeeTier | null {
  for (const tier of tiers) {
    const underMax = tier.maxMinor === null || amountMinor <= tier.maxMinor;
    if (amountMinor >= tier.minMinor && underMax) return tier;
  }
  if (!tiers.length) return null;
  const atOrBelow = tiers.filter((t) => t.minMinor <= amountMinor);
  return atOrBelow.length
    ? atOrBelow.reduce((best, t) => (t.minMinor > best.minMinor ? t : best))
    : tiers.reduce((best, t) => (t.minMinor < best.minMinor ? t : best));
}

/** The snapshot shape: every part, without the charged total (that is `bookingFeeMinor`). */
function breakdownOf(parts: PlatformFeeBreakdown & { totalMinor: number }): PlatformFeeBreakdown {
  const { totalMinor: _total, ...rest } = parts;
  void _total;
  return rest;
}

/**
 * Pure fee calculation. Deterministic and side-effect free so it can be unit
 * tested and reused for both live pricing and historical booking snapshots.
 */
export function calculateFees(input: FeeCalcInput): FeeCalcResult {
  const tiers = input.tiers ?? DEFAULT_FEE_TIERS;
  const bps = input.paymentFeeBps ?? DEFAULT_PAYMENT_FEE_BPS;
  const subtotalMinor = Math.max(0, Math.round(input.subtotalMinor));
  const discountMinor = Math.min(subtotalMinor, Math.max(0, Math.round(input.discountMinor ?? 0)));
  const netSubtotalMinor = subtotalMinor - discountMinor;

  /*
    ── THE BAND IS CHOSEN BY EACH TICKET'S PRICE (owner decision 2026-12-03) ─────────────
    Every paid ticket falls in the band its own price falls in, so two Rs 80 tickets pay the
    Rs 1 - Rs 99.99 band's Rs 5 each (Rs 10), not the band their Rs 160 total would reach.
    Until this change the band was chosen by the whole order's total; bookings priced that
    way keep the fee they were charged (it is stored on the booking, never recomputed).

    Within a band:
      - the per-ticket part (COMBINED, FIXED_PER_TICKET) is charged per paid ticket in it;
      - a percentage (COMBINED, PERCENT) is taken of those tickets' share of the order after
        discount, rounded half up ONCE per band - never per ticket, and no ticket is counted
        in two bands, so nothing is charged twice;
      - a band's minimum and maximum hold what THAT band charges.
    FLAT is "per order", so it is charged once: the largest FLAT amount among the bands the
    order's tickets fall in.

    The band is read from the ticket's price after its share of any discount - the discount
    is taken first, as it always was - so with no coupon it is simply the ticket's price. An
    order with nothing to pay - a free event, free tickets, a 100% coupon - pays no fee.
  */
  const bandParts =
    netSubtotalMinor === 0
      ? []
      : priceTicketsByBand(
          ticketLinesOf(input, subtotalMinor),
          subtotalMinor,
          discountMinor,
          tiers,
        );
  const flatMinor = Math.max(
    0,
    ...bandParts.filter((p) => tierType(p.tier.type) === 'FLAT').map((p) => p.feeMinor),
  );
  let flatCharged = false;
  const feeBands = bandParts.map((p) => {
    if (tierType(p.tier.type) !== 'FLAT') return p;
    const charge = !flatCharged && p.feeMinor === flatMinor;
    if (charge) flatCharged = true;
    return { ...p, feeMinor: charge ? p.feeMinor : 0 };
  });
  const bandsFeeMinor = feeBands.reduce((sum, p) => sum + p.feeMinor, 0);
  const bookingFeeMinor =
    input.maxBookingFeeMinor === undefined || input.maxBookingFeeMinor === null
      ? bandsFeeMinor
      : Math.min(bandsFeeMinor, Math.max(0, input.maxBookingFeeMinor));
  // The snapshot of how a per-ticket fee was worked out, when ONE per-ticket band priced the
  // whole order - the only shape it has ever described. A cart spread over several bands
  // reports each in `feeBands` instead.
  const only = feeBands.length === 1 ? feeBands[0] : null;
  // A booking fee held under its ceiling is no longer what the bands say, so (like a fee a
  // jurisdiction caps) its per-ticket breakdown is not carried.
  const combined =
    bookingFeeMinor === bandsFeeMinor && only && isPerTicketType(only.tier.type)
      ? perTicketFeeParts(only.tier, only.amountMinor, only.ticketCount)
      : null;
  // Tax comes last because it is levied on what the customer is actually charged: the
  // discounted ticket price plus whatever share of the fees they bear. Computing it earlier
  // would tax money the customer never pays.
  const taxOn = (customerFeeMinor: number) =>
    computeTax({
      netSubtotalMinor,
      customerFeeMinor,
      rules: input.taxRules ?? [],
      place: { currency: input.currency ?? 'INR', ...(input.taxPlace ?? {}) },
    });
  const rate: ProcessingFeeRate = input.processingRate ?? {
    percentBps: bps,
    fixedMinor: input.paymentFeeFixedMinor ?? 0,
  };
  let paymentFeeMinor: number;
  if (netSubtotalMinor <= 0) {
    // A free booking stays free, whatever the mode.
    paymentFeeMinor = 0;
  } else if (input.paymentFeeOverrideMinor !== undefined) {
    paymentFeeMinor = Math.max(0, Math.round(input.paymentFeeOverrideMinor));
  } else if (isCostRecovery(rate)) {
    // The provider's cost on what the buyer is charged with this fee in it (processing-cost.ts).
    paymentFeeMinor = costRecoveryFeeMinor((f) => {
      const share = splitFees(input.feeMode, bookingFeeMinor + f).customerFeeMinor;
      return netSubtotalMinor + share + taxOn(share).taxMinor;
    }, rate.provider);
  } else {
    paymentFeeMinor = processingFeeMinor(netSubtotalMinor, bookingFeeMinor, rate);
  }
  const { customerFeeMinor, organizerFeeMinor } = splitFees(
    input.feeMode,
    bookingFeeMinor + paymentFeeMinor,
  );
  const { taxLines, taxMinor } = taxOn(customerFeeMinor);

  return {
    currency: input.currency ?? 'INR',
    subtotalMinor,
    discountMinor,
    netSubtotalMinor,
    bookingFeeMinor,
    paymentFeeMinor,
    customerFeeMinor,
    organizerFeeMinor,
    taxLines,
    taxMinor,
    totalMinor: netSubtotalMinor + customerFeeMinor + taxMinor,
    ...(combined ? { platformFeeBreakdown: breakdownOf(combined) } : {}),
    feeBands,
  };
}

/** Who bears the fees under a fee mode: SHARED gives the buyer the larger half. */
export function splitFees(
  feeMode: FeeMode,
  totalFeesMinor: number,
): { customerFeeMinor: number; organizerFeeMinor: number } {
  switch (feeMode) {
    case FeeMode.CUSTOMER_PAYS:
      return { customerFeeMinor: totalFeesMinor, organizerFeeMinor: 0 };
    case FeeMode.ORGANIZER_PAYS:
      return { customerFeeMinor: 0, organizerFeeMinor: totalFeesMinor };
    case FeeMode.SHARED: {
      const customerFeeMinor = Math.ceil(totalFeesMinor / 2);
      return { customerFeeMinor, organizerFeeMinor: totalFeesMinor - customerFeeMinor };
    }
    default:
      return { customerFeeMinor: 0, organizerFeeMinor: 0 };
  }
}

/** A ticket kind as the band rule reads it: its price, how many, and their amount. */
interface TicketLine {
  unitPriceMinor: number;
  quantity: number;
  amountMinor: number;
}

/**
 * The order's PAID tickets. From the caller's lines when it gave them; otherwise `ticketCount`
 * tickets sharing the subtotal equally (one ticket when no count is given).
 *
 * The lines can never claim more money than the subtotal: if they do (a caller whose subtotal
 * was reduced elsewhere), their amounts are scaled down to it, largest remainder, so a
 * percentage is never taken of money that is not in the order.
 */
function ticketLinesOf(input: FeeCalcInput, subtotalMinor: number): TicketLine[] {
  if (input.lines && input.lines.length > 0) {
    const paid = input.lines
      .map((l) => ({
        unitPriceMinor: Math.max(0, Math.round(l.unitPriceMinor)),
        quantity: Math.max(0, Math.floor(l.quantity)),
      }))
      .filter((l) => l.unitPriceMinor > 0 && l.quantity > 0)
      .map((l) => ({ ...l, amountMinor: l.unitPriceMinor * l.quantity }));
    const total = paid.reduce((s, l) => s + l.amountMinor, 0);
    if (total <= subtotalMinor) return paid;
    const scaled = allocate(
      subtotalMinor,
      paid.map((l) => l.amountMinor),
    );
    return paid.map((l, i) => ({ ...l, amountMinor: scaled[i] }));
  }
  if (subtotalMinor <= 0) return [];
  const count = Math.max(0, Math.floor(input.ticketCount ?? 1));
  return [
    {
      unitPriceMinor: count > 0 ? subtotalMinor / count : subtotalMinor,
      quantity: count,
      amountMinor: subtotalMinor,
    },
  ];
}

/**
 * Share `totalMinor` out in proportion to `weights`, in whole minor units that add up exactly
 * (largest remainder; ties go to the earlier entry).
 */
function allocate(totalMinor: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0 || totalMinor <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (totalMinor * w) / sum);
  const out = exact.map(Math.floor);
  let left = totalMinor - out.reduce((s, v) => s + v, 0);
  const order = exact
    .map((v, i) => ({ i, r: v - Math.floor(v) }))
    .sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i] += 1;
    left -= 1;
  }
  return out;
}

/**
 * Each ticket kind into the band its own price falls in, and what each band charges.
 *
 * The discount is shared across the tickets and any non-ticket amount (add-ons) in proportion
 * to their amounts, so a coupon lowers each ticket's price - and so its band and its fee
 * base - by its fair share and no more.
 */
function priceTicketsByBand(
  lines: TicketLine[],
  subtotalMinor: number,
  discountMinor: number,
  tiers: FeeTier[],
): FeeBandPart[] {
  if (lines.length === 0) return [];
  const ticketsMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  const otherMinor = Math.max(0, subtotalMinor - ticketsMinor);
  const discounts = allocate(discountMinor, [...lines.map((l) => l.amountMinor), otherMinor]);
  const parts = new Map<FeeTier, { ticketCount: number; amountMinor: number }>();
  lines.forEach((line, i) => {
    const netMinor = line.amountMinor - discounts[i];
    if (netMinor <= 0) return;
    // The price of one of these tickets after its share of the discount.
    const netUnitMinor = line.quantity > 0 ? netMinor / line.quantity : netMinor;
    const tier = resolveBookingTier(netUnitMinor, tiers);
    if (!tier) return;
    const part = parts.get(tier) ?? { ticketCount: 0, amountMinor: 0 };
    part.ticketCount += line.quantity;
    part.amountMinor += netMinor;
    parts.set(tier, part);
  });
  return [...parts.entries()]
    .sort(([a], [b]) => a.minMinor - b.minMinor)
    .map(([tier, p]) => ({
      tier,
      ticketCount: p.ticketCount,
      amountMinor: p.amountMinor,
      feeMinor: bandFee(tier, p.amountMinor, p.ticketCount),
    }));
}

/** What one band charges the tickets in it. FLAT is reported here and charged once per order. */
function bandFee(tier: FeeTier, amountMinor: number, ticketCount: number): number {
  if (isPerTicketType(tier.type))
    return perTicketFeeParts(tier, amountMinor, ticketCount).totalMinor;
  if (tier.type === 'PERCENT')
    return applyFeeLimits(percentOf(amountMinor, tier.percentBps), tier).feeMinor;
  return tier.feeMinor;
}
