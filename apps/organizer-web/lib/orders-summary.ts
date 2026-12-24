/** Bookings per page on an event's Orders tab. */
export const ORDERS_PAGE_SIZE = 25;

/**
 * The line above the orders table: how many bookings, and how many abandoned checkouts (unpaid
 * holds that ran out) were left out of that count.
 */
export function bookingsSummary(total: number, expiredHidden: number): string {
  const n = `${total} ${total === 1 ? 'booking' : 'bookings'}`;
  if (expiredHidden <= 0) return n;
  return `${n}, ${expiredHidden} abandoned ${expiredHidden === 1 ? 'checkout' : 'checkouts'} hidden`;
}
