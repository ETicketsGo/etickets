import { Logger } from '@nestjs/common';
import { PublicEventsService } from './public-events.service';
import { AdvertisedPriceService } from '../pricing/advertised-price.service';
import { invalidateAdvertisedPrices } from '../pricing/advertised-price-cache';
import { FeePolicyResolver } from '../pricing/fee-policy-resolver.service';

/**
 * The load and the blast radius of US all-in prices on public pages (#785 review, round 3).
 *
 * Every all-in card is a full checkout quote. These pin that a page of them costs a bounded,
 * small number of database reads - not a quote's worth per card - and that one card that
 * cannot be priced degrades to "+ fees" instead of failing the page.
 */

const USD_FLAT_BANDS = [
  { minMinor: 0, maxMinor: 2_499, feeMinor: 99, country: 'United States', region: '*' },
  { minMinor: 2_500, maxMinor: null, feeMinor: 149, country: 'United States', region: '*' },
];

/** A database whose pricing tables count every read. */
function pricingDb() {
  return {
    feeRule: { findMany: jest.fn(async () => USD_FLAT_BANDS) },
    taxRule: { findMany: jest.fn(async () => []) },
    cinemaPricingPolicy: { findMany: jest.fn(async () => []) },
    platformFeePolicy: { findMany: jest.fn(async () => []) },
  };
}

function pricingReads(db: ReturnType<typeof pricingDb>, rateFor: jest.Mock): number {
  return (
    db.feeRule.findMany.mock.calls.length +
    db.taxRule.findMany.mock.calls.length +
    db.cinemaPricingPolicy.findMany.mock.calls.length +
    db.platformFeePolicy.findMany.mock.calls.length +
    rateFor.mock.calls.length
  );
}

function advertisedOver(db: ReturnType<typeof pricingDb>) {
  const rateFor = jest.fn(async () => ({ percentBps: 200, fixedMinor: 0 }));
  const advertised = new AdvertisedPriceService(
    db as never,
    { get: () => undefined } as never,
    new FeePolicyResolver(db as never),
    { rateFor } as never,
  );
  return { advertised, rateFor };
}

const usCard = (i: number) => ({
  id: `ev${i}`,
  organizationId: `org${i % 3}`,
  title: `Show ${i}`,
  slug: `show-${i}`,
  category: 'Music',
  feeMode: 'CUSTOMER_PAYS',
  taxCategory: null,
  venue: { name: 'Hall', city: 'San Francisco', country: 'US', region: 'CA', timezone: null },
  organization: { name: 'Org' },
  images: [],
  sessions: [
    {
      startsAt: new Date('2027-01-10T03:00:00Z'),
      ticketTypes: [{ priceMinor: 1_500 + (i % 6) * 500, currency: 'USD', taxCategory: null }],
    },
  ],
});

beforeEach(() => invalidateAdvertisedPrices());

describe('a 24-card US listing', () => {
  it('prices every card all-in with a bounded number of reads', async () => {
    const db = pricingDb();
    const { advertised, rateFor } = advertisedOver(db);
    const rows = Array.from({ length: 24 }, (_, i) => usCard(i));
    const prisma = {
      ...db,
      event: { count: jest.fn(async () => rows.length), findMany: jest.fn(async () => rows) },
      $transaction: jest.fn(async (qs: Promise<unknown>[]) => Promise.all(qs)),
    };
    const service = new PublicEventsService(prisma as never, advertised);

    const page = await service.list({ page: 1, pageSize: 24 });

    expect(page.data).toHaveLength(24);
    for (const card of page.data) {
      expect(card.priceDisplayMode).toBe('all_in');
      expect(card.fromPriceIncludesFees).toBe(true);
    }
    // One read of each input for the whole page (bands, tax rules, cinema policies, fee
    // policies, processing rate) - not 24 of each.
    expect(pricingReads(db, rateFor)).toBeLessThanOrEqual(5);

    // A second page within the cache window reads nothing more.
    await service.list({ page: 1, pageSize: 24 });
    expect(pricingReads(db, rateFor)).toBeLessThanOrEqual(5);
  });

  it('one card that cannot be priced shows no price at all (withheld); the page still loads', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const db = pricingDb();
    const { advertised } = advertisedOver(db);
    // The checkout's quote fails for one event only (say a lost connection mid-read).
    const quote = (advertised as unknown as { quoteOneTicket: (...a: unknown[]) => unknown })
      .quoteOneTicket;
    jest.spyOn(advertised as never, 'quoteOneTicket' as never).mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const seller = args[4] as { eventId: string };
      if (seller.eventId === 'ev3') return Promise.reject(new Error('connection reset'));
      return quote.apply(this, args);
    } as never);
    const rows = Array.from({ length: 6 }, (_, i) => usCard(i));
    const prisma = {
      ...db,
      event: { count: jest.fn(async () => rows.length), findMany: jest.fn(async () => rows) },
      $transaction: jest.fn(async (qs: Promise<unknown>[]) => Promise.all(qs)),
    };
    const page = await new PublicEventsService(prisma as never, advertised).list({
      page: 1,
      pageSize: 10,
    });

    const broken = page.data.find((c) => c.id === 'ev3')!;
    // #785 phase 2: no number at all - never the face price, which is below the checkout total
    // and which an app build that predates the all-in fields would show as the price.
    expect(broken.fromPriceMinor).toBeNull();
    expect(broken.fromPriceIncludesFees).toBe(false);
    expect(broken.fromPriceWithheld).toBe(true);
    for (const card of page.data.filter((c) => c.id !== 'ev3')) {
      expect(card.fromPriceWithheld).toBe(false);
      const face = rows.find((r) => r.id === card.id)!.sessions[0].ticketTypes[0].priceMinor;
      expect(card.fromPriceMinor).toBeGreaterThan(face);
    }
    expect(page.data.filter((c) => c.fromPriceIncludesFees)).toHaveLength(5);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ev3'));
    warn.mockRestore();
  });

  it('an India listing reads no pricing table at all', async () => {
    const db = pricingDb();
    const { advertised, rateFor } = advertisedOver(db);
    const rows = Array.from({ length: 24 }, (_, i) => ({
      ...usCard(i),
      venue: { name: 'Hall', city: 'Hyderabad', country: 'India', region: 'TG', timezone: null },
      sessions: [
        {
          startsAt: new Date('2027-01-10T03:00:00Z'),
          ticketTypes: [{ priceMinor: 49_900, currency: 'INR', taxCategory: null }],
        },
      ],
    }));
    const prisma = {
      ...db,
      event: { count: jest.fn(async () => rows.length), findMany: jest.fn(async () => rows) },
      $transaction: jest.fn(async (qs: Promise<unknown>[]) => Promise.all(qs)),
    };
    const page = await new PublicEventsService(prisma as never, advertised).list({
      page: 1,
      pageSize: 24,
    });
    expect(page.data.every((c) => c.fromPriceMinor === 49_900)).toBe(true);
    expect(page.data.every((c) => c.priceDisplayMode === 'itemised')).toBe(true);
    // India: the face price, exactly as before; never withheld.
    expect(page.data.every((c) => c.fromPriceWithheld === false)).toBe(true);
    expect(pricingReads(db, rateFor)).toBe(0);
  });
});

