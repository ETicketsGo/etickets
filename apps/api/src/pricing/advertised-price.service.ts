import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { marketFor, type FeeMode } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { ManualTaxProvider } from '../tax/providers/manual-tax.provider';
import type { TaxProvider } from '../tax/tax-provider.interface';
import { cachedAdvertised } from './advertised-price-cache';
import { saleTaxPlace, ticketTaxCategory, type TaxPlaceEvent } from '../bookings/sale-tax-place';
import {
  isRegulated,
  type PolicyContext,
  type PolicyRow,
} from './cinema-policy/cinema-pricing-policy.resolver';
import { DEFAULT_PROCESSING_FEE_RATE, type FeePlace } from './fee-calculator';
import { PriceDisplayPolicy, type PriceDisplayMode } from './price-display';
import { selectFeePolicy, type FeePolicyRow } from './fee-policy';
import { FeePolicyResolver } from './fee-policy-resolver.service';
import { ProcessingFeeSettingsService } from './processing-fee-settings.service';
import { PricingService } from './pricing.service';

/**
 * A fee waiver or override is advertised only while it is safely alive: not within this long of
 * its end, and not within `POLICY_ORDER_MARGIN` orders of its cap. A card is read before the
 * buyer reaches checkout (and its inputs may be cached for `ADVERTISED_PRICE_TTL_MS`), so a
 * waiver that could run out in between would advertise a price lower than the one charged.
 * Leaving it out only ever makes the advertised price the HIGHER of the two.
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

/** What a ticket is, for the card's quote: the same facts the checkout prices it by. */
export interface AdvertisedTicketFacts {
  /** The ticket's effective tax category (`ticketTaxCategory`), as checkout passes it. */
  taxCategory?: string | null;
  /** The organizer's registered region, the checkout's `supplierRegion`. */
  supplierRegion?: string | null;
}

/** What a card needs to know about its event to quote like the checkout. */
export interface AdvertisedEvent extends TaxPlaceEvent {
  id: string;
  organizationId: string;
  taxCategory?: string | null;
}

/**
 * The place, seller and ticket facts a card quotes with - derived by the checkout's own
 * functions (`saleTaxPlace`, `ticketTaxCategory`), so a venue with no country or region on
 * file falls back to the organizer's registered address exactly as the checkout does, and the
 * card is priced on the same fee band, tax rules and cinema scope as the order.
 */
export function cardQuoteInputs(
  event: AdvertisedEvent,
  ticket: { taxCategory?: string | null } | null,
  at: Date = new Date(),
): {
  place: FeePlace;
  seller: { eventId: string; organizationId: string };
  facts: AdvertisedTicketFacts;
} {
  const sale = saleTaxPlace(event, null, at);
  return {
    place: { country: sale.country ?? null, region: sale.region ?? null },
    seller: { eventId: event.id, organizationId: event.organizationId },
    facts: {
      taxCategory: ticketTaxCategory(ticket, event),
      supplierRegion: sale.supplierRegion ?? null,
    },
  };
}

/** A listing's price for one ticket, and whether every mandatory fee is inside it. */
export interface ListingPrice {
  /**
   * The number a listing may show. In an all-in market: the all-in total, or NULL when no honest
   * all-in figure could be worked out (#785 phase 2: "$X + fees" is not an accepted fallback, so
   * no number is sent at all - an app release that predates the all-in fields then shows no
   * price rather than the lower face price). In an itemised market: the face price, as before.
   */
  priceMinor: number | null;
  /**
   * True: `priceMinor` is the all-in total. Always false in an itemised market.
   */
  includesFees: boolean;
  /**
   * True only in an all-in market when the event has a paid ticket but no honest all-in figure:
   * `priceMinor` is null and the storefront says "See prices" instead of a number.
   */
  withheld: boolean;
}

/**
 * The price a listing advertises, under the display mode of the event's market.
 *
 * ── THE ALL-IN PRICE IS THE CHECKOUT'S OWN QUOTE (issue #785) ──────────────────────
 * In an all-in market the price is `PricingService.quote` for one ticket - the same class, the
 * same code - with the ticket's tax category, less only tax ADDED on top (government charges
 * may be shown separately under 16 CFR 464). The quote's configuration reads (fee bands, tax
 * rules, the processing rate, active fee policies) go through a shared cache of at most 30 s
 * that every writer of those tables clears (`advertised-price-cache.ts`), so a listing of 24
 * events costs a handful of reads, not a quote's worth per card.
 *
 * ── FAIL CLOSED ────────────────────────────────────────────────────────────────────
 * Anything that stops an honest figure - a tax rule that cannot rate the ticket, a quote that
 * fails, a database error, an external tax service (never called from a listing), a regulated
 * cinema whose checkout applies a policy effect - makes THAT card show no price at all
 * (`priceMinor: null`, `withheld: true`; the storefront says "See prices") and logs a warning
 * with the event id. Never a lower figure, and never an error that takes the whole listing down.
 */
