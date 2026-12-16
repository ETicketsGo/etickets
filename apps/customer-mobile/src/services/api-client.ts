import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { env } from './env';
import { activeLocale } from '@/i18n/language-store';
import { playIntegrityChallenge, playIntegrityHeaders } from './human-check';
import { isUnreachable } from './network-error';
import { refreshPendingStore, tokenStore, type AuthTokens } from './secure-store';

/**
 * The single Axios instance for the app. It talks ONLY to the existing NestJS API
 * (no new backend, no business logic here) — it attaches the access token, and on a
 * 401 performs a single-flight refresh via `POST /auth/refresh` (token rotation),
 * then retries. The renewal rules are below `RENEWING THE SESSION`.
 */
export const apiClient = axios.create({
  baseURL: env.apiUrl,
  timeout: 20_000,
  headers: { 'Content-Type': 'application/json' },
});

// Called when the SERVER ended this device's session, so the UI can react. `notice` says why,
// in a plain sentence for the sign-in screen, when it was not the ordinary expiry.
let onAuthExpired: ((notice: string | null) => void) | null = null;
export function setOnAuthExpired(cb: (notice: string | null) => void) {
  onAuthExpired = cb;
}

apiClient.interceptors.request.use(async (config) => {
  const tokens = await tokenStore.get();
  if (tokens?.accessToken) {
    config.headers.set('authorization', `Bearer ${tokens.accessToken}`);
  }
  // What a browser does on its own: say which language the person reads, so the API's emails
  // and notices follow it (an explicit stored account language still wins server-side).
  config.headers.set('accept-language', activeLocale());
  return config;
});

/*
  ── RENEWING THE SESSION ──────────────────────────────────────────────────────────────
  The API rotates refresh tokens and treats a spent token presented again more than ten seconds
  later as stolen: every session the account has is ended (auth.service.ts `refresh`). Same rules
  as the website (packages/web-kit/src/api.ts), for the same reasons:

  1. One renewal at a time in the app; every 401 waits for it.
  2. Re-read the keychain first: if a renewal already replaced the access token that was refused,
     use it and send nothing.
  3. Never clear a newer session than the one presented.
  4. The lost reply. The app can be backgrounded, or the network can change, after the server
     spent the token and before the answer arrived. Before sending, the time is written beside
     the token. Inside SAFE_RETRY_MS (well under the server's ten seconds) a prompt retry settles
     it: a new pair, or SUPERSEDED (the earlier request spent it). After that window the token is
     NOT presented again: only this device is signed out, with a plain sentence, instead of the
     server reading it as theft and signing the customer out everywhere.
  5. No answer at all inside the window keeps the session for now (offline is not signed out);
     the next attempt applies rule 4.
*/
export const SAFE_RETRY_MS = 6_000;
const RETRY_PAUSE_MS = 750;
const SUPERSEDED_SETTLE_MS = 1_500;

export const SESSION_ENDED_NOTICES = {
  lostReply:
    'We could not confirm your session after a connection problem, so we signed you out on this device. Please sign in again.',
  reuse: 'For your security we signed you out on all your devices. Please sign in again.',
} as const;

type RefusalReason = 'SUPERSEDED' | 'REUSE_DETECTED' | 'SESSION_ENDED';

/** What a renewal came to. `ended` means this device's session was closed (with why). */
export type RenewalOutcome =
  | { kind: 'renewed'; tokens: AuthTokens }
  | { kind: 'unavailable' }
  | { kind: 'ended'; notice: string | null };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function endPresented(presented: string, notice: string | null): Promise<RenewalOutcome> {
  const now = await tokenStore.get();
  if (now && now.refreshToken !== presented) return { kind: 'renewed', tokens: now };
  if (!now) return { kind: 'ended', notice };
  await tokenStore.clear();
  return { kind: 'ended', notice };
}

