import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import {
  followAccessibilityLabel,
  followLabel,
  followedSince,
  nextFollowState,
} from '../following';
import { FollowButton } from '../follow-button';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockGet = jest.fn();
const mockPut = jest.fn();
const mockDel = jest.fn();
jest.mock('@/services/api-client', () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    put: (...a: unknown[]) => mockPut(...a),
    delete: (...a: unknown[]) => mockDel(...a),
  },
}));
let mockSignedIn = true;
jest.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ isAuthenticated: mockSignedIn }) }));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));

describe('follow wording and state', () => {
  it('labels the button as the website does', () => {
    expect(followLabel(false)).toBe('Follow');
    expect(followLabel(true)).toBe('Following');
    expect(followAccessibilityLabel(false, 'Asha')).toBe('Follow Asha');
    expect(followAccessibilityLabel(true, 'Asha')).toBe(
      'Following Asha. Manage notifications or unfollow.',
    );
  });
  it('flips the state', () => {
    expect(nextFollowState(false)).toBe(true);
    expect(nextFollowState(true)).toBe(false);
  });
  it('pluralises the live events line', () => {
    expect(followedSince('2026-01-03T00:00:00Z', 1)).toMatch(/1 live event$/);
    expect(followedSince('2026-01-03T00:00:00Z', 2)).toMatch(/2 live events$/);
  });
});

async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return await render(<FollowButton organizationId="org1" organizationName="Asha" />, { wrapper });
}

/** Press once the status has loaded (the button is disabled until then). */
async function pressWhenReady(label: string) {
  await waitFor(() => expect(mockGet).toHaveBeenCalled());
  const button = await screen.findByLabelText(label);
  await waitFor(() =>
    expect(screen.getByLabelText(label).props.accessibilityState?.disabled).toBeFalsy(),
  );
  await fireEvent.press(button);
}

describe('FollowButton', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  });

  it('follows with PUT and shows Following at once', async () => {
    mockGet.mockResolvedValue({ data: { organizationId: 'org1', following: false } });
    mockPut.mockResolvedValue({ data: { organizationId: 'org1', following: true } });
    await setup();
    await pressWhenReady('Follow Asha');
    expect(await screen.findByText('Following')).toBeTruthy();
    expect(mockPut).toHaveBeenCalledWith('/me/following/org1', { source: 'EVENT_PAGE' });
  });

  it('goes back to Follow and says so when the API refuses', async () => {
    mockGet.mockResolvedValue({ data: { organizationId: 'org1', following: false } });
    mockPut.mockRejectedValue(new Error('no'));
    await setup();
    await pressWhenReady('Follow Asha');
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    expect(await screen.findByText('Follow')).toBeTruthy();
  });

  it('asks before unfollowing, and never unfollows on the first press', async () => {
    mockGet.mockResolvedValue({ data: { organizationId: 'org1', following: true } });
    await setup();
    await pressWhenReady('Following Asha. Manage notifications or unfollow.');
    expect(mockDel).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalled();
  });

  it('offers to sign in when signed out, and calls nothing', async () => {
    mockSignedIn = false;
    await setup();
    await fireEvent.press(await screen.findByText('Follow'));
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith(
      'Sign in to follow',
      expect.any(String),
      expect.any(Array),
    );
  });
});
