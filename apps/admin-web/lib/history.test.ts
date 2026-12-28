import { describe, expect, it } from 'vitest';
import { failedRefundAdvice, historyLine, historyLines, type HistoryEntry } from './history';

const entry = (
  action: string,
  createdAt: string,
  metadata?: Record<string, unknown>,
): HistoryEntry => ({
  action,
  createdAt,
  actor: { email: 'a@example.test', fullName: 'Asha' },
  metadata,
});

describe('a record history', () => {
  it('reads oldest first, in sentences, with who did it', () => {
    const lines = historyLines([
      entry('REFUND_PROCESSING', '2026-10-15T09:05:00Z', { providerRef: 'rfnd_1' }),
      entry('REFUND_REQUESTED', '2026-10-15T09:04:00Z', { via: 'ACCOUNT', amountMinor: 1 }),
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      'Refund asked for',
      'Refund approved and sent to the payment provider',
    ]);
    expect(lines[0].detail).toBe('Asked from their account');
    expect(lines[1].detail).toBe('Provider reference rfnd_1');
    expect(lines[0].who).toBe('Asha');
  });

  it('carries a recorded reason, and calls an action with no person the system', () => {
    const line = historyLine({
      action: 'EVENT_STATUS_CHANGED',
      createdAt: '2026-10-15T09:00:00Z',
      actor: null,
      metadata: { reason: 'Venue licence query' },
    });
    expect(line.text).toBe('Status changed by the platform team');
    expect(line.detail).toBe('Reason: Venue licence query');
    expect(line.who).toBe('System');
  });

  it('reads a cinema legal type change as before -> after, with the reason', () => {
    const line = historyLine(
      entry('CINEMA_LEGAL_TYPE_CHANGED', '2026-10-16T09:00:00Z', {
        change: 'not set, Multiplex, not set -> Municipal corporation, Multiplex, Air-conditioned',
        reason: 'Licence copy received',
        before: { localBodyType: null },
      }),
    );
    expect(line.text).toBe('Legal type changed');
    expect(line.detail).toBe(
      'not set, Multiplex, not set -> Municipal corporation, Multiplex, Air-conditioned. Reason: Licence copy received',
    );
  });

  it('leaves out the record of an admin opening the page, which is not something that happened to it', () => {
    const lines = historyLines([
      entry('PLATFORM_ORGANIZER_ACCESS_ALLOWED', '2026-10-15T09:00:00Z', {
        reason: 'CAPABILITY_HELD',
      }),
      entry('BOOKING_CONFIRMED', '2026-10-15T08:00:00Z'),
    ]);
    expect(lines.map((l) => l.text)).toEqual(['Paid and confirmed. Tickets issued']);
  });

  it('marks what went wrong', () => {
    expect(historyLine(entry('REFUND_FAILED', '2026-10-15T09:00:00Z')).problem).toBe(true);
    expect(historyLine(entry('REFUND_COMPLETED', '2026-10-15T09:00:00Z')).problem).toBe(false);
  });
});

describe('what to do about a refund that did not go through', () => {
  it('says the customer has neither tickets nor money when the provider failed it later', () => {
    const advice = failedRefundAdvice([
      entry('REFUND_PROCESSING', '2026-10-15T09:00:00Z'),
      entry('REFUND_FAILED_AT_PROVIDER', '2026-10-15T10:00:00Z'),
    ]);
    expect(advice.cause).toMatch(/neither their tickets nor their money/);
    expect(advice.steps.join(' ')).toMatch(/Try the refund again/);
    expect(advice.steps.join(' ')).toMatch(/tickets stay cancelled/);
  });

  it('says nothing is owed twice when the tickets had already gone back', () => {
    expect(
      failedRefundAdvice([entry('REFUND_TICKETS_NOT_LIVE', '2026-10-15T09:00:00Z')]).cause,
    ).toMatch(/not owed this amount twice/);
  });

  it('says the customer still holds their tickets when the provider refused it outright', () => {
    expect(failedRefundAdvice([entry('REFUND_FAILED', '2026-10-15T09:00:00Z')]).cause).toMatch(
      /still holds their tickets/,
    );
  });

  it('does not invent a reason when none was recorded', () => {
    expect(failedRefundAdvice([]).cause).toMatch(/no reason was recorded/);
  });
});

