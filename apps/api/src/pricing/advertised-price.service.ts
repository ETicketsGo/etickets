import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { marketFor, type FeeMode } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import {
  applicableTiers,
  DEFAULT_FEE_TIERS,
  feeTierFromRule,
  type FeePlace,
  type FeeTier,
} from './fee-calculator';
import { advertisedPriceMinor, PriceDisplayPolicy, type PriceDisplayMode } from './price-display';
import { policyFeeTiers, type FeePolicyRow } from './fee-policy';
import { FeePolicyResolver } from './fee-policy-resolver.service';
import { ProcessingFeeSettingsService } from './processing-fee-settings.service';

/**
 * How long a listing trusts a resolved fee policy. Unlike the fee bands, policies start, end
 * and run out by themselves, so they are not cached for the process lifetime. A minute keeps a
 * listing page to one lookup per event per minute and lets an expired waiver leave the card
 * within a minute of leaving the checkout (which never caches).
 */
const POLICY_TTL_MS = 60_000;

/**
 * The price a listing advertises, under whichever display mode is configured.
 *
 * ── WHY ONE SERVICE RATHER THAN THE HELPER AT EACH CALL SITE ───────────────────────
 * A buyer sees "from ₹799" on a search result, a recommendation carousel, a movie page and
 * an event card. If some of those apply the all-in rule and others do not, the platform is
 * advertising two different prices for the same ticket — which is worse than advertising
 * the bare price consistently, and is precisely the exposure the all-in rules exist to
 * address. Funnelling every surface through one object makes that mistake visible: a new
 * listing endpoint either injects this or it does not.
 *
 * Fee tiers are cached for the process lifetime per currency. They are configuration that
 * changes on the order of never, and a listing page renders dozens of cards — a query per
 * card to compute an advertised price would be a self-inflicted N+1 on the hottest path in
 * the product.
 */
@Injectable()
export class AdvertisedPriceService {
  private readonly policy: PriceDisplayPolicy;
  private readonly tierCache = new Map<string, FeeTier[]>();
  private readonly policyCache = new Map<string, { at: number; policy: FeePolicyRow | null }>();

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    /** Optional on the end, as in PricingService; PricingModule always provides it. */
    @Optional() private readonly feePolicies?: FeePolicyResolver,
    /** The market's processing fee rate (cached a minute); absent, the default 2%. */
    @Optional() private readonly processingFees?: ProcessingFeeSettingsService,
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
   * The bands this listing's price is built from - the ones that apply AT THE VENUE.
   *
   * The place used to be left out here, so a card added up every band configured for the
   * currency while checkout used only the ones scoped to the venue. With one India-scoped
   * band beside the national schedule the card advertised one fee and the checkout charged
   * another, which is the exact thing this service exists to prevent.
   *
   * The cache is keyed by place as well, because two venues in the same currency can now
   * legitimately resolve different bands.
   */
  private async tiersFor(currency: string, place: FeePlace = {}): Promise<FeeTier[]> {
    const key = `${currency}|${place.country ?? '*'}|${place.region ?? '*'}`;
    const cached = this.tierCache.get(key);
    if (cached) return cached;
    const rules = await this.prisma.feeRule.findMany({
      where: { active: true, currency },
      orderBy: { minMinor: 'asc' },
    });
    const applicable = applicableTiers(rules, place);
    const tiers = applicable.length ? applicable.map(feeTierFromRule) : DEFAULT_FEE_TIERS;
    this.tierCache.set(key, tiers);
    return tiers;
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
    place: FeePlace = {},
    seller: { eventId?: string | null; organizationId?: string | null } = {},
  ): Promise<number | null> {
    if (this.modeFor(currency, place.country) !== 'all_in') return basePriceMinor;
    return this.allInForTicket(basePriceMinor, feeMode, currency, place, seller);
  }

  /**
   * One ticket's ALL-IN price - face price plus every fee the buyer must pay (booking fee and
   * processing fee, as the checkout charges them for one ticket) - whatever the market's mode.
   * Tax is not in it: 16 CFR 464 lets government charges be shown separately, and the buyer's
   * tax is not known while they browse. Same calculator, bands, policy and processing rate as
   * `POST /bookings/quote`, so for one ticket it IS the checkout total before tax.
   */
  async allInForTicket(
    basePriceMinor: number | null,
    feeMode: FeeMode,
    currency = 'INR',
    /** The venue's country and region, so the card quotes the fee the checkout will charge. */
    place: FeePlace = {},
    /**
     * The event and its organizer, so a fee waiver or override shows on the card exactly as
     * the checkout will apply it (same resolver, same precedence). Omitted, none is applied.
     */
    seller: { eventId?: string | null; organizationId?: string | null } = {},
  ): Promise<number | null> {
    if (basePriceMinor === null) return basePriceMinor;
    const mode: PriceDisplayMode = 'all_in';
    // The processing fee as checkout charges it for one ticket: this market's rate.
    const rate = this.processingFees ? await this.processingFees.cachedRateFor(currency) : null;
    const processing = rate ? { processingRate: rate } : {};
    const base = advertisedPriceMinor({
      basePriceMinor,
      mode,
      feeMode,
      tiers: await this.tiersFor(currency, place),
      currency,
      ...processing,
    });
    const policy = await this.policyFor(currency, seller);
    if (!policy) return base;
    /*
      The lower of the two, as the checkout charges (`calculateFeesWithPolicy`): an override
      only ever lowers the booking fee, and the advertised total rises and falls with it.
    */
    return Math.min(
      base,
      advertisedPriceMinor({
        basePriceMinor,
        mode,
        feeMode,
        tiers: policyFeeTiers(policy),
        currency,
        ...processing,
      }),
    );
  }

  private async policyFor(
    currency: string,
    seller: { eventId?: string | null; organizationId?: string | null },
  ): Promise<FeePolicyRow | null> {
    if (!this.feePolicies || (!seller.eventId && !seller.organizationId)) return null;
    const key = `${currency}|${seller.eventId ?? '-'}|${seller.organizationId ?? '-'}`;
    const now = Date.now();
    const cached = this.policyCache.get(key);
    if (cached && now - cached.at < POLICY_TTL_MS) return cached.policy;
    const policy = await this.feePolicies.resolve(currency, { ...seller, at: new Date(now) });
    // Bounded: a listing walks many events, and nothing else ever evicts.
    if (this.policyCache.size > 5_000) this.policyCache.clear();
    this.policyCache.set(key, { at: now, policy });
    return policy;
  }
}
