import { feedbackRequestsAllowed, guestFeedbackDecision } from '../engagement/consent-purpose';
import { unsubscribeKey } from '../engagement/unsubscribe-token';
import { feedbackKey, signFeedbackToken, verifyFeedbackToken } from './feedback-token';
import {
  feedbackSkipReason,
  feedbackTiming,
  feedbackWindow,
  netPromoterScore,
  ratingSummary,
  retentionFlags,
  shouldAskPlatformFeedback,
} from './retention-rules';

const cfg = (values: Record<string, string | undefined>) => ({ get: (k: string) => values[k] });
const DAY = 86_400_000;

describe('retention switches', () => {
  it('are all off unless set to exactly "true"', () => {
    expect(retentionFlags(cfg({}))).toEqual({
      feedbackRequests: false,
      organizerFeedbackView: false,
      organizerPlatformFeedback: false,
      exitFeedback: false,
      adminDirectEmail: false,
    });
    expect(retentionFlags(undefined).feedbackRequests).toBe(false);
    expect(retentionFlags(cfg({ EXIT_FEEDBACK_ENABLED: 'true' })).exitFeedback).toBe(true);
    expect(retentionFlags(cfg({ ADMIN_DIRECT_EMAIL_ENABLED: 'yes' })).adminDirectEmail).toBe(false);
    expect(retentionFlags(cfg({ ADMIN_DIRECT_EMAIL_ENABLED: 'true' })).adminDirectEmail).toBe(true);
    expect(retentionFlags(cfg({ FEEDBACK_REQUESTS_ENABLED: '1' })).feedbackRequests).toBe(false);
    expect(retentionFlags(cfg({ FEEDBACK_REQUESTS_ENABLED: 'TRUE' })).feedbackRequests).toBe(false);
    expect(retentionFlags(cfg({ FEEDBACK_REQUESTS_ENABLED: 'true' })).feedbackRequests).toBe(true);
  });
});

describe('when a "How was it?" request is due', () => {
  it('defaults to 3 hours after the last show, and never for one over 72 hours ago', () => {
    const now = new Date('2026-12-14T12:00:00Z');
    const { from, to } = feedbackWindow(now, feedbackTiming(cfg({})));
    expect(to.toISOString()).toBe('2026-12-14T09:00:00.000Z');
    expect(from.toISOString()).toBe('2026-12-11T12:00:00.000Z');
  });

  it('keeps the window open even when the limits are set the wrong way round', () => {
    const timing = feedbackTiming(
      cfg({ FEEDBACK_REQUEST_DELAY_HOURS: '24', FEEDBACK_REQUEST_MAX_AGE_HOURS: '6' }),
    );
    expect(timing.maxAgeHours).toBeGreaterThan(timing.delayHours);
  });

  it('ignores nonsense and falls back to the defaults', () => {
    expect(
      feedbackTiming(
        cfg({ FEEDBACK_REQUEST_DELAY_HOURS: 'soon', FEEDBACK_REQUEST_MAX_AGE_HOURS: '-1' }),
      ),
    ).toEqual({ delayHours: 3, maxAgeHours: 72 });
  });
});

describe('who is not asked', () => {
  const ok = {
    hasEmail: true,
    feedbackRequestsAllowed: true,
    unsubscribedFromAll: false,
    alreadyReviewed: false,
  };

  it('asks somebody with nothing against it', () => {
    expect(feedbackSkipReason(ok)).toBeNull();
  });

  it('skips a person who said no to feedback emails', () => {
    expect(feedbackSkipReason({ ...ok, feedbackRequestsAllowed: false })).toBe('OPTED_OUT');
  });

  it('skips a person who unsubscribed from all ETicketsGo email', () => {
    expect(feedbackSkipReason({ ...ok, unsubscribedFromAll: true })).toBe('UNSUBSCRIBED');
  });

  it('skips a person who already rated it', () => {
    expect(feedbackSkipReason({ ...ok, alreadyReviewed: true })).toBe('ALREADY_REVIEWED');
  });

  it('skips an account with no address to send to', () => {
    expect(feedbackSkipReason({ ...ok, hasEmail: false })).toBe('NO_EMAIL');
  });

  it('skips an address with a bounce or a spam complaint on it', () => {
    expect(feedbackSkipReason({ ...ok, suppressed: true })).toBe('SUPPRESSED');
  });

  it('says NOT_OPTED_IN for a guest who never ticked the box, OPTED_OUT for one who withdrew', () => {
    expect(
      feedbackSkipReason({ ...ok, feedbackRequestsAllowed: false, guestNeverOptedIn: true }),
    ).toBe('NOT_OPTED_IN');
    expect(
      feedbackSkipReason({ ...ok, feedbackRequestsAllowed: false, guestNeverOptedIn: false }),
    ).toBe('OPTED_OUT');
  });
});