describe('a retried refund in its history', () => {
  it('says what the provider answered, and marks a refusal or a lost answer as a problem', () => {
    const lines = historyLines([
      entry('REFUND_RETRY_STARTED', '2026-10-15T09:00:00Z', { confirmedNoProviderRefund: true }),
      entry('REFUND_RETRY_RESULT', '2026-10-15T09:00:05Z', {
        outcome: 'FAILED',
        message: 'The payment provider refused this refund again.',
      }),
      entry('REFUND_RETRY_RESULT', '2026-10-15T09:10:05Z', {
        outcome: 'COMPLETED',
        providerRef: 'rfnd_2',
      }),
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      'Sent to the payment provider again',
      'Tried again: the payment provider refused it',
      'Tried again: the refund was paid back',
    ]);
    expect(lines[0].detail).toBe('Checked the provider dashboard first: no refund there');
    expect(lines[1].detail).toBe('Provider said: The payment provider refused this refund again.');
    expect(lines.map((l) => l.problem)).toEqual([false, true, false]);
    expect(lines[2].detail).toBe('Provider reference rfnd_2');
  });

  it('never calls an unanswered retry paid', () => {
    const line = historyLine(
      entry('REFUND_RETRY_RESULT', '2026-10-15T09:00:00Z', { outcome: 'ERROR' }),
    );
    expect(line.text).toMatch(/did not answer/);
    expect(line.problem).toBe(true);
  });
});

describe('a refund held for a manual check', () => {
  it('puts the manual check first, before any older failure', () => {
    const advice = failedRefundAdvice(
      [entry('REFUND_FAILED', '2026-10-15T09:00:00Z')],
      'The payment provider could not be asked whether it made this refund: 503',
    );
    expect(advice.cause).toMatch(/could not be asked/);
    expect(advice.steps.join(' ')).toMatch(/do not send it again/);
  });

  it('reads the provider lookup and the hold in the history, and marks the hold', () => {
    const lines = historyLines([
      entry('REFUND_PROVIDER_LOOKUP', '2026-10-15T09:00:00Z', { result: 'UNAVAILABLE' }),
      entry('REFUND_NEEDS_MANUAL_REVIEW', '2026-10-15T09:00:01Z', { reason: 'Razorpay 503' }),
      entry('REFUND_RETRY_RESULT', '2026-10-15T09:10:00Z', { outcome: 'NEEDS_REVIEW' }),
    ]);
    expect(lines[0].detail).toBe('The provider could not be asked');
    expect(lines[1].text).toMatch(/manual check/);
    expect(lines[1].detail).toBe('Reason: Razorpay 503');
    expect(lines.map((l) => l.problem)).toEqual([false, true, true]);
  });
});

// QA ETG-IND-2026-000013/14/15: step 2 told the admin to retry a refund of an order nobody paid.
describe('a failed refund on an order nobody paid', () => {
  it('says to resolve the booking, never to try again', () => {
    const advice = failedRefundAdvice([], null, 'NOT_PAID');
    expect(advice.cause).toMatch(/nothing to refund/);
    expect(advice.steps.join(' ')).toMatch(/check how it was confirmed/);
    expect(advice.steps.join(' ')).toMatch(/cancel the booking as unpaid/);
    expect(advice.steps.join(' ')).not.toMatch(/use Try the refund again/);
  });

  it('wins over a manual-review hold', () => {
    expect(failedRefundAdvice([], 'Held', 'NOT_PAID').cause).toMatch(/nothing to refund/);
  });

  it('leaves the other cases as they were', () => {
    expect(failedRefundAdvice([], null, 'UNAVAILABLE').steps.join(' ')).toMatch(
      /Try the refund again/,
    );
  });
});

