import { hasTicketOnSale } from '../schema';
import { fromTicketMinor } from '@/features/pricing/price-display';

/*
  "Choose tickets" used to be disabled when there was no "From" price. A US event whose
  cheapest ticket has no all-in figure shows no "From" price (#785), and must stay bookable.
*/
describe('Choose tickets is offered whenever a ticket is on sale', () => {
  const withheld = [
    { priceMinor: 2_400, allInPriceMinor: null, saleState: 'ON_SALE' },
    { priceMinor: 4_600, allInPriceMinor: 4_722, saleState: 'ON_SALE' },
  ];

  it('a US event with a withheld cheapest price has no From figure but can be booked', () => {
    expect(fromTicketMinor(withheld, 'all_in')).toBeNull();
    expect(hasTicketOnSale(withheld)).toBe(true);
  });

  it('nothing on sale: still disabled, as before', () => {
    expect(hasTicketOnSale([{ saleState: 'CLOSED' }, { saleState: 'NOT_YET' }])).toBe(false);
    expect(hasTicketOnSale([])).toBe(false);
    expect(hasTicketOnSale(undefined)).toBe(false);
  });

  it('an older API without saleState counts as on sale, as before', () => {
    expect(hasTicketOnSale([{ saleState: undefined }])).toBe(true);
  });
});