describe('the FEEDBACK_REQUESTS preference', () => {
  const row = (granted: boolean, at: string) => ({
    purpose: 'FEEDBACK_REQUESTS',
    organizationId: null,
    channel: 'email',
    granted,
    source: 'test',
    policyVersion: null,
    createdAt: new Date(at),
  });

  it('is yes when the person never decided (a question about their own ticket)', () => {
    expect(feedbackRequestsAllowed([])).toBe(true);
  });

  it('is no after a withdrawal, and yes again only after a later grant', () => {
    expect(feedbackRequestsAllowed([row(false, '2026-12-01')])).toBe(false);
    expect(feedbackRequestsAllowed([row(false, '2026-12-01'), row(true, '2026-12-05')])).toBe(true);
  });

  it('is not changed by an organizer-scoped or marketing row', () => {
    expect(
      feedbackRequestsAllowed([
        { ...row(false, '2026-12-01'), purpose: 'ORGANIZER_UPDATES', organizationId: 'org_1' },
      ]),
    ).toBe(true);
  });
});

describe('the FEEDBACK_REQUESTS choice for a guest (no account)', () => {
  const row = (
    granted: boolean,
    at: string,
    source = 'guest-checkout',
    bookingId: string | null = 'bk_A',
  ) => ({
    purpose: 'FEEDBACK_REQUESTS',
    organizationId: null,
    channel: 'email',
    granted,
    source,
    policyVersion: null,
    createdAt: new Date(at),
    bookingId,
  });
  const EVENT_A = new Set(['bk_A']);
  const EVENT_B = new Set(['bk_B']);

  it('is NO when the guest never ticked the box: silence is never consent', () => {
    expect(guestFeedbackDecision([], EVENT_A)).toEqual({ allowed: false, reason: 'NOT_OPTED_IN' });
  });

  it('is yes for the event the box was ticked on, and only that event', () => {
    const ticked = [row(true, '2026-12-01')];
    expect(guestFeedbackDecision(ticked, EVENT_A)).toEqual({ allowed: true });
    // A tick on event A never asks about a later booking of event B, of any organizer.
    expect(guestFeedbackDecision(ticked, EVENT_B)).toEqual({
      allowed: false,
      reason: 'NOT_OPTED_IN',
    });
  });

  it('keeps a stop in force over a LATER guest tick, by anyone paying with the address', () => {
    const rows = [
      row(true, '2026-12-01'),
      row(false, '2026-12-02', 'unsubscribe-link', null),
      row(true, '2026-12-05', 'guest-checkout', 'bk_B'),
    ];
    expect(guestFeedbackDecision(rows, EVENT_B)).toEqual({ allowed: false, reason: 'OPTED_OUT' });
    expect(guestFeedbackDecision(rows, EVENT_A)).toEqual({ allowed: false, reason: 'OPTED_OUT' });
  });

  it('lets only the person, from their own account settings, lift a stop', () => {
    const rows = [
      row(false, '2026-12-02', 'unsubscribe-one-click', null),
      row(true, '2026-12-03', 'account-settings:feedback-requests', null),
      row(true, '2026-12-05', 'guest-checkout', 'bk_B'),
    ];
    expect(guestFeedbackDecision(rows, EVENT_B)).toEqual({ allowed: true });
  });

  it('is not granted by an organizer-scoped row', () => {
    expect(
      guestFeedbackDecision(
        [{ ...row(true, '2026-12-01'), purpose: 'ORGANIZER_UPDATES', organizationId: 'org_1' }],
        EVENT_A,
      ),
    ).toEqual({ allowed: false, reason: 'NOT_OPTED_IN' });
  });

  it('never lets a guest tick re-enable an ACCOUNT that said stop (same address)', () => {
    const accountStop = {
      ...row(false, '2026-12-02', 'withdrawn-by-user:feedback-requests'),
      bookingId: null,
    };
    const laterGuestTick = row(true, '2026-12-05');
    expect(feedbackRequestsAllowed([accountStop, laterGuestTick])).toBe(false);
    // And a guest tick alone says nothing for the account (its default stands).
    expect(feedbackRequestsAllowed([laterGuestTick])).toBe(true);
  });
});

