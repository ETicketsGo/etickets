import { useEffect, useRef } from 'react';
import * as Linking from 'expo-linking';
import { usePathname, useRouter, useSegments } from 'expo-router';
import { env } from '@/services/env';
import { resolveDeepLink, targetPath, targetToHref } from '@/services/deep-links';
import { useAuth } from '@/hooks/use-auth';
import { isAwaitedCheckoutReturn } from '@/features/checkout/app-return';
import { chooseCountryFromLink } from '@/features/location/api';

/**
 * Handles URLs that open the app.
 *
 * THE ONLY THING THAT OPENS A LINK. Expo Router would match an incoming path against the
 * file routes on its own; app/+native-intent.tsx turns that off, because both acting on one
 * link stacked its page twice. This hook decides instead: it rejects a hostile or off-host
 * URL before the app acts on it, validates every id and slug, and continues a link that
 * needs a session once the user has one.
 *
 * The auth-aware part is the reason this exists at all. A ticket link tapped in an
 * email by someone who is signed out would otherwise land on a sign-in prompt and lose
 * the destination; here the target is held and replayed once the session resolves.
 */
/** One link delivered twice arrives within this; a person tapping it again takes longer. */
export const REPEAT_WINDOW_MS = 2_000;

/**
 * The live link handler, so a tapped push notification goes through exactly the same checks
 * (scheme and host rules, id shapes, sign-in first) as a link opened from an email. Null when
 * the hook is not mounted.
 */
let activeHandler: ((url: string) => void) | null = null;

/** Open an in-app link as if it had arrived from outside. Returns false when not ready. */
export function openAppLink(url: string): boolean {
  if (!activeHandler) return false;
  activeHandler(url);
  return true;
}

export function useDeepLinks() {
  const router = useRouter();
  const { isAuthenticated, status } = useAuth();
  /** Whether the sign-in screens are showing. A held link waits until they have closed. */
  const inAuth = useSegments()[0] === '(auth)';
  const wasInAuth = useRef(inAuth);

  /** A link that arrived while signed out and needs a session. Replayed after sign-in. */
  const pending = useRef<{ href: ReturnType<typeof targetToHref>; path: string | null } | null>(
    null,
  );
  /**
   * The last URL handled and when. Android can deliver one link twice (the launch URL and a
   * 'url' event, or a page that fires its hand-over twice), so the same URL within
   * REPEAT_WINDOW_MS is one link. It used to be "the same URL as last time, ever", which
   * ignored a person tapping the same link again later, after leaving its page.
   */
  const handled = useRef<{ url: string; at: number } | null>(null);
  /** The screen showing now. A link to it does nothing, instead of stacking it again. */
  const pathname = usePathname();
  const showing = useRef(pathname);
  useEffect(() => {
    showing.current = pathname;
  }, [pathname]);
  /**
   * The launch URL is handled ONCE per app run.
   *
   * This effect used to depend on the sign-in state, so signing in or out re-ran it and
   * re-read getInitialURL(), which keeps returning the URL that launched the app. With a
   * different link handled in between, the guard above no longer matched, and the app
   * navigated to the launch link again: signing out of Account opened a film page. Seen on
   * a moto g31.
   */
  const initialDone = useRef(false);
  /** Read inside the listener, so the listener does not re-subscribe when it changes. */
  const authenticated = useRef(isAuthenticated);
  useEffect(() => {
    authenticated.current = isAuthenticated;
  }, [isAuthenticated]);

  useEffect(() => {
    const isShowing = (target: Parameters<typeof targetPath>[0]) => {
      const path = targetPath(target);
      return path !== null && path === showing.current;
    };

    const handle = (url: string | null) => {
      if (!url) return;
      // Checkout is waiting on the browser for this booking and handles the result itself.
      if (isAwaitedCheckoutReturn(url)) return;
      const now = Date.now();
      const last = handled.current;
      if (last && last.url === url && now - last.at < REPEAT_WINDOW_MS) return;
      handled.current = { url, at: now };

      const resolution = resolveDeepLink(url, env.webHost);

      if (resolution.status === 'rejected') {
        // Deliberately silent. A rejected link is either a probe or a mistake, and
        // telling the sender which of their URLs the app parses is free reconnaissance.
        // The user simply lands wherever they already were.
        return;
      }

      const href = targetToHref(resolution.target);

      if (resolution.status === 'ok' && resolution.requiresAuth && !authenticated.current) {
        pending.current = { href, path: targetPath(resolution.target) };
        router.push('/(auth)/login');
        return;
      }

      if (resolution.status === 'ok' && resolution.target.kind === 'search') {
        if (resolution.target.country) chooseCountryFromLink(resolution.target.country);
      }
      if (isShowing(resolution.target)) return;
      router.push(href as never);
    };

    activeHandler = handle;

    // Cold start: the URL that launched the app, once.
    if (!initialDone.current) {
      initialDone.current = true;
      void Linking.getInitialURL().then(handle);
    }

    // Warm: the app was already running.
    const sub = Linking.addEventListener('url', (event) => handle(event.url));
    return () => {
      sub.remove();
      if (activeHandler === handle) activeHandler = null;
    };
  }, [router]);

  /**
   * Replay a held link once a session exists AND sign-in has closed.
   *
   * It used to replace the screen as soon as the session existed. The sign-in screen then
   * closed itself with router.back(), which removed the screen just opened: a signed-out buyer
   * coming back from Stripe signed in and landed on Home. Seen on an Android 16 emulator.
   * Pushed, not replaced, so Back returns to where they were. Closing sign-in without signing
   * in drops the link, so it cannot fire later out of nowhere.
   */
  useEffect(() => {
    const closedAuth = wasInAuth.current && !inAuth;
    wasInAuth.current = inAuth;
    if (!pending.current || inAuth) return;
    if (status === 'authenticated') {
      const { href, path } = pending.current;
      pending.current = null;
      if (path !== null && path === showing.current) return;
      router.push(href as never);
    } else if (closedAuth) {
      pending.current = null;
    }
  }, [status, inAuth, router]);
}