/*
  An event's timeline, as the PROD event "Open Mic - An Evening of Chaos & Conversations"
  recorded it (2026-12): four focus point moves 5-9 seconds apart, then an edit while paused,
  then a resume sent for review whose reason was printed as the code EDITED_WHILE_PAUSED.
*/
describe("an event's timeline", () => {
  const at = (t: string) => `2026-12-06T${t}Z`;

  it('says every lifecycle step in words, never as a code', () => {
    const lines = historyLines([
      entry('EVENT_CREATED', at('05:10:45.000')),
      entry('EVENT_SUBMITTED_FOR_REVIEW', at('05:23:58.000')),
      entry('EVENT_APPROVED', at('08:09:13.000')),
      entry('EVENT_PAUSED', at('10:30:00.000'), { from: 'PUBLISHED' }),
      entry('EVENT_EDITED_WHILE_PAUSED', at('10:48:59.000'), { fields: ['description'] }),
      entry('EVENT_RESUME_SENT_FOR_REVIEW', at('11:00:10.000'), { reason: 'EDITED_WHILE_PAUSED' }),
      entry('EVENT_RESUMED', at('16:10:00.000'), { from: 'PAUSED', status: 'PUBLISHED' }),
      entry('EVENT_COMPLETED', at('23:00:00.000'), { reason: 'LAST_SESSION_ENDED' }),
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      'Event created as a draft',
      'Sent for review',
      'Approved by the platform team',
      'Paused by the organizer. Sales stopped',
      'Details a reviewer checks were changed while paused',
      'Organizer resumed it. Sent back for review before it can sell again',
      'Resumed by the organizer. Back on sale',
      'Event over. Its last show has ended',
    ]);
    expect(lines[4].detail).toBe('Changed: description');
    // The sentence already says why the event is over; the reason is not repeated under it.
    expect(lines[7].detail).toBeNull();
    expect(lines[5].detail).toBe(
      'Reason: Details a reviewer checks were changed while the event was paused',
    );
    for (const l of lines) expect(`${l.text} ${l.detail ?? ''}`).not.toMatch(/[A-Z]+_[A-Z]+/);
  });

  it('reads an unknown platform code as words and a typed reason as typed', () => {
    expect(
      historyLine(entry('EVENT_REJECTED', at('09:00:00'), { reason: 'NO_VENUE_PROOF' })).detail,
    ).toBe('Reason: No venue proof');
    expect(
      historyLine(entry('EVENT_REJECTED', at('09:00:00'), { note: 'Poster is blurry' })).detail,
    ).toBe('Reason: Poster is blurry');
  });

  it('says what a platform status change went from and to', () => {
    const line = historyLine(
      entry('EVENT_STATUS_CHANGED', at('09:00:00'), {
        from: 'UNDER_REVIEW',
        status: 'PAUSED',
        reason: 'Venue licence query',
      }),
    );
    expect(line.detail).toBe('Under review -> Paused. Reason: Venue licence query');
  });

  it('reads a run of focus point moves on one image as one line, and keeps separate runs apart', () => {
    const focal = (t: string, imageId: string, x: number) =>
      entry('EVENT_IMAGE_FOCAL_POINT_SET', at(t), { imageId, focalX: x, focalY: 0.25 });
    const lines = historyLines([
      focal('05:10:53.000', 'img-1', 0.5),
      entry('EVENT_IMAGE_ADDED', at('05:28:17.000'), { imageId: 'img-2' }),
      focal('05:28:24.770', 'img-2', 0.5),
      focal('05:28:33.183', 'img-2', 0.487),
      focal('05:28:41.996', 'img-2', 0.5),
      focal('05:28:46.938', 'img-2', 0.482),
      focal('07:00:00.000', 'img-2', 0.3),
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      'Image focus point moved',
      'Image added',
      'Image focus point moved 4 times',
      'Image focus point moved',
    ]);
    // The grouped line is dated at the last move, the one that is kept.
    expect(lines[2].when).toBe(at('05:28:46.938'));
  });

  it('keeps entries written in the same instant in a fixed order', () => {
    const same = at('11:00:10.000');
    const a = { ...entry('EVENT_RESUMED', same), id: 'b' };
    const b = { ...entry('EVENT_AUTO_APPROVED', same), id: 'a' };
    expect(historyLines([a, b]).map((l) => l.text)).toEqual(
      historyLines([b, a]).map((l) => l.text),
    );
    // Without ids, the API's newest-first order is reversed.
    expect(
      historyLines([entry('EVENT_AUTO_APPROVED', same), entry('EVENT_RESUMED', same)]).map(
        (l) => l.text,
      ),
    ).toEqual([
      'Resumed by the organizer. Back on sale',
      'Published without review (the organizer is trusted to publish)',
    ]);
  });
});

