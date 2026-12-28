import { renderHook } from '@testing-library/react-native';
import { REPEAT_WINDOW_MS, useDeepLinks } from '../use-deep-links';
import { setAwaitingCheckoutReturn } from '@/features/checkout/app-return';

/**
 * Signing in or out must not re-open the link that launched the app. The hook re-ran on
 * every sign-in change and re-read getInitialURL(), so signing out of Account opened the
 * film page the app had been launched with (seen on a moto g31).
 */

const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockSegments: string[] = ['(tabs)'];
let mockPathname = '/';
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useSegments: () => mockSegments,
  usePathname: () => mockPathname,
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

const mockChooseCountry = jest.fn();
jest.mock('@/features/location/api', () => ({
  chooseCountryFromLink: (c: string) => mockChooseCountry(c),
}));

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  mockPush.mockReset();
  mockReplace.mockReset();
  mockGetInitialURL.mockReset().mockResolvedValue('etickets://movie/the-long-monsoon');
  mockAuth = { isAuthenticated: true, status: 'authenticated' };
  mockSegments = ['(tabs)'];
  mockPathname = '/';
});

afterEach(() => jest.restoreAllMocks());

describe('useDeepLinks', () => {
  it('a web city link sets the location to its country, then opens Explore', async () => {
    // QA 2026-12-16: a phone set to the United States opened /events/in/hyderabad to "No events".
    mockChooseCountry.mockReset();
    mockGetInitialURL.mockResolvedValue('https://qa.eticketsgo.com/events/in/hyderabad');
    await renderHook(() => useDeepLinks());
    await flush();
    expect(mockChooseCountry).toHaveBeenCalledWith('IN');
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('a plain search link leaves the location alone', async () => {
    mockChooseCountry.mockReset();
    mockGetInitialURL.mockResolvedValue('https://qa.eticketsgo.com/search?q=comedy');
    await renderHook(() => useDeepLinks());
    await flush();
    expect(mockChooseCountry).not.toHaveBeenCalled();
  });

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

    it('cold start signed out: opens the booking only after sign-in has closed', async () => {
      mockAuth = { isAuthenticated: false, status: 'unauthenticated' };
      mockGetInitialURL.mockResolvedValue(back);
      const { rerender } = await renderHook(() => useDeepLinks());
      await flush();
      expect(mockPush).toHaveBeenCalledWith('/(auth)/login');
      mockPush.mockClear();

      // The sign-in screen is showing, and the session arrives while it is still open.
      mockSegments = ['(auth)', 'login'];
      await rerender({});
      mockAuth = { isAuthenticated: true, status: 'authenticated' };
      await rerender({});
      await flush();
      expect(mockPush).not.toHaveBeenCalled();

      // Sign-in closes itself (router.back()): now the booking opens, on top.
      mockSegments = ['(tabs)'];
      await rerender({});
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith(booking);
      expect(mockReplace).not.toHaveBeenCalled();
    });

    it('signed out and sign-in closed without signing in: the link is dropped', async () => {
      mockAuth = { isAuthenticated: false, status: 'unauthenticated' };
      mockGetInitialURL.mockResolvedValue(back);
      const { rerender } = await renderHook(() => useDeepLinks());
      await flush();
      mockPush.mockClear();
      mockSegments = ['(auth)', 'login'];
      await rerender({});
      mockSegments = ['(tabs)'];
      await rerender({});
      // Signing in later from somewhere else does not open the old link.
      mockAuth = { isAuthenticated: true, status: 'authenticated' };
      await rerender({});
      await flush();
      expect(mockPush).not.toHaveBeenCalled();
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

  describe('event and film links open once (the router no longer opens them too)', () => {
    const film = 'etickets://movie/the-long-monsoon';
    const filmHref = { pathname: '/movie/[slug]', params: { slug: 'the-long-monsoon' } };
    const start = async () => {
      mockGetInitialURL.mockResolvedValue(null);
      const view = await renderHook(() => useDeepLinks());
      await flush();
      return view;
    };

    it('one link delivered twice opens its page once', async () => {
      await start();
      mockUrlListener?.({ url: film });
      mockUrlListener?.({ url: film });
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith(filmHref);
    });

    it('the launch URL and a url event for it open the page once', async () => {
      mockGetInitialURL.mockResolvedValue(film);
      await renderHook(() => useDeepLinks());
      mockUrlListener?.({ url: film });
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(1);
    });

    it('a link to the page already showing does nothing', async () => {
      const { rerender } = await start();
      mockPathname = '/movie/the-long-monsoon';
      await rerender({});
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + REPEAT_WINDOW_MS + 1);
      mockUrlListener?.({ url: film });
      await flush();
      expect(mockPush).not.toHaveBeenCalled();
    });

    it('the same link tapped again after leaving its page opens it again', async () => {
      const { rerender } = await start();
      const t0 = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(t0);
      mockUrlListener?.({ url: film });
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(1);

      // The film page opened, then the person went back Home.
      mockPathname = '/movie/the-long-monsoon';
      await rerender({});
      mockPathname = '/';
      await rerender({});

      jest.spyOn(Date, 'now').mockReturnValue(t0 + REPEAT_WINDOW_MS + 1);
      mockUrlListener?.({ url: film });
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(2);
      expect(mockPush).toHaveBeenLastCalledWith(filmHref);
    });

    it('a different page is opened even inside the repeat window', async () => {
      await start();
      mockUrlListener?.({ url: film });
      mockUrlListener?.({ url: 'https://qa.eticketsgo.com/events/jazz-night' });
      await flush();
      expect(mockPush).toHaveBeenCalledTimes(2);
      expect(mockPush).toHaveBeenLastCalledWith({
        pathname: '/event/[slug]',
        params: { slug: 'jazz-night' },
      });
    });

    it('a link from another host opens nothing', async () => {
      await start();
      mockUrlListener?.({ url: 'https://evil.example/movie/the-long-monsoon' });
      await flush();
      expect(mockPush).not.toHaveBeenCalled();
    });
  });
});
