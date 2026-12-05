import { renderHook } from '@testing-library/react-native';
import { useDeepLinks } from '../use-deep-links';
import { setAwaitingCheckoutReturn } from '@/features/checkout/app-return';

/**
 * Signing in or out must not re-open the link that launched the app. The hook re-ran on
 * every sign-in change and re-read getInitialURL(), so signing out of Account opened the
 * film page the app had been launched with (seen on a moto g31).
 */

const mockPush = jest.fn();
const mockReplace = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
}));

const mockGetInitialURL = jest.fn();
let mockUrlListener: ((e: { url: string }) => void) | null = null;
jest.mock('expo-linking', () => ({
  getInitialURL: () => mockGetInitialURL(),
  addEventListener: (_: string, fn: (e: { url: string }) => void) => {
    mockUrlListener = fn;
    return { remove: () => undefined };
  },
}));

jest.mock('@/services/env', () => ({
  env: { webHost: 'qa.eticketsgo.com', apiUrl: '', sentryDsn: null, env: 'staging' },
}));

let mockAuth = { isAuthenticated: true, status: 'authenticated' };
jest.mock('@/hooks/use-auth', () => ({ useAuth: () => mockAuth }));

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  mockPush.mockReset();
  mockReplace.mockReset();
  mockGetInitialURL.mockReset().mockResolvedValue('etickets://movie/the-long-monsoon');
  mockAuth = { isAuthenticated: true, status: 'authenticated' };
});

describe('useDeepLinks', () => {
  it('opens the launch link once', async () => {
    await renderHook(() => useDeepLinks());
    await flush();
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('does not open the launch link again when the user signs out', async () => {
    const { rerender } = await renderHook(() => useDeepLinks());
    await flush();
    mockPush.mockClear();

    mockAuth = { isAuthenticated: false, status: 'unauthenticated' };
    await rerender({});
    await flush();

    expect(mockGetInitialURL).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
  });

  describe('hosted checkout return', () => {
    const id = 'cmxax6n950005f5cmxnezk32w';
    const back = `etickets://checkout/return?booking=${id}`;
    const booking = { pathname: '/booking/[id]', params: { id } };
    afterEach(() => setAwaitingCheckoutReturn(null, 0));

    it('cold start: opens the booking once', async () => {
      mockGetInitialURL.mockResolvedValue(back);
      await renderHook(() => useDeepLinks());
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith(booking);
    });

    it('cold start signed out: asks to sign in, then opens the booking', async () => {
      mockAuth = { isAuthenticated: false, status: 'unauthenticated' };
      mockGetInitialURL.mockResolvedValue(back);
      const { rerender } = await renderHook(() => useDeepLinks());
      await flush();
      expect(mockPush).toHaveBeenCalledWith('/(auth)/login');
      mockAuth = { isAuthenticated: true, status: 'authenticated' };
      await rerender({});
      await flush();
      expect(mockReplace).toHaveBeenCalledWith(booking);
    });

    it('warm, checkout waiting for it: does nothing (checkout handles it)', async () => {
      mockGetInitialURL.mockResolvedValue(null);
      await renderHook(() => useDeepLinks());
      await flush();
      setAwaitingCheckoutReturn(id);
      mockUrlListener?.({ url: back });
      await flush();
      expect(mockPush).not.toHaveBeenCalled();
    });

    it('warm, nothing waiting: opens the booking, and only once for a repeated link', async () => {
      mockGetInitialURL.mockResolvedValue(null);
      await renderHook(() => useDeepLinks());
      await flush();
      mockUrlListener?.({ url: back });
      mockUrlListener?.({ url: back });
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith(booking);
    });
  });
});
