import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SAFE_RETRY_MS,
  SESSION_ENDED_NOTICES,
  api,
  renewSession,
  takeSignedOutNotice,
  tokenStore,
} from './api';

/*
  Session renewal in the browser, against a small stand-in for the API's rotation rules
  (auth.service.ts `refresh`): each renewal spends the token; a spent token presented again within
  ten seconds while its replacement is live is SUPERSEDED; anything else is a replay that ends
  every session and raises the theft alert.

  The production incident (2026-11-26) is the property every test here protects: an honest
  browser must never raise that alert. `server.alerts` counts it.
*/

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const GRACE_MS = 10_000;

class FakeAuthServer {
  private seq = 0;
  private tokens = new Map<string, { spentAt?: number; replacedBy?: string; revoked?: boolean }>();
  private access = new Set<string>();
  alerts = 0;
  refreshCalls = 0;
  /** Process the next renewal, then lose the reply (as a dropped connection or frozen tab). */
  dropNextReply = false;
  /** Answer the next renewal with this status without looking at the token. */
  failNextWith: number | null = null;
  /** Runs before the server answers a renewal (lets a test play "another tab"). */
  beforeAnswer: (() => void) | null = null;

  issue() {
    const n = ++this.seq;
    const pair = { accessToken: `access-${n}`, refreshToken: `refresh-${n}` };
    this.tokens.set(pair.refreshToken, {});
    this.access.add(pair.accessToken);
    return pair;
  }
  expireAccess() {
    this.access.clear();
  }
  isLive(refreshToken: string) {
    const t = this.tokens.get(refreshToken);
    return !!t && !t.revoked && !t.spentAt;
  }
  private burnAll() {
    for (const t of this.tokens.values()) t.revoked = true;
    this.access.clear();
    this.alerts++;
  }
  refresh(token: string): Response {
    this.refreshCalls++;
    const row = this.tokens.get(token);
    if (!row)
      return json(401, { code: 'INVALID_REFRESH_TOKEN', details: { reason: 'SESSION_ENDED' } });
    if (row.revoked || row.spentAt) {
      const next = row.replacedBy ? this.tokens.get(row.replacedBy) : undefined;
      const sibling =
        row.spentAt &&
        Date.now() - row.spentAt <= GRACE_MS &&
        next &&
        !next.revoked &&
        !next.spentAt;
      if (sibling) {
        return json(401, { code: 'INVALID_REFRESH_TOKEN', details: { reason: 'SUPERSEDED' } });
      }
      this.burnAll();
      return json(401, {
        code: 'INVALID_REFRESH_TOKEN',
        message: 'For your security we signed you out on all your devices. Please sign in again.',
        details: { reason: 'REUSE_DETECTED' },
      });
    }
    const pair = this.issue();
    row.spentAt = Date.now();
    row.replacedBy = pair.refreshToken;
    return json(201, pair);
  }
  async handle(url: string, init: RequestInit = {}): Promise<Response> {
    if (url.endsWith('/auth/refresh')) {
      if (this.failNextWith !== null) {
        const status = this.failNextWith;
        this.failNextWith = null;
        return json(status, { code: status === 429 ? 'RATE_LIMITED' : 'ERROR' });
      }
      const { refreshToken } = JSON.parse(String(init.body));
      const answer = this.refresh(refreshToken);
      this.beforeAnswer?.();
      this.beforeAnswer = null;
      if (this.dropNextReply) {
        this.dropNextReply = false;
        throw new TypeError('Failed to fetch');
      }
      return answer;
    }
    const bearer = new Headers(init.headers).get('authorization')?.replace('Bearer ', '');
    if (!bearer || !this.access.has(bearer)) return json(401, { code: 'UNAUTHORIZED' });
    return json(200, {
      id: 'u1',
      email: 'buyer@example.com',
      fullName: 'Buyer',
      roles: ['CUSTOMER'],
    });
  }
}

