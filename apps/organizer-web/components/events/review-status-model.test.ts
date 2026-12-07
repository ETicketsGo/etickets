import { describe, expect, it } from 'vitest';
import type { EventReviewState } from '@eticketsgo/web-kit';
import { reviewStatusView } from './review-status-model';

const when = (iso: string) => `at ${iso.slice(0, 10)}`;
const change = {
  field: 'ticket.priceMinor',
  group: 'tickets',
  kind: 'modified',
  valueType: 'money',
  before: 29500,
  after: 34900,
  reviewed: true,
  important: true,
  label: 'Ticket price (General)',
  display: { label: 'Ticket price (General)', kind: 'modified', before: '₹295', after: '₹349' },
} as const;

function state(over: Partial<EventReviewState>): EventReviewState {
  return {
    eventId: 'ev-1',
    status: 'UNDER_REVIEW',
    revision: 'abc12345',
    kind: 'CHANGES',
    submission: {
      at: '2026-12-07T18:13:27Z',
      by: null,
      previousStatus: 'DRAFT',
      revision: 'abc12345',
      changedSinceSubmitted: false,
    },
    baseline: { state: 'recorded', approvedAt: '2026-12-07T16:10:22Z', revision: 'def67890' },
    changeCount: 1,
    reviewedChangeCount: 1,
    changes: [change as never],
    recordedFields: [],
    pendingOnResume: null,
    lastDecision: null,
    approvedVersion: null,
    currentVersion: {} as never,
    ...over,
  };
}

describe('review status for the organizer', () => {
  it('says what is in review, when it was sent, and lists the changes', () => {
    const v = reviewStatusView(state({}), when)!;
    expect(v.heading).toBe('In review');
    expect(v.lines[0]).toBe('Your changes to this approved event are with the platform team.');
    expect(v.lines).toContain('Sent at 2026-12-07.');
    expect(v.changesHeading).toBe('What the team is reviewing (1)');
    expect(v.changes[0]).toMatchObject({ before: '₹295', after: '₹349', kind: 'modified' });
  });

  it('lists no changes for a new event', () => {
    const v = reviewStatusView(state({ kind: 'NEW', changes: [] }), when)!;
    expect(v.changes).toEqual([]);
    expect(v.lines[0]).toBe('Your event is with the platform team for its first review.');
  });

  it('names changed fields only, for an event whose approved version was not kept', () => {
    const v = reviewStatusView(
      state({
        kind: 'RESUME_WITH_CHANGES',
        changes: [],
        baseline: { state: 'not_kept', approvedAt: null, revision: null },
        recordedFields: ['description'],
      }),
      when,
    )!;
    expect(v.namedOnly).toEqual(['Description']);
  });

  it('warns a paused event which changes will need review before it resumes', () => {
    const v = reviewStatusView(
      state({
        status: 'PAUSED',
        kind: null,
        pendingOnResume: { needsReview: true, changes: [change as never] },
      }),
      when,
    )!;
    expect(v.heading).toBe('These changes need review');
    expect(v.changesHeading).toBe('Changes since you paused (1)');
  });

  it('says nothing for a paused event with nothing to review', () => {
    expect(
      reviewStatusView(
        state({
          status: 'PAUSED',
          kind: null,
          pendingOnResume: { needsReview: false, changes: [] },
        }),
        when,
      ),
    ).toBeNull();
  });

  it('gives the outcome and the note after a rejection', () => {
    const v = reviewStatusView(
      state({
        status: 'DRAFT',
        kind: null,
        lastDecision: {
          decision: 'REJECTED',
          at: '2026-12-07T19:00:00Z',
          by: null,
          note: 'Add the venue name to the poster.',
        },
      }),
      when,
    )!;
    expect(v.heading).toBe('Not approved');
    expect(v.decision).toEqual({
      outcome: 'Not approved',
      note: 'Add the venue name to the poster.',
      at: '2026-12-07T19:00:00Z',
    });
  });
});
