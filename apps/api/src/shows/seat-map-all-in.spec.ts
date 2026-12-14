import { ShowsService } from './shows.service';

/**
 * The seat map's all-in price table (#785 review, round 3).
 *
 * Each face price the map can draw gets the checkout's one-ticket total for the tickets at that
 * price, quoted with each ticket's own tax category. A price that cannot be quoted is left out
 * of the table, and the storefront then draws it as "$X + fees" - never as the face price
 * passed off as the total.
 */

type SeatMapPriceDisplay = (
  session: unknown,
  extraPrices: number[],
) => Promise<{
  priceDisplayMode: string;
  allInPriceMinorByPrice: Record<string, number> | null;
}>;

function serviceWith(advertised: unknown): { seatMapPriceDisplay: SeatMapPriceDisplay } {
  const service = Object.create(ShowsService.prototype) as Record<string, unknown>;
  service.advertised = advertised;
  return service as unknown as { seatMapPriceDisplay: SeatMapPriceDisplay };
}

const event = {
  id: 'ev-us',
  organizationId: 'org-us',
  feeMode: 'CUSTOMER_PAYS',
  taxCategory: 'CONCERT',
  organization: { registeredRegion: 'CA' },
  venue: { country: 'US', region: 'CA' },
};

describe('seat map all-in prices', () => {
  it("quotes each price with its tickets' tax category, takes the higher on a clash, and omits one it cannot quote", async () => {
    const allInForTicket = jest.fn(
      async (
        price: number,
        _m: unknown,
        _c: unknown,
        _p: unknown,
        _s: unknown,
        facts: { taxCategory: string | null; supplierRegion: string | null },
      ) => {
        if (price === 9_000) return null; // the quote failed for this price
        return price + (facts.taxCategory === 'SPORTS' ? 300 : 200);
      },
    );
    const service = serviceWith({ modeFor: () => 'all_in', allInForTicket });
    const out = await service.seatMapPriceDisplay(
      {
        event,
        ticketTypes: [
          { priceMinor: 2_500, currency: 'USD', taxCategory: null }, // the event's: CONCERT
          { priceMinor: 2_500, currency: 'USD', taxCategory: 'SPORTS' },
          { priceMinor: 9_000, currency: 'USD', taxCategory: null },
        ],
      },
      [4_000], // a category's base price no ticket type carries
    );

    expect(out.priceDisplayMode).toBe('all_in');
    expect(out.allInPriceMinorByPrice).toEqual({ '2500': 2_800, '4000': 4_200 });
    // Every quote carried the checkout's facts.
    expect(allInForTicket).toHaveBeenCalledWith(
      2_500,
      'CUSTOMER_PAYS',
      'USD',
      { country: 'US', region: 'CA' },
      { eventId: 'ev-us', organizationId: 'org-us' },
      { taxCategory: 'CONCERT', supplierRegion: 'CA' },
    );
    expect(allInForTicket).toHaveBeenCalledWith(
      4_000,
      expect.anything(),
      'USD',
      expect.anything(),
      expect.anything(),
      { taxCategory: 'CONCERT', supplierRegion: 'CA' },
    );
  });

  it('an itemised market gets no table and asks for nothing', async () => {
    const allInForTicket = jest.fn();
    const service = serviceWith({ modeFor: () => 'itemised', allInForTicket });
    const out = await service.seatMapPriceDisplay(
      { event, ticketTypes: [{ priceMinor: 49_900, currency: 'INR', taxCategory: null }] },
      [],
    );
    expect(out).toEqual({ priceDisplayMode: 'itemised', allInPriceMinorByPrice: null });
    expect(allInForTicket).not.toHaveBeenCalled();
  });
});
