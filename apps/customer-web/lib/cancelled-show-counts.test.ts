import { describe, expect, it } from 'vitest';
import type { GroupCounts } from '@eticketsgo/web-kit';
import { bookingShowCancelled, countsForDisplay, ticketActions } from './cancelled-show-counts';

/*
  The booking header on the tickets page said "1 Active" for a cancelled show, because the
  ticket stays ACTIVE until the refund runs. It is counted as cancelled, as the app shows it.
*/

const counts = (over: Partial<GroupCounts> = {}): GroupCounts => ({
  total: 2,
  active: 1,
  checkedIn: 1,
  refunded: 0,
  cancelled: 0,
  transferred: 0,
  other: 0,
  ...over,
});

describe('countsForDisplay', () => {
  it('counts an ACTIVE ticket on a cancelled show as cancelled, not active', () => {
    const tickets = [
      { status: 'ACTIVE', showCancellation: { scope: 'SHOW' as const } },
      { status: 'CHECKED_IN', showCancellation: { scope: 'SHOW' as const } },
    ];
    expect(countsForDisplay(counts(), tickets)).toEqual(counts({ active: 0, cancelled: 1 }));
    expect(bookingShowCancelled(tickets)).toBe(true);
  });

  it('leaves a show going ahead (or an older API without the field) exactly as it was', () => {
    const tickets = [{ status: 'ACTIVE' }, { status: 'CHECKED_IN', showCancellation: null }];
    const before = counts();
    expect(countsForDisplay(before, tickets)).toBe(before);
    expect(bookingShowCancelled(tickets)).toBe(false);
  });
});

/*
  The tickets page still offered Share (whose dialog makes guest and transfer links) and Assign
  (which then toasted a wrong 'owner only' reason) for a cancelled show's ticket.
*/
describe('ticketActions', () => {
  it('offers nothing that hands on or presents a cancelled show ticket', () => {
    const actions = ticketActions(
      { status: 'ACTIVE', ownedByViewer: true, showCancellation: { scope: 'SHOW' } },
      true,
    );
    expect(actions).toEqual({
      share: false,
      assign: false,
      assignNow: false,
      transfer: false,
      wallet: false,
      eventDay: false,
    });
  });

  it('offers them all while the show goes ahead', () => {
    const actions = ticketActions(
      { status: 'ACTIVE', ownedByViewer: true, showCancellation: null },
      true,
    );
    expect(actions).toEqual({
      share: true,
      assign: true,
      assignNow: true,
      transfer: true,
      wallet: true,
      eventDay: true,
    });
  });

  it('keeps Assign visible but explained for a ticket someone else holds', () => {
    const actions = ticketActions({ status: 'ACTIVE', ownedByViewer: false }, false);
    expect(actions.assign).toBe(true);
    expect(actions.assignNow).toBe(false);
  });
});