async function renew(rejectedAccess: string | null): Promise<RenewalOutcome> {
  const current = await tokenStore.get();
  if (!current) return { kind: 'ended', notice: null };
  if (rejectedAccess !== null && current.accessToken !== rejectedAccess) {
    return { kind: 'renewed', tokens: current };
  }
  const presented = current.refreshToken;

  let pendingAt = await refreshPendingStore.get();
  if (pendingAt !== null && Date.now() - pendingAt > SAFE_RETRY_MS) {
    return endPresented(presented, SESSION_ENDED_NOTICES.lostReply);
  }
  if (pendingAt === null) {
    pendingAt = Date.now();
    await refreshPendingStore.set(pendingAt);
  }

  for (;;) {
    const left = SAFE_RETRY_MS - (Date.now() - pendingAt);
    if (left <= 0) return { kind: 'unavailable' };
    try {
      // Bare axios (not apiClient) so the interceptor cannot recurse.
      const { data } = await axios.post<AuthTokens>(
        `${env.apiUrl}/auth/refresh`,
        { refreshToken: presented },
        { timeout: Math.max(1_000, left) },
      );
      if (data?.accessToken && data?.refreshToken) {
        await tokenStore.set(data);
        return { kind: 'renewed', tokens: data };
      }
      // A mangled answer is no answer: ask again inside the window.
    } catch (error) {
      const status = error instanceof AxiosError ? error.response?.status : undefined;
      if (status === 429) {
        // Throttled before the token was looked at: it is exactly as good as before.
        await refreshPendingStore.clear();
        return { kind: 'unavailable' };
      }
      if (status !== undefined && status >= 400 && status < 500) {
        const body = (
          error as AxiosError<{ message?: string; details?: { reason?: RefusalReason } }>
        ).response?.data;
        const reason = body?.details?.reason;
        if (reason === 'SUPERSEDED') {
          await pause(SUPERSEDED_SETTLE_MS);
          return endPresented(presented, SESSION_ENDED_NOTICES.lostReply);
        }
        if (reason === 'REUSE_DETECTED') {
          return endPresented(presented, body?.message || SESSION_ENDED_NOTICES.reuse);
        }
        return endPresented(presented, null);
      }
      // No answer (dropped, timed out) or 5xx: unknown whether the token was spent.
      if (!isUnreachable(error) && status === undefined) throw error;
    }
    await pause(RETRY_PAUSE_MS);
  }
}

let refreshing: Promise<RenewalOutcome> | null = null;

function startRenewal(rejectedAccess: string | null): Promise<RenewalOutcome> {
  const run: Promise<RenewalOutcome> = renew(rejectedAccess)
    .catch((): RenewalOutcome => ({ kind: 'unavailable' }))
    .finally(() => {
      if (refreshing === run) refreshing = null;
    });
  refreshing = run;
  return run;
}

/**
 * Renew now although the access token still works: a role was granted mid-session (becoming an
 * organizer) and the server re-reads roles when it rotates. Same single flight and rules.
 */
export async function renewSession(): Promise<RenewalOutcome> {
  if (refreshing) await refreshing;
  const outcome = await startRenewal(null);
  if (outcome.kind === 'ended') onAuthExpired?.(outcome.notice);
  return outcome;
}

// Endpoints that must never trigger a refresh retry (they ARE the auth flow) —
// prevents any recursive refresh loop.
const AUTH_PATHS = [
  '/auth/login',
  '/auth/refresh',
  '/auth/register',
  '/auth/logout',
  '/auth/phone/request-code',
  '/auth/phone/verify',
];
const isAuthPath = (url?: string) => !!url && AUTH_PATHS.some((p) => url.includes(p));

apiClient.interceptors.response.use(
  (res) => res,
  async (error: AxiosError) => {
    const original = error.config as
      (InternalAxiosRequestConfig & { _retried?: boolean; _humanChecked?: boolean }) | undefined;
    const status = error.response?.status;

    /*
      The API's human check (sign-in, sign-up, phone codes, guest checkout): answered ONCE with
      Play's verdict about this install, then left to the server. A second refusal is final,
      so a device Play does not vouch for gets the server's message, never a retry loop.
      See services/human-check.ts.
    */
    if ((status === 428 || status === 403) && original && !original._humanChecked) {
      const challenge = playIntegrityChallenge(error.response?.data);
      if (challenge) {
        original._humanChecked = true;
        const headers = await playIntegrityHeaders(challenge);
        if (headers) {
          for (const [name, value] of Object.entries(headers)) original.headers.set(name, value);
          return apiClient(original);
        }
      }
    }

    if (status === 401 && original && !original._retried && !isAuthPath(original.url)) {
      original._retried = true;
      const sent = String(original.headers.get('authorization') ?? '').replace(/^Bearer /, '');
      const outcome = await (refreshing ?? startRenewal(sent || null));
      if (outcome.kind === 'renewed') {
        original.headers.set('authorization', `Bearer ${outcome.tokens.accessToken}`);
        return apiClient(original);
      }
      // Only a session the server ended signs the app out. "No answer" keeps it: offline is
      // not signed out (this used to sign out on a dropped connection as well).
      if (outcome.kind === 'ended') onAuthExpired?.(outcome.notice);
    }
    return Promise.reject(error);
  },
);
