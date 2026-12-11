import { describe, expect, it } from 'vitest';
import { sessionOnSale, sessionRunningOnSale, sessionSalesCloseTime } from './sales-window';

const startsAt = '2026-12-20T18:00:00.000Z';
const close = '2026-12-20T20:30:00.000Z';
const during = new Date('2026-12-20T19:00:00.000Z').getTime();

describe('sales window on a page', () => {
  it('closes at the start when the API sends no close time', () => {
    expect(sessionSalesCloseTime({ startsAt })).toBe(new Date(startsAt).getTime());
    expect(sessionOnSale({ startsAt }, during)).toBe(false);
    expect(sessionRunningOnSale({ startsAt }, during)).toBe(false);
  });

  it('keeps a running session on sale until its close time', () => {
    expect(sessionOnSale({ startsAt, salesCloseAt: close }, during)).toBe(true);
    expect(sessionRunningOnSale({ startsAt, salesCloseAt: close }, during)).toBe(true);
    expect(sessionOnSale({ startsAt, salesCloseAt: close }, new Date(close).getTime())).toBe(false);
  });

  it('does not call a session that has not started "on now"', () => {
    const before = new Date('2026-12-20T17:00:00.000Z').getTime();
    expect(sessionRunningOnSale({ startsAt, salesCloseAt: close }, before)).toBe(false);
    expect(sessionOnSale({ startsAt, salesCloseAt: close }, before)).toBe(true);
  });
});
