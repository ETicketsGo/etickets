jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ isAuthenticated: false }) }));

import { shouldFinishPendingFollow } from '../follow-button';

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
