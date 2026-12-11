import { STARTED_NO_REFUND, isRunningOnSale, onNowText } from '../sales-window';

const startsAt = '2026-12-20T18:00:00.000Z';
const salesCloseAt = '2026-12-20T20:30:00.000Z';
const during = new Date('2026-12-20T19:00:00.000Z');
const hhmm = (v: string) => v.slice(11, 16);

describe('a session that keeps selling while it runs', () => {
  it('is on now between its start and its close', () => {
    expect(isRunningOnSale({ startsAt, salesCloseAt }, during)).toBe(true);
    expect(onNowText({ startsAt, salesCloseAt }, hhmm, during)).toBe(
      'Started at 18:00 - tickets on sale until 20:30',
    );
  });

  it('is not on now before the start, after the close, or without a close time', () => {
    expect(isRunningOnSale({ startsAt, salesCloseAt }, new Date('2026-12-20T17:00:00Z'))).toBe(
      false,
    );
    expect(isRunningOnSale({ startsAt, salesCloseAt }, new Date(salesCloseAt))).toBe(false);
    expect(onNowText({ startsAt }, hhmm, during)).toBeNull();
  });

  it('tells the buyer in plain ASCII that refunds are closed', () => {
    expect(STARTED_NO_REFUND).toMatch(/^[\x20-\x7e]+$/);
  });
});
