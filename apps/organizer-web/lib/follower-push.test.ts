import { describe, expect, it } from 'vitest';
import type { FollowerPushSummary } from '@eticketsgo/web-kit';
import { followerPushStatusWords, sendTimeWords } from './follower-push';

const base: FollowerPushSummary = {
  id: 'a1',
  eventId: 'e1',
  status: 'QUEUED',
  sendAt: '2027-01-09T03:30:00.000Z',
  confirmedAt: '2027-01-09T03:30:00.000Z',
  eligible: 12,
  queued: 10,
  sent: 8,
  failed: 1,
  pending: 1,
  opened: null,
  skipReason: null,
};

describe('follower push words', () => {
  it('says now when the send time has come', () => {
    const now = Date.parse('2027-01-09T05:00:00Z');
    expect(sendTimeWords('2027-01-09T05:00:00Z', 'Asia/Kolkata', now)).toBe('It goes out now.');
  });

  it('names 09:00 venue time during quiet hours', () => {
    const now = Date.parse('2027-01-08T17:00:00Z'); // 22:30 in Kolkata
    const words = sendTimeWords('2027-01-09T03:30:00Z', 'Asia/Kolkata', now);
    expect(words).toContain('09:00');
    expect(words).toContain('21:00-09:00');
  });

  it('reports delivery counts for a sent push, and a reason for a skipped one', () => {
    expect(followerPushStatusWords(base, 'Asia/Kolkata').detail).toBe(
      'Delivered to 8 of 10 followers, 1 still sending, 1 could not be reached.',
    );
    const skipped = followerPushStatusWords(
      { ...base, status: 'SKIPPED', skipReason: 'EVENT_NOT_SELLING' },
      null,
    );
    expect(skipped.label).toBe('Not sent');
    expect(skipped.detail).toContain('stopped selling');
  });
});
