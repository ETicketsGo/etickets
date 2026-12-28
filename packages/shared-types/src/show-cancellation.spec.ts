import { describe, expect, it } from 'vitest';
import {
  showCancellation,
  showCancelledAt,
  showCancellationScope,
  showRefundState,
  showRefusesEntry,
} from './show-cancellation';

const live = {
  status: 'SCHEDULED',
  startsAt: '2026-12-20T18:00:00Z',
  endsAt: '2026-12-20T21:00:00Z',
};
const paid = { status: 'CONFIRMED', totalMinor: 50000 };

describe('showCancellationScope', () => {
  it('a show going ahead is not cancelled', () => {
    expect(showCancellationScope({ session: live, event: { status: 'PUBLISHED' } })).toBeNull();
  });
  it('a cancelled session is a cancelled show', () => {
    expect(
      showCancellationScope({
        session: { ...live, status: 'CANCELLED' },
        event: { status: 'PUBLISHED' },
      }),
    ).toBe('SHOW');
  });
  it('a cancelled event cancels a date still to come', () => {
    expect(
      showCancellationScope({
        session: live,
        event: { status: 'CANCELLED', cancelledAt: '2026-12-16T10:00:00Z' },
      }),
    ).toBe('EVENT');
  });
  it('a date that had already ended when the event was cancelled did happen', () => {
    expect(
      showCancellationScope({
        session: live,
        event: { status: 'CANCELLED', cancelledAt: '2026-12-21T10:00:00Z' },
      }),
    ).toBeNull();
    expect(
      showCancellationScope({
        session: { ...live, status: 'COMPLETED' },
        event: { status: 'CANCELLED' },
      }),
    ).toBeNull();
  });
  it('a cancelled event that was later ARCHIVED stays cancelled', () => {
    expect(
      showCancellationScope({
        session: live,
        event: { status: 'ARCHIVED', cancelledAt: '2026-12-16T10:00:00Z' },
      }),
    ).toBe('EVENT');
    expect(
      showRefusesEntry({ eventStatus: 'ARCHIVED', eventCancelledAt: '2026-12-16T10:00:00Z' }),
    ).toBe(true);
    // Archived without ever being cancelled is not a cancellation.
    expect(showCancellationScope({ session: live, event: { status: 'ARCHIVED' } })).toBeNull();
  });
  it('a legacy cancelled event with no cancelledAt: past dates happened, later ones did not', () => {
    const now = new Date('2026-12-21T00:00:00Z').getTime();
    const legacy = { status: 'CANCELLED', cancelledAt: null };
    // live ended 2026-12-20T21:00Z, before now: it happened.
    expect(showCancellationScope({ session: live, event: legacy }, now)).toBeNull();
    const later = { ...live, startsAt: '2026-12-22T18:00:00Z', endsAt: '2026-12-22T21:00:00Z' };
    expect(showCancellationScope({ session: later, event: legacy }, now)).toBe('EVENT');
    // The gate refuses both regardless: the event is off.
    expect(showRefusesEntry({ sessionStatus: 'SCHEDULED', eventStatus: 'CANCELLED' })).toBe(true);
  });
  it('showCancelledAt: the earliest recorded cancellation of the show, else null', () => {
    expect(
      showCancelledAt({
        sessionStatus: 'CANCELLED',
        sessionCancelledAt: '2026-12-16T10:00:00Z',
        eventStatus: 'CANCELLED',
        eventCancelledAt: '2026-12-17T10:00:00Z',
      })?.toISOString(),
    ).toBe('2026-12-16T10:00:00.000Z');
    expect(showCancelledAt({ sessionStatus: 'SCHEDULED', eventStatus: 'PUBLISHED' })).toBeNull();
    expect(showCancelledAt({ sessionStatus: 'CANCELLED', sessionCancelledAt: null })).toBeNull();
  });
  it('missing facts (an older API) read as going ahead', () => {
    expect(showCancellationScope({ session: null, event: null })).toBeNull();
  });
});

describe('showRefusesEntry', () => {
  it('refuses a cancelled session or any session of a cancelled event', () => {
    expect(showRefusesEntry({ sessionStatus: 'CANCELLED', eventStatus: 'PUBLISHED' })).toBe(true);
    expect(showRefusesEntry({ sessionStatus: 'SCHEDULED', eventStatus: 'CANCELLED' })).toBe(true);
    expect(showRefusesEntry({ sessionStatus: 'SCHEDULED', eventStatus: 'PUBLISHED' })).toBe(false);
  });
});

describe('showRefundState', () => {
  it('no refund opened yet', () => {
    expect(showRefundState({ booking: paid, refunds: [] })).toBe('NOT_STARTED');
  });
  it('a refund waiting for the organizer', () => {
    expect(showRefundState({ booking: paid, refunds: [{ status: 'REQUESTED' }] })).toBe(
      'REQUESTED',
    );
  });
  it('approved, processing or retried after a failure is in progress', () => {
    for (const status of ['APPROVED', 'PROCESSING', 'FAILED']) {
      expect(showRefundState({ booking: paid, refunds: [{ status }] })).toBe('IN_PROGRESS');
    }
  });
  it('refunded booking, or a completed refund', () => {
    expect(showRefundState({ booking: { ...paid, status: 'REFUNDED' }, refunds: [] })).toBe(
      'REFUNDED',
    );
    expect(showRefundState({ booking: paid, refunds: [{ status: 'COMPLETED' }] })).toBe('REFUNDED');
  });
  it('an earlier partial refund does not read as the cancellation refund', () => {
    expect(
      showRefundState({
        booking: { ...paid, status: 'PARTIALLY_REFUNDED' },
        refunds: [{ status: 'COMPLETED' }],
      }),
    ).toBe('NOT_STARTED');
  });
  it('a hold never paid for has nothing to refund', () => {
    for (const status of ['PENDING_PAYMENT', 'EXPIRED', 'CANCELLED']) {
      expect(showRefundState({ booking: { ...paid, status }, refunds: [] })).toBe('NOT_DUE');
    }
  });
  it('a free booking has nothing to refund', () => {
    expect(showRefundState({ booking: { ...paid, totalMinor: 0 }, refunds: [] })).toBe('NOT_DUE');
  });
  it('cash is refunded when the organizer records it handed back', () => {
    const cash = { ...paid, status: 'CANCELLED', paymentMethod: 'CASH' };
    expect(showRefundState({ booking: cash, refunds: [] })).toBe('NOT_STARTED');
    expect(
      showRefundState({
        booking: { ...cash, cashReturnedAt: '2026-12-16T10:00:00Z' },
        refunds: [],
      }),
    ).toBe('REFUNDED');
  });
});

describe('showCancellation', () => {
  it('null when the show goes ahead, scope + refund when it does not', () => {
    expect(
      showCancellation({
        session: live,
        event: { status: 'PUBLISHED' },
        booking: paid,
        refunds: [],
      }),
    ).toBeNull();
    expect(
      showCancellation({
        session: { ...live, status: 'CANCELLED' },
        event: { status: 'PUBLISHED' },
        booking: paid,
        refunds: [{ status: 'REQUESTED' }],
      }),
    ).toEqual({ scope: 'SHOW', refund: 'REQUESTED' });
  });
});
