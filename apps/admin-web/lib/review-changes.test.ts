import { describe, expect, it } from 'vitest';
import type { EventReviewChange, EventReviewState, EventReviewVersion } from '@eticketsgo/web-kit';
import {
  groupChanges,
  imageComparison,
  isStaleRevision,
  recordedFieldWords,
  showChangesPanel,
  statusMove,
  ticketComparison,
} from './review-changes';

const change = (over: Partial<EventReviewChange>): EventReviewChange => ({
  field: 'title',
  group: 'details',
  kind: 'modified',
  valueType: 'text',
  before: 'A',
  after: 'B',
  reviewed: true,
  important: true,
  label: 'Title',
  display: { label: 'Title', kind: 'modified', before: 'A', after: 'B' },
  ...over,
});

const version = (
  tickets: { id: string; name: string; priceMinor: number; quantityTotal: number }[],
  images: string[] = [],
): EventReviewVersion => ({
  title: 'Joy of Loops',
  description: null,
  venue: { name: 'Cafe', city: 'Hyderabad', timezone: 'Asia/Kolkata' },
  images: images.map((id, position) => ({ id, position })),
  sessions: [
    {
      id: 's1',
      startsAt: '2026-12-12T07:30:00.000Z',
      endsAt: '2026-12-12T10:30:00.000Z',
      status: 'SCHEDULED',
      room: null,
      ticketTypes: tickets.map((t) => ({ ...t, currency: 'INR', status: 'ACTIVE' })),
    },
  ],
});

describe('the changes panel', () => {
  it('groups changes in a fixed reading order and drops empty groups', () => {
    const groups = groupChanges([
      change({ field: 'image', group: 'media', reviewed: false }),
      change({ field: 'ticket.priceMinor', group: 'tickets' }),
      change({ field: 'title' }),
    ]);
    expect(groups.map((g) => g.title)).toEqual(['Event details', 'Tickets and prices', 'Images']);
  });

  it('shows only for an approved event back in review, never for a new one', () => {
    const base = { status: 'UNDER_REVIEW', kind: 'CHANGES' } as EventReviewState;
    expect(showChangesPanel(base)).toBe(true);
    expect(showChangesPanel({ ...base, kind: 'RESUME_WITH_CHANGES' })).toBe(true);
    expect(showChangesPanel({ ...base, kind: 'NEW' })).toBe(false);
    expect(showChangesPanel({ ...base, status: 'PUBLISHED', kind: null })).toBe(false);
    expect(showChangesPanel(undefined)).toBe(false);
  });

  it('says the status move in words', () => {
    expect(statusMove('PAUSED')).toBe('Paused -> Awaiting review');
    expect(statusMove(null)).toBeNull();
  });

  it('names recorded fields in words for an event whose approved values were not kept', () => {
    expect(recordedFieldWords(['description', 'venueId'])).toEqual(['Description', 'Venue']);
  });

  it('lines tickets up by id: changed price and stock flagged, added and removed shown', () => {
    const rows = ticketComparison(
      version([
        { id: 't1', name: 'General', priceMinor: 29500, quantityTotal: 30 },
        { id: 't2', name: 'Early bird', priceMinor: 19900, quantityTotal: 10 },
      ]),
      version([
        { id: 't1', name: 'General', priceMinor: 34900, quantityTotal: 40 },
        { id: 't3', name: 'VIP', priceMinor: 99900, quantityTotal: 5 },
      ]),
    );
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName['General']).toMatchObject({ priceChanged: true, quantityChanged: true });
    expect(byName['Early bird']).toMatchObject({ after: null });
    expect(byName['VIP']).toMatchObject({ before: null });
  });

  it('shows a removed image as no longer stored instead of a broken picture', () => {
    const { before, after } = imageComparison(version([], ['img-1']), version([], ['img-2']), [
      { id: 'img-2', path: '/public/events/e/images/img-2?v=1' },
    ]);
    expect(before).toEqual([{ id: 'img-1', path: null, status: 'removed' }]);
    expect(after).toEqual([
      { id: 'img-2', path: '/public/events/e/images/img-2?v=1', status: 'added' },
    ]);
  });

  it('recognises the refusal of a stale approval', () => {
    expect(isStaleRevision({ status: 409, details: { reason: 'STALE_REVISION' } })).toBe(true);
    expect(isStaleRevision({ status: 409, details: { reason: 'OTHER' } })).toBe(false);
    expect(isStaleRevision(new Error('x'))).toBe(false);
  });
});
