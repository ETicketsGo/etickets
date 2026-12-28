import { describe, expect, it } from 'vitest';
import { bookingsSummary, ORDERS_PAGE_SIZE } from './orders-summary';

describe('bookingsSummary', () => {
  it('counts bookings and says how many abandoned checkouts are hidden', () => {
    expect(bookingsSummary(20, 14)).toBe('20 bookings, 14 abandoned checkouts hidden');
    expect(bookingsSummary(1, 1)).toBe('1 booking, 1 abandoned checkout hidden');
  });
  it('says nothing about abandoned checkouts when none are hidden', () => {
    expect(bookingsSummary(34, 0)).toBe('34 bookings');
  });
  it('pages 25 at a time', () => {
    expect(ORDERS_PAGE_SIZE).toBe(25);
  });
});
