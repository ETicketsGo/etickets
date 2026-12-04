import { describe, expect, it } from 'vitest';
import type { CampaignSendingHealth } from '@eticketsgo/web-kit';
import {
  STATUS_CARDS,
  STATUS_ORDER,
  STATUS_WORDS,
  audienceText,
  canLiftPause,
  canPauseStatus,
  countOf,
  healthWarnings,
  historyText,
  levelOf,
  pausedReasonText,
  pct,
  rateText,
  whenOf,
} from './campaigns';
import { historyLine } from './history';

const thresholds = {
  bounceReview: 0.05,
  bouncePause: 0.1,
  complaintReview: 0.001,
  complaintPause: 0.005,
};

function health(over: Partial<CampaignSendingHealth> = {}): CampaignSendingHealth {
  const empty = (days: number) => ({
    days,
    accepted: 0,
    hardBounced: 0,
    softBounced: 0,
    complained: 0,
    hardBounceRate: null,
    complaintRate: null,
  });
  return {
    real: [empty(7), empty(30)],
    simulator: [empty(7), empty(30)],
    logOnly: [
      { days: 7, accepted: 0 },
      { days: 30, accepted: 0 },
    ],
    thresholds,
    smallSample: 200,
    campaignsInFlight: 0,
    generatedAt: '2026-11-18T00:00:00Z',
    ...over,
  };
}

describe('rates', () => {
  it('names the denominator: "3 of 69 (4.35%)"', () => {
    expect(rateText(3, 69)).toBe('3 of 69 (4.35%)');
    expect(rateText(1, 1000)).toBe('1 of 1,000 (0.1%)');
    expect(rateText(0, 50)).toBe('0 of 50 (0%)');
    expect(rateText(0, 0)).toBe('none sent');
  });

  it('labels the SES levels accurately', () => {
    expect(pct(thresholds.bounceReview)).toBe('5%');
    expect(pct(thresholds.complaintReview)).toBe('0.1%');
    expect(pct(thresholds.complaintPause)).toBe('0.5%');
    expect(pct(null)).toBe('-');
  });

  it('places a rate against the review and pause levels', () => {
    expect(levelOf(null, 0.05, 0.1)).toBe('none');
    expect(levelOf(0.049, 0.05, 0.1)).toBe('ok');
    expect(levelOf(0.05, 0.05, 0.1)).toBe('review');
    expect(levelOf(0.1, 0.05, 0.1)).toBe('pause');
  });
});

describe('sending health warnings', () => {
  it('never warn on simulator mail, however high (the QA certification run)', () => {
    const h = health({
      simulator: [
        {
          days: 7,
          accepted: 0,
          hardBounced: 0,
          softBounced: 0,
          complained: 0,
          hardBounceRate: null,
          complaintRate: null,
        },
        {
          days: 30,
          accepted: 69,
          hardBounced: 3,
          softBounced: 0,
          complained: 3,
          hardBounceRate: 3 / 69,
          complaintRate: 3 / 69,
        },
      ],
    });
    expect(healthWarnings(h)).toEqual([]);
  });

  it('warn on real mail at the SES levels, with the denominator and a small-sample note', () => {
    const h = health({
      real: [
        {
          days: 7,
          accepted: 0,
          hardBounced: 0,
          softBounced: 0,
          complained: 0,
          hardBounceRate: null,
          complaintRate: null,
        },
        {
          days: 30,
          accepted: 100,
          hardBounced: 6,
          softBounced: 2,
          complained: 1,
          hardBounceRate: 0.06,
          complaintRate: 0.01,
        },
      ],
    });
    const w = healthWarnings(h);
    expect(w).toHaveLength(2);
    expect(w[0]).toContain('hard bounces are 6 of 100 (6%) of real emails sent');
    expect(w[0]).toContain('reviews an account');
    expect(w[0]).toContain('only 100 emails');
    expect(w[1]).toContain('complaints are 1 of 100 (1%)');
    expect(w[1]).toContain('may pause sending');
  });

  it('is quiet on healthy real mail', () => {
    const h = health({
      real: [
        {
          days: 7,
          accepted: 5000,
          hardBounced: 10,
          softBounced: 0,
          complained: 2,
          hardBounceRate: 0.002,
          complaintRate: 0.0004,
        },
        {
          days: 30,
          accepted: 20000,
          hardBounced: 40,
          softBounced: 9,
          complained: 8,
          hardBounceRate: 0.002,
          complaintRate: 0.0004,
        },
      ],
    });
    expect(healthWarnings(h)).toEqual([]);
  });
});

