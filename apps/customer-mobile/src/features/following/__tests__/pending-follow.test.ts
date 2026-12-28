jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ isAuthenticated: false }) }));

import {
  livePendingFollowId,
  PENDING_FOLLOW_TTL_MS,
  shouldFinishPendingFollow,
} from '../follow-button';

const base = {
  isAuthenticated: true,
  alreadyDone: false,
  pendingId: 'org-1',
  organizationId: 'org-1',
  busy: false,
};

describe('follow asked for before sign-in', () => {
  it('is finished once the person is signed in, for that organizer', () => {
    expect(shouldFinishPendingFollow(base)).toBe(true);
  });
  it('waits while signed out or while the follow status is still loading', () => {
    expect(shouldFinishPendingFollow({ ...base, isAuthenticated: false })).toBe(false);
    expect(shouldFinishPendingFollow({ ...base, busy: true })).toBe(false);
  });
  it('never runs twice, and never for a different organizer or after "Not now"', () => {
    expect(shouldFinishPendingFollow({ ...base, alreadyDone: true })).toBe(false);
    expect(shouldFinishPendingFollow({ ...base, organizationId: 'org-2' })).toBe(false);
    expect(shouldFinishPendingFollow({ ...base, pendingId: null })).toBe(false);
  });
});

describe('a follow asked for before sign-in goes stale', () => {
  it('is still wanted just after sign-in', () => {
    expect(livePendingFollowId({ id: 'org-1', at: 1000 }, 1000 + 60_000)).toBe('org-1');
  });

  it('is dropped when the person backed out of sign-in and signs in much later', () => {
    expect(
      livePendingFollowId({ id: 'org-1', at: 1000 }, 1000 + PENDING_FOLLOW_TTL_MS + 1),
    ).toBeNull();
  });

  it('is nothing when none was asked for', () => {
    expect(livePendingFollowId(null, 1000)).toBeNull();
  });
});