describe('a listing card for a venue with no region on file', () => {
  it("is priced at the organizer's registered region, as the checkout prices it", async () => {
    const db = pricingDb();
    db.feeRule.findMany.mockResolvedValue([
      { minMinor: 0, maxMinor: null, feeMinor: 99, country: 'United States', region: '*' },
      { minMinor: 0, maxMinor: null, feeMinor: 300, country: 'United States', region: 'CA' },
    ] as never);
    const { advertised } = advertisedOver(db);
    const row = {
      ...usCard(0),
      venue: { name: 'Hall', city: 'San Francisco', country: 'US', region: null, timezone: null },
      organization: { name: 'Org', registeredCountry: 'United States', registeredRegion: 'CA' },
    };
    const prisma = {
      ...db,
      event: { count: jest.fn(async () => 1), findMany: jest.fn(async () => [row]) },
      $transaction: jest.fn(async (qs: Promise<unknown>[]) => Promise.all(qs)),
    };
    const page = await new PublicEventsService(prisma as never, advertised).list({
      page: 1,
      pageSize: 10,
    });
    // $15.00 + the CA band's $3.00 + 2% of $18.00 ($0.36) = $18.36; the national band would
    // have advertised $16.31, less than the checkout charges.
    expect(page.data[0].fromPriceMinor).toBe(1_836);
    expect(page.data[0].fromPriceIncludesFees).toBe(true);
  });
});

describe('a US event page with 30 dates x 4 ticket types', () => {
  it('quotes each distinct ticket once, with a bounded number of reads', async () => {
    const db = pricingDb();
    const { advertised, rateFor } = advertisedOver(db);
    const quoteSpy = jest.spyOn(advertised as never, 'quoteOneTicket' as never);
    const prices = [1_500, 2_500, 4_000, 9_000];
    const sessions = Array.from({ length: 30 }, (_, d) => ({
      id: `s${d}`,
      startsAt: new Date(Date.UTC(2027, 0, 1 + d, 3)),
      endsAt: new Date(Date.UTC(2027, 0, 1 + d, 5)),
      status: 'SCHEDULED',
      screenId: null,
      screen: null,
      ticketTypes: prices.map((priceMinor, k) => ({
        id: `t${d}-${k}`,
        name: `Tier ${k}`,
        priceMinor,
        currency: 'USD',
        taxCategory: 'CONCERT',
        capacity: 100,
        sold: 0,
        maxPerOrder: 10,
        status: 'ACTIVE',
        inventory: null,
      })),
    }));
    const findUnique = jest.fn(async () => ({
      id: 'ev-us',
      slug: 'ev-us',
      title: 'Gig',
      status: 'PUBLISHED',
      isFree: false,
      feeMode: 'CUSTOMER_PAYS',
      taxCategory: null,
      images: [],
      venue: { name: 'Hall', city: 'San Francisco', country: 'US', region: 'CA', timezone: null },
      organization: {
        id: 'org-us',
        name: 'Org',
        cashPaymentsEnabled: false,
        status: 'APPROVED',
        registeredRegion: 'CA',
      },
      sessions,
    }));
    const service = new PublicEventsService(
      {
        ...db,
        event: { findUnique },
        eventSession: { findFirst: jest.fn(async () => null) },
      } as never,
      advertised,
    );

    const event = await service.getBySlug('ev-us');

    const types = event.sessions.flatMap((s) => s.ticketTypes);
    expect(types).toHaveLength(120);
    expect(types.every((t) => typeof t.allInPriceMinor === 'number')).toBe(true);
    // 120 ticket types, 4 distinct (price, tax category): 4 quotes, not 120.
    expect(quoteSpy).toHaveBeenCalledTimes(prices.length);
    expect(pricingReads(db, rateFor)).toBeLessThanOrEqual(5);
  });
});