describe('the brake keeps its rules', () => {
  it('pauses only what is scheduled, starting or sending', () => {
    const pausable = STATUS_ORDER.filter(canPauseStatus);
    expect(pausable.sort()).toEqual(['QUEUED', 'SCHEDULED', 'SENDING']);
  });
  it('lifts only a pause staff put on', () => {
    expect(canLiftPause('ADMIN')).toBe(true);
    expect(canLiftPause('ORGANIZER')).toBe(false);
    expect(canLiftPause('PROVIDER_REFUSED:AccessDeniedException')).toBe(false);
    expect(canLiftPause(null)).toBe(false);
  });
});

describe('words', () => {
  it('every status has words, and the overview cards cover every status once', () => {
    expect(Object.keys(STATUS_WORDS).sort()).toEqual([...STATUS_ORDER].sort());
    const covered = STATUS_CARDS.flatMap((c) => c.statuses);
    expect([...covered].sort()).toEqual([...STATUS_ORDER].sort());
    expect(countOf({ QUEUED: 2, SENDING: 3, DRAFT: 9 }, ['QUEUED', 'SENDING'])).toBe(5);
  });

  it('says why a campaign is paused', () => {
    expect(pausedReasonText('PROVIDER_REFUSED:AccessDeniedException')).toBe(
      'Paused: Amazon SES refused to send (AccessDeniedException).',
    );
    expect(pausedReasonText('ADMIN')).toContain('Only staff can lift it');
    expect(pausedReasonText(null)).toBeNull();
  });

  it('describes an audience without naming anybody', () => {
    expect(
      audienceText({
        sources: ['FOLLOWERS', 'EVENT_BUYERS'],
        eventCount: 2,
        cities: ['Pune'],
        savedSegment: false,
      }),
    ).toBe('Followers, People who booked an event (2 events), in Pune');
    expect(audienceText({ sources: [], eventCount: 0, cities: [], savedSegment: true })).toBe(
      'Not set, from a saved segment',
    );
  });

  it('dates a campaign by start, else schedule, else creation', () => {
    expect(whenOf({ startedAt: 'a', scheduledAt: 'b', createdAt: 'c' })).toEqual({
      label: 'Started',
      at: 'a',
    });
    expect(whenOf({ startedAt: null, scheduledAt: 'b', createdAt: 'c' })).toEqual({
      label: 'Scheduled for',
      at: 'b',
    });
    expect(whenOf({ startedAt: null, scheduledAt: null, createdAt: 'c' })).toEqual({
      label: 'Created',
      at: 'c',
    });
  });

  it('reads campaign history in sentences', () => {
    expect(
      historyText({ type: 'TEST_SENT', detail: { accepted: true, simulator: true } }).text,
    ).toBe('Test email sent to the SES mailbox simulator');
    expect(
      historyText({ type: 'STATUS_CHANGED', detail: { from: 'SENDING', to: 'COMPLETED' } }).text,
    ).toBe('Sending to Sent');
    const paused = historyText({
      type: 'PAUSED_BY_SYSTEM',
      detail: { reason: 'PROVIDER_REFUSED:AccessDeniedException' },
    });
    expect(paused).toMatchObject({ text: 'Paused automatically', problem: true });
    expect(
      historyText({
        type: 'STATUS_CHANGED',
        detail: { action: 'ADMIN_PAUSE', reason: 'Spam reports' },
      }),
    ).toMatchObject({ text: 'Paused by ETicketsGo staff', detail: 'Reason: Spam reports' });
  });

  it('the audit log names campaign actions in words', () => {
    const line = historyLine({
      action: 'CAMPAIGN_PAUSED_BY_ADMIN',
      createdAt: '2026-11-01T00:00:00Z',
      actor: { email: 'staff@example.test', fullName: 'Staff' },
      metadata: { reason: 'Spam reports' },
    });
    expect(line.text).toBe('Paused by ETicketsGo staff');
    expect(line.detail).toBe('Reason: Spam reports');
  });
});
