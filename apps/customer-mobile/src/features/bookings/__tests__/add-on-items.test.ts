import { addOnItems, bookingDetailSchema, ticketCount } from '../schema';

describe('add-ons on a booking', () => {
  const items = [
    { kind: 'TICKET', quantity: 2, ticketType: { name: 'General' } },
    { kind: 'ADDON', quantity: 1, addOn: { name: 'Parking', type: 'PARKING' } },
    { kind: 'ADDON', quantity: 3, label: 'Poster', addOn: { name: 'Merch' } },
    { kind: 'BUNDLE', quantity: 1, bundle: { name: 'Combo' } },
  ];

  it('lists add-ons by name and quantity, not tickets or bundles', () => {
    expect(addOnItems({ items })).toEqual([
      { name: 'Parking', quantity: 1 },
      { name: 'Poster', quantity: 3 },
    ]);
  });

  it('is empty for an older API without items', () => {
    expect(addOnItems({ items: undefined })).toEqual([]);
    expect(addOnItems({ items: null })).toEqual([]);
  });

  it('add-ons are not counted as tickets', () => {
    expect(ticketCount({ items, tickets: [] })).toBe(2);
  });

  it('the booking schema keeps the add-on lines', () => {
    const parsed = bookingDetailSchema.parse({
      id: 'b1',
      eventId: 'e1',
      eventSessionId: 's1',
      reference: null,
      buyerName: 'A',
      buyerEmail: 'a@test.test',
      status: 'CONFIRMED',
      currency: 'USD',
      subtotalMinor: 0,
      bookingFeeMinor: 0,
      paymentFeeMinor: 0,
      discountMinor: 0,
      customerFeeMinor: 0,
      totalMinor: 0,
      holdExpiresAt: null,
      confirmedAt: null,
      cancelledAt: null,
      createdAt: '2026-12-01T00:00:00Z',
      event: { title: 'T', slug: 't' },
      eventSession: { startsAt: '2026-12-02T00:00:00Z' },
      items,
    });
    expect(addOnItems(parsed)).toHaveLength(2);
  });
});
