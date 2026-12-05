import { useEffect, useRef } from 'react';
import * as Linking from 'expo-linking';
import { useRouter, useSegments } from 'expo-router';
import { env } from '@/services/env';
import { resolveDeepLink, targetToHref } from '@/services/deep-links';
import { useAuth } from '@/hooks/use-auth';
import { isAwaitedCheckoutReturn } from '@/features/checkout/app-return';

/**
 * Handles URLs that open the app.
 *
 * WHAT THIS DOES AND DOES NOT REPLACE. Expo Router has built-in linking and will match
 * an incoming path against the file routes on its own. This hook sits in front of that
 * for the decisions the router cannot make: rejecting a hostile or off-host URL before
 * the app acts on it, and continuing a link that needs a session once the user has one.
 * It is not a substitute for the router's own matching, and it is not claimed to be —
 * a path that Expo Router recognises will still be matched by Expo Router.
 *
 * The auth-aware part is the reason this exists at all. A ticket link tapped in an
 * email by someone who is signed out would otherwise land on a sign-in prompt and lose
 * the destination; here the target is held and replayed once the session resolves.
 */
export function useDeepLinks() {
  const router = useRouter();
  const { isAuthenticated, status } = useAuth();
  /** Whether the sign-in screens are showing. A held link waits until they have closed. */
  const inAuth = useSegments()[0] === '(auth)';
  const wasInAuth = useRef(inAuth);

  /** A link that arrived while signed out and needs a session. Replayed after sign-in. */
  const pending = useRef<ReturnType<typeof targetToHref> | null>(null);
  /** Guards against handling the same URL twice in a row. */
  const handled = useRef<string | null>(null);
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
    const handle = (url: string | null) => {
      if (!url) return;
      // Checkout is waiting on the browser for this booking and handles the result itself.
      if (isAwaitedCheckoutReturn(url)) return;
      if (handled.current === url) return;
      handled.current = url;

      const resolution = resolveDeepLink(url, env.webHost);

      if (resolution.status === 'rejected') {
        // Deliberately silent. A rejected link is either a probe or a mistake, and
        // telling the sender which of their URLs the app parses is free reconnaissance.
        // The user simply lands wherever they already were.
        return;
      }

      const href = targetToHref(resolution.target);

      if (resolution.status === 'ok' && resolution.requiresAuth && !authenticated.current) {
        pending.current = href;
        router.push('/(auth)/login');
        return;
      }

      router.push(href as never);
    };

    // Cold start: the URL that launched the app, once.
    if (!initialDone.current) {
      initialDone.current = true;
      void Linking.getInitialURL().then(handle);
    }

    // Warm: the app was already running.
    const sub = Linking.addEventListener('url', (event) => handle(event.url));
    return () => sub.remove();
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
      const href = pending.current;
      pending.current = null;
      router.push(href as never);
    } else if (closedAuth) {
      pending.current = null;
    }
  }, [status, inAuth, router]);
}