/** A LockManager in the shape the browser gives, serialising every request for one name. */
function fakeLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  let requests = 0;
  return {
    get requests() {
      return requests;
    },
    request(_name: string, _opts: unknown, cb: () => Promise<unknown>) {
      requests++;
      const run = tail.then(() => cb());
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

// Real pauses (0.75-1.5 s) run inside these tests; the default 5 s is too tight on a busy runner.
describe('session renewal (cross-tab lock, lost replies, stale tabs)', { timeout: 30_000 }, () => {
  let server: FakeAuthServer;
  let locks: ReturnType<typeof fakeLocks>;
  let nav: { onLine: boolean; locks?: unknown };
  let doc: { visibilityState: string; cookie: string };

  beforeEach(() => {
    server = new FakeAuthServer();
    locks = fakeLocks();
    nav = { onLine: true, locks };
    doc = { visibilityState: 'visible', cookie: '' };
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('navigator', nav);
    vi.stubGlobal('localStorage', new MemoryStorage());
    vi.stubGlobal('sessionStorage', new MemoryStorage());
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => server.handle(String(url), init)),
    );
    tokenStore.set(server.issue());
    server.expireAccess();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('three requests that all hit an expired token renew once, through the lock', async () => {
    const results = await Promise.all([api.auth.me(), api.auth.me(), api.auth.me()]);
    expect(results.map((r) => r.id)).toEqual(['u1', 'u1', 'u1']);
    expect(server.refreshCalls).toBe(1);
    expect(locks.requests).toBe(1);
    expect(server.alerts).toBe(0);
  });

  it('a request refused with an access token another tab already replaced retries without renewing', async () => {
    const stale = tokenStore.access!;
    const fresh = server.issue();
    // The request goes out with the stale token; by the time the 401 arrives, a sibling saved a
    // fresh pair.
    const realFetch = globalThis.fetch as ReturnType<typeof vi.fn>;
    realFetch.mockImplementationOnce(async () => {
      tokenStore.set(fresh);
      return json(401, { code: 'UNAUTHORIZED' });
    });
    expect(stale).not.toBe(fresh.accessToken);
    const me = await api.auth.me();
    expect(me.id).toBe('u1');
    expect(server.refreshCalls).toBe(0);
    expect(tokenStore.refresh).toBe(fresh.refreshToken);
  });

  it('the lost reply: the server spent the token, the answer never came, and the browser does not look like a thief', async () => {
    server.dropNextReply = true;
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    // One spend, then one prompt retry inside the window that learned SUPERSEDED.
    expect(server.refreshCalls).toBe(2);
    expect(server.alerts).toBe(0);
    // Only this browser is signed out, and the sign-in page says why, once.
    expect(tokenStore.refresh).toBeNull();
    expect(takeSignedOutNotice()).toBe(SESSION_ENDED_NOTICES.lostReply);
    expect(takeSignedOutNotice()).toBeNull();
  });

  it('a page reloaded long after a renewal with no recorded answer never presents that token again', async () => {
    const held = tokenStore.refresh!;
    // What a tab frozen or discarded mid-request leaves behind: the token and the time it went.
    localStorage.setItem('etg_refresh_pending', String(Date.now() - 9 * 60 * 60 * 1000));
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    expect(server.refreshCalls).toBe(0);
    expect(server.alerts).toBe(0);
    expect(server.isLive(held)).toBe(true); // nothing on the server was touched
    expect(tokenStore.refresh).toBeNull();
    expect(takeSignedOutNotice()).toBe(SESSION_ENDED_NOTICES.lostReply);
  });

  it('no answer for the whole window keeps the session for now; the next attempt does not present it', async () => {
    let skew = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    const realFetch = globalThis.fetch as ReturnType<typeof vi.fn>;
    realFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/auth/refresh')) {
        skew += SAFE_RETRY_MS; // the connection hangs, then drops
        throw new TypeError('Failed to fetch');
      }
      return server.handle(String(url), init);
    });
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    expect(tokenStore.refresh).not.toBeNull(); // unknown is not "signed out"
    const attempts = realFetch.mock.calls.filter(([u]) =>
      String(u).endsWith('/auth/refresh'),
    ).length;
    expect(attempts).toBe(1);
    // Later: the token may have been spent, so it is not sent; this browser signs in again.
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    expect(realFetch.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh')).length).toBe(
      1,
    );
    expect(tokenStore.refresh).toBeNull();
    expect(server.alerts).toBe(0);
  });

  it('a tab that loses the race never clears the newer session another tab saved', async () => {
    const presented = tokenStore.refresh!;
    // While this tab's renewal is at the server, a sibling spends the same token first and saves.
    const realFetch = globalThis.fetch as ReturnType<typeof vi.fn>;
    realFetch.mockImplementationOnce(async () => json(401, { code: 'UNAUTHORIZED' }));
    realFetch.mockImplementationOnce(async () => {
      const sibling = server.refresh(presented); // the sibling wins
      tokenStore.set((await sibling.json()) as never);
      return server.refresh(presented); // this tab: SUPERSEDED
    });
    const me = await api.auth.me();
    expect(me.id).toBe('u1');
    expect(tokenStore.refresh).not.toBeNull();
    expect(tokenStore.refresh).not.toBe(presented);
    expect(server.alerts).toBe(0);
    expect(takeSignedOutNotice()).toBeNull();
  });

  it('a genuine replay (every session ended) closes the session with the server sentence', async () => {
    const held = tokenStore.refresh!;
    // Someone else spent this token long ago.
    await server.handle('/api/auth/refresh', { body: JSON.stringify({ refreshToken: held }) });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + GRACE_MS + 1_000);
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    expect(server.alerts).toBe(1); // the alert is NOT suppressed for a real replay
    expect(tokenStore.refresh).toBeNull();
    expect(takeSignedOutNotice()).toBe(SESSION_ENDED_NOTICES.reuse);
  });

  it('a hidden tab does not start a renewal (it may be frozen mid-request); shown again, it renews', async () => {
    doc.visibilityState = 'hidden';
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    expect(server.refreshCalls).toBe(0);
    expect(tokenStore.refresh).not.toBeNull();
    doc.visibilityState = 'visible';
    await expect(api.auth.me()).resolves.toMatchObject({ id: 'u1' });
    expect(server.refreshCalls).toBe(1);
  });

  it('offline, nothing is sent and nothing is put in doubt', async () => {
    nav.onLine = false;
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    expect(server.refreshCalls).toBe(0);
    expect(localStorage.getItem('etg_refresh_pending')).toBeNull();
    expect(tokenStore.refresh).not.toBeNull();
  });

  it('a 5xx inside the window is retried; a 429 keeps the session and clears the doubt', async () => {
    server.failNextWith = 502;
    await expect(api.auth.me()).resolves.toMatchObject({ id: 'u1' });
    expect(server.alerts).toBe(0);
    server.expireAccess();
    server.failNextWith = 429;
    await expect(api.auth.me()).rejects.toMatchObject({ status: 401 });
    expect(tokenStore.refresh).not.toBeNull();
    expect(localStorage.getItem('etg_refresh_pending')).toBeNull();
  });

  it('without Web Locks, the per-tab single flight still sends one renewal', async () => {
    delete nav.locks;
    await Promise.all([api.auth.me(), api.auth.me()]);
    expect(server.refreshCalls).toBe(1);
  });

  it('becoming an organizer renews through the same path, even with a working access token', async () => {
    tokenStore.set(server.issue());
    const before = tokenStore.refresh!;
    await expect(renewSession()).resolves.toBe(true);
    expect(tokenStore.refresh).not.toBe(before);
    expect(server.refreshCalls).toBe(1);
    expect(locks.requests).toBe(1);
  });

  it('signing out on purpose leaves nothing in doubt behind', async () => {
    localStorage.setItem('etg_refresh_pending', String(Date.now()));
    tokenStore.clear();
    expect(localStorage.getItem('etg_refresh_pending')).toBeNull();
  });
});
