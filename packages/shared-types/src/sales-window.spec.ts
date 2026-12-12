import { describe, expect, it } from 'vitest';
import { hasSessionStarted, isSessionOnSale, salesCloseAt } from './sales-window';

const startsAt = new Date('2026-12-20T18:00:00Z');
const endsAt = new Date('2026-12-20T21:00:00Z');
const session = { startsAt, endsAt };

describe('salesCloseAt', () => {
  it('closes at the start when the setting is off', () => {
    expect(salesCloseAt(session, { sellDuringEvent: false })).toEqual(startsAt);
    expect(salesCloseAt(session, null)).toEqual(startsAt);
  });

  it('closes at the end when the setting is on with no stop minutes', () => {
    expect(salesCloseAt(session, { sellDuringEvent: true })).toEqual(endsAt);
    expect(salesCloseAt(session, { sellDuringEvent: true, sellDuringEventStopMinutes: 0 })).toEqual(
      endsAt,
    );
  });

  it('closes the stop minutes before the end', () => {
    expect(
      salesCloseAt(session, { sellDuringEvent: true, sellDuringEventStopMinutes: 30 }),
    ).toEqual(new Date('2026-12-20T20:30:00Z'));
  });

  it('never closes before the start when the stop minutes cover the whole session', () => {
    expect(
      salesCloseAt(session, { sellDuringEvent: true, sellDuringEventStopMinutes: 180 }),
    ).toEqual(startsAt);
    expect(
      salesCloseAt(session, { sellDuringEvent: true, sellDuringEventStopMinutes: 1440 }),
    ).toEqual(startsAt);
  });

  it('ignores the setting for cinema showtimes', () => {
    expect(salesCloseAt(session, { sellDuringEvent: true, experienceType: 'MOVIE' })).toEqual(
      startsAt,
    );
  });

  it('accepts ISO strings, as clients receive them', () => {
    expect(
      salesCloseAt(
        { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() },
        { sellDuringEvent: true },
      ),
    ).toEqual(endsAt);
  });
});

describe('isSessionOnSale / hasSessionStarted', () => {
  const during = new Date('2026-12-20T19:00:00Z');
  it('a running session is on sale only when the setting is on', () => {
    expect(hasSessionStarted(session, during)).toBe(true);
    expect(isSessionOnSale(session, { sellDuringEvent: true }, during)).toBe(true);
    expect(isSessionOnSale(session, { sellDuringEvent: false }, during)).toBe(false);
  });

  it('closes exactly at the close time', () => {
    expect(isSessionOnSale(session, { sellDuringEvent: true }, endsAt)).toBe(false);
    expect(isSessionOnSale(session, null, startsAt)).toBe(false);
  });
});