describe('an event lifecycle history', () => {
  const by = (role: string | null) => ({ email: 'l@example.test', fullName: 'Lakshmi', role });

  it('says who acted in what role', () => {
    const line = historyLine({
      action: 'EVENT_PAUSED',
      createdAt: '2026-12-13T05:00:00Z',
      actor: by('ORGANIZER_OWNER'),
    });
    expect(line.who).toBe('Lakshmi (organizer owner)');
    expect(historyLine({ action: 'EVENT_APPROVED', createdAt: 'x', actor: by('ADMIN') }).who).toBe(
      'Lakshmi (platform team)',
    );
  });

  it('reads an archive as a delete that kept the record, with its statuses and reason', () => {
    const line = historyLine({
      action: 'EVENT_ARCHIVED',
      createdAt: '2026-12-13T05:15:13Z',
      actor: by('ORGANIZER_OWNER'),
      metadata: { from: 'PUBLISHED', status: 'ARCHIVED', via: 'DELETE', reason: 'Venue changed' },
    });
    expect(line.text).toBe(
      "Deleted, so archived instead: hidden from buyers and the organizer's list, kept here",
    );
    expect(line.detail).toBe(
      'Published -> Archived. Reason: Venue changed. The organizer asked to delete it',
    );
  });

  it('says from what status an event was cancelled', () => {
    const line = historyLine({
      action: 'EVENT_CANCELLED',
      createdAt: '2026-12-13T05:00:00Z',
      actor: by('ORGANIZER_OWNER'),
      metadata: { from: 'PUBLISHED', reason: 'Headliner unwell' },
    });
    expect(line.detail).toBe('Published -> Cancelled. Reason: Headliner unwell');
  });

  it('shows a moved date from and to at the venue, across the US clock change', () => {
    const line = historyLine(
      {
        action: 'SESSION_RETIMED',
        createdAt: '2026-10-01T12:00:00Z',
        actor: by('ORGANIZER_MANAGER'),
        metadata: {
          from: { startsAt: '2026-10-31T23:00:00.000Z' },
          to: { startsAt: '2026-11-07T23:00:00.000Z' },
        },
      },
      { timeZone: 'America/New_York' },
    );
    expect(line.text).toBe('A date was moved');
    expect(line.detail).toMatch(/^From 31 Oct 2026, 7:00 pm EDT to 7 Nov 2026, 6:00 pm EST$/i);
  });

  it('names the date a show cancellation was about, in India time', () => {
    const line = historyLine(
      {
        action: 'SHOW_CANCELLED',
        createdAt: '2026-12-13T05:00:00Z',
        actor: by('ORGANIZER_MANAGER'),
        session: { startsAt: '2027-02-05T13:30:00.000Z' },
        metadata: { from: 'SCHEDULED', to: 'CANCELLED', reason: 'Hall closed' },
      },
      { timeZone: 'Asia/Kolkata' },
    );
    expect(line.text).toBe('A date was cancelled');
    expect(line.detail).toMatch(/^The date on 5 Feb 2027, 7:00 pm IST\. Reason: Hall closed$/i);
  });
});