describe('the organizer platform question, at most once in 90 days', () => {
  const now = new Date('2026-12-14T12:00:00Z');

  it('waits until one of their events has finished', () => {
    expect(shouldAskPlatformFeedback({ now, hasCompletedEvent: false, lastAskedAt: null })).toBe(
      false,
    );
    expect(shouldAskPlatformFeedback({ now, hasCompletedEvent: true, lastAskedAt: null })).toBe(
      true,
    );
  });

  it('does not ask again within 90 days, answered or dismissed', () => {
    const asked = (daysAgo: number) =>
      shouldAskPlatformFeedback({
        now,
        hasCompletedEvent: true,
        lastAskedAt: new Date(now.getTime() - daysAgo * DAY),
      });
    expect(asked(1)).toBe(false);
    expect(asked(89)).toBe(false);
    expect(asked(90)).toBe(true);
    expect(asked(200)).toBe(true);
  });
});

describe('figures', () => {
  it('works out NPS from promoters (9-10) minus detractors (0-6)', () => {
    expect(netPromoterScore([])).toBeNull();
    expect(netPromoterScore([10, 9, 8, 7, 0])).toBe(20);
    expect(netPromoterScore([0, 3, 6])).toBe(-100);
  });

  it('summarises 1-5 ratings with a distribution, ignoring anything off the scale', () => {
    expect(ratingSummary([5, 4, 4, 1, 9])).toEqual({
      average: 3.5,
      count: 4,
      distribution: { 1: 1, 2: 0, 3: 0, 4: 2, 5: 1 },
    });
    expect(ratingSummary([]).average).toBeNull();
  });
});

describe('the signed rating link', () => {
  const key = feedbackKey(cfg({ JWT_ACCESS_SECRET: 'jwt-secret-for-tests', APP_ENV: 'LOCAL' }));
  const now = new Date('2026-12-14T12:00:00Z');
  const claims = {
    requestId: 'req_1',
    userId: 'u_1',
    eventId: 'ev_1',
    issuedAt: now.getTime() / 1000,
  };

  it('round-trips who and which event', () => {
    expect(verifyFeedbackToken(signFeedbackToken(claims, key), key, now)).toEqual(claims);
  });

  it('refuses an edited token, another key, and garbage', () => {
    const token = signFeedbackToken(claims, key);
    const [body, sig] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ v: 1, r: 'req_1', u: 'someone_else', e: 'ev_1', t: claims.issuedAt }),
    ).toString('base64url');
    expect(verifyFeedbackToken(`${forged}.${sig}`, key, now)).toBeNull();
    expect(verifyFeedbackToken(`${body}.${sig}`, Buffer.from('other'), now)).toBeNull();
    for (const bad of ['', 'abc', 'a.b.c', `${'x'.repeat(2000)}.y`]) {
      expect(verifyFeedbackToken(bad, key, now)).toBeNull();
    }
  });

  it('round-trips a guest link, which names no person', () => {
    const guest = { ...claims, userId: null };
    const token = signFeedbackToken(guest, key);
    const body = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
    expect(body.u).toBeUndefined();
    expect(verifyFeedbackToken(token, key, now)).toEqual(guest);
  });

  it('expires after 30 days', () => {
    const token = signFeedbackToken(claims, key);
    expect(verifyFeedbackToken(token, key, new Date(now.getTime() + 29 * DAY))).not.toBeNull();
    expect(verifyFeedbackToken(token, key, new Date(now.getTime() + 31 * DAY))).toBeNull();
  });

  it('uses a key of its own, not the unsubscribe key', () => {
    const config = cfg({ JWT_ACCESS_SECRET: 'jwt-secret-for-tests', APP_ENV: 'LOCAL' });
    expect(feedbackKey(config).equals(unsubscribeKey(config))).toBe(false);
  });
});