@Injectable()
export class AdvertisedPriceService {
  private readonly policy: PriceDisplayPolicy;
  private readonly logger = new Logger(AdvertisedPriceService.name);
  private readonly cardPricing: PricingService;
  private readonly externalTax: boolean;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    /** Optional on the end, as in PricingService; PricingModule always provides it. */
    @Optional() private readonly feePolicies?: FeePolicyResolver,
    /** The market's processing fee rate; absent, the default 2%. */
    @Optional() private readonly processingFees?: ProcessingFeeSettingsService,
  ) {
    // Parsed once, at construction. An unrecognised value is refused rather than defaulted,
    // because defaulting would advertise the wrong price in whichever market it was set for.
    this.policy = new PriceDisplayPolicy(
      config.get<string>('PRICE_DISPLAY_MODE'),
      config.get<string>('PRICE_DISPLAY_MODE_BY_MARKET'),
    );
    this.externalTax = (config.get<string>('TAX_PROVIDER') ?? 'manual') === 'external';
    /*
      The checkout's PricingService, built over cached configuration reads. Only `feeRule` and
      the tax rules are read through it; the processing rate and the fee policy are passed in
      (the resolver is handed over only so a pinned policy is honoured; it is never asked).
    */
    const cachedReads = {
      feeRule: {
        findMany: (args: unknown) =>
          cachedAdvertised(`feeRule|${JSON.stringify(args)}`, () =>
            this.prisma.feeRule.findMany(args as never),
          ),
      },
      taxRule: {
        findMany: (args: unknown) =>
          cachedAdvertised(`taxRule|${JSON.stringify(args)}`, () =>
            this.prisma.taxRule.findMany(args as never),
          ),
      },
    };
    // With an external tax provider no card is quoted at all (see quoteOneTicket); this
    // provider is only a guard that it is never called from a listing.
    const tax: TaxProvider = this.externalTax
      ? new NoListingTax()
      : new ManualTaxProvider(cachedReads as never);
    this.cardPricing = new PricingService(cachedReads as never, tax, config, this.feePolicies);
  }

  /**
   * How prices are shown for an event sold in this currency at a venue in this country
   * (issue #785): `all_in` in the US, the configured mode elsewhere.
   */
  modeFor(currency: string | null | undefined, country?: string | null): PriceDisplayMode {
    return this.policy.modeFor({ currency, countryCode: marketFor(country)?.code ?? null });
  }

  /**
   * A listing's price for one ticket. Itemised market (India): the face price, nothing read.
   * All-in market: the all-in total, or - failing closed - NO price (`priceMinor: null`,
   * `withheld: true`). Never throws.
   */
  async listingPrice(
    basePriceMinor: number | null,
    feeMode: FeeMode,
    currency = 'INR',
    place: FeePlace = {},
    seller: { eventId?: string | null; organizationId?: string | null } = {},
    facts: AdvertisedTicketFacts = {},
  ): Promise<ListingPrice> {
    if (this.modeFor(currency, place.country) !== 'all_in') {
      return { priceMinor: basePriceMinor, includesFees: false, withheld: false };
    }
    const allIn = await this.allInForTicket(
      basePriceMinor,
      feeMode,
      currency,
      place,
      seller,
      facts,
    );
    if (allIn !== null) return { priceMinor: allIn, includesFees: true, withheld: false };
    // No ticket at all: nothing to show, as before. A paid ticket with no honest all-in figure:
    // no number at all (never the face price, which is below the checkout total).
    return { priceMinor: null, includesFees: false, withheld: basePriceMinor !== null };
  }

  /** `listingPrice(...).priceMinor`, for callers that only need the number. */
  async forTicket(
    basePriceMinor: number | null,
    feeMode: FeeMode,
    currency = 'INR',
    place: FeePlace = {},
    seller: { eventId?: string | null; organizationId?: string | null } = {},
    facts: AdvertisedTicketFacts = {},
  ): Promise<number | null> {
    return (await this.listingPrice(basePriceMinor, feeMode, currency, place, seller, facts))
      .priceMinor;
  }

  /**
   * One ticket's ALL-IN price - the checkout quote for one ticket less any tax added on top -
   * whatever the market's mode. Null when no honest figure can be given (see FAIL CLOSED).
   * Never throws. A free ticket (or none) is returned as it is.
   */
  async allInForTicket(
    basePriceMinor: number | null,
    feeMode: FeeMode,
    currency = 'INR',
    place: FeePlace = {},
    seller: { eventId?: string | null; organizationId?: string | null } = {},
    facts: AdvertisedTicketFacts = {},
  ): Promise<number | null> {
    if (basePriceMinor === null || basePriceMinor <= 0) return basePriceMinor;
    const key = JSON.stringify([
      'card',
      basePriceMinor,
      feeMode,
      currency,
      place.country ?? null,
      place.region ?? null,
      seller.eventId ?? null,
      seller.organizationId ?? null,
      facts.taxCategory ?? null,
      facts.supplierRegion ?? null,
    ]);
    try {
      return await cachedAdvertised(key, () =>
        this.quoteOneTicket(basePriceMinor, feeMode, currency, place, seller, facts),
      );
    } catch (err) {
      this.logger.warn(
        `All-in price unavailable for event ${seller.eventId ?? '-'} (${currency} ${basePriceMinor}); ` +
          `showing no price. ${(err as Error)?.message ?? err}`,
      );
      return null;
    }
  }

  private async quoteOneTicket(
    basePriceMinor: number,
    feeMode: FeeMode,
    currency: string,
    place: FeePlace,
    seller: { eventId?: string | null; organizationId?: string | null },
    facts: AdvertisedTicketFacts,
  ): Promise<number> {
    const now = new Date();
    if (this.externalTax) {
      // A listing never calls an external tax service (a request per card), so it cannot know
      // the tax a gross-up or an inclusive rate would need: every card shows no price.
      throw new Error('tax comes from an external provider, which listings never call');
    }
    if (await this.regulatedCinemaMarket(place.country)) {
      // The checkout may add a maintenance charge or cap the fee here; not modelled on a card.
      throw new Error('a cinema pricing policy is active in this market');
    }
    const rate = await cachedAdvertised(`rate|${currency}`, async () =>
      this.processingFees
        ? this.processingFees.rateFor(currency)
        : { ...DEFAULT_PROCESSING_FEE_RATE },
    );
    const policy = advertisablePolicy(await this.policyFor(currency, seller, now), now);
    const quote = await this.cardPricing.quote(
      basePriceMinor,
      feeMode,
      0,
      currency,
      {
        country: place.country ?? null,
        region: place.region ?? null,
        supplierRegion: facts.supplierRegion ?? null,
        customerRegion: null,
        at: now,
      },
      [{ unitPriceMinor: basePriceMinor, quantity: 1, category: facts.taxCategory ?? null }],
      undefined,
      { pinned: policy },
      rate,
    );
    // Tax added on top is shown separately (and before payment) at checkout; tax already
    // inside the price stays in it.
    const addedTax = quote.taxLines
      .filter((line) => !line.inclusive)
      .reduce((sum, line) => sum + line.amountMinor, 0);
    return quote.totalMinor - addedTax;
  }

  /** The policy the checkout would pick for this seller now, from the cached active set. */
  private async policyFor(
    currency: string,
    seller: { eventId?: string | null; organizationId?: string | null },
    at: Date,
  ): Promise<FeePolicyRow | null> {
    if (!this.feePolicies || (!seller.eventId && !seller.organizationId)) return null;
    const resolver = this.feePolicies;
    const active = await cachedAdvertised('policies|active', () => resolver.allActive());
    return selectFeePolicy(active, currency, { ...seller, at });
  }

  /**
   * Whether the checkout could apply a cinema pricing policy in this country: the checkout's
   * own test (`isRegulated`, a case-insensitive match of the policy's country or '*'), asked of
   * the country as stored AND its market code and name. That is a superset of what the checkout
   * matches, so a spelling difference can only withhold a card's price, never under-price it.
   * One cached read of the ACTIVE policies serves every card.
   */
  private async regulatedCinemaMarket(country?: string | null): Promise<boolean> {
    const active = await cachedAdvertised('cinemaPolicies|active', () =>
      this.prisma.cinemaPricingPolicy.findMany({ where: { status: 'ACTIVE' } }),
    );
    if (active.length === 0) return false;
    const market = marketFor(country);
    const spellings = [country ?? null, market?.code ?? null, market?.name ?? null];
    return spellings.some((spelling) =>
      isRegulated(active as unknown as PolicyRow[], { country: spelling } as PolicyContext),
    );
  }
}

/** The tax "provider" a listing uses when the real one is an external service: never called. */
class NoListingTax implements TaxProvider {
  readonly name = 'none-for-listings';
  async quote(): Promise<never> {
    throw new Error('listings do not call the external tax provider');
  }
}
