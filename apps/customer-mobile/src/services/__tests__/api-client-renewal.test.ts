import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';

/**
 * Session renewal in the app, against the API's rotation rules (auth.service.ts `refresh`):
 * a renewal spends the token; a spent token presented again within ten seconds while its
 * replacement is live is SUPERSEDED; anything else ends every session and raises the theft alert.
 *
 * The 2026-11-26 production incident is the property protected here: the app being backgrounded
 * or switching networks mid-renewal must never make an honest phone look like a thief. Axios runs
 * for real; only the network (adapters) and the keychain (an in-memory stand-in) are faked.
 */
jest.mock('../env', () => ({ env: { apiUrl: 'https://api.test/api' } }));
jest.mock('expo-constants', () => ({ __esModule: true, default: {} }));
jest.mock('expo-crypto', () => ({}));

const mockKeychain: {
  tokens: { accessToken: string; refreshToken: string } | null;
  pending: number | null;
} = {
  tokens: null,
  pending: null,
};
jest.mock('../secure-store', () => ({
  tokenStore: {
    get: async () => mockKeychain.tokens,
    set: async (t: { accessToken: string; refreshToken: string }) => {
      mockKeychain.tokens = t;
      mockKeychain.pending = null;
    },
    clear: async () => {
      mockKeychain.tokens = null;
      mockKeychain.pending = null;
    },
  },
  refreshPendingStore: {
    get: async () => mockKeychain.pending,
    set: async (at: number) => {
      mockKeychain.pending = at;
    },
    clear: async () => {
      mockKeychain.pending = null;
    },
  },
}));

// eslint-disable-next-line import/first
import {
  apiClient,
  renewSession,
  setOnAuthExpired,
  SAFE_RETRY_MS,
  SESSION_ENDED_NOTICES,
} from '../api-client';

const GRACE_MS = 10_000;
// Real pauses (0.75-1.5 s) run inside these tests; the default 5 s is too tight on a busy runner.
jest.setTimeout(30_000);

class FakeAuthServer {
  private seq = 0;
  private rows = new Map<string, { spentAt?: number; replacedBy?: string; revoked?: boolean }>();
  private access = new Set<string>();
  alerts = 0;
  refreshCalls = 0;
  dropNextReply = false;

  issue() {
    const n = ++this.seq;
    const pair = { accessToken: `access-${n}`, refreshToken: `refresh-${n}` };
    this.rows.set(pair.refreshToken, {});
    this.access.add(pair.accessToken);
    return pair;
  }
  expireAccess() {
    this.access.clear();
  }
  refresh(token: string): { status: number; data: unknown } {
    this.refreshCalls++;
    const row = this.rows.get(token);
    if (!row)
      return {
        status: 401,
        data: { code: 'INVALID_REFRESH_TOKEN', details: { reason: 'SESSION_ENDED' } },
      };
    if (row.revoked || row.spentAt) {
      const next = row.replacedBy ? this.rows.get(row.replacedBy) : undefined;
      if (
        row.spentAt &&
        Date.now() - row.spentAt <= GRACE_MS &&
        next &&
        !next.revoked &&
        !next.spentAt
      ) {
        return {
          status: 401,
          data: { code: 'INVALID_REFRESH_TOKEN', details: { reason: 'SUPERSEDED' } },
        };
      }
      for (const r of this.rows.values()) r.revoked = true;
      this.access.clear();
      this.alerts++;
      return {
        status: 401,
        data: {
          code: 'INVALID_REFRESH_TOKEN',
          message: 'For your security we signed you out on all your devices. Please sign in again.',
          details: { reason: 'REUSE_DETECTED' },
        },
      };
    }
    const pair = this.issue();
    row.spentAt = Date.now();
    row.replacedBy = pair.refreshToken;
    return { status: 201, data: pair };
  }
  adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
    let answer: { status: number; data: unknown };
    if (String(config.url).endsWith('/auth/refresh')) {
      const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
      answer = this.refresh(body.refreshToken);
      if (this.dropNextReply) {
        this.dropNextReply = false;
        throw new AxiosError('Network Error', 'ERR_NETWORK', config, {});
      }
    } else {
      const bearer = String(config.headers.get('authorization') ?? '').replace('Bearer ', '');
      answer = this.access.has(bearer)
        ? { status: 200, data: { id: 'u1' } }
        : { status: 401, data: { code: 'UNAUTHORIZED' } };
    }
    const response = { ...answer, statusText: '', headers: {}, config };
    if (answer.status >= 400)
      throw new AxiosError('refused', String(answer.status), config, null, response);
    return response;
  };
}

let server: FakeAuthServer;
let expired: (string | null)[];

beforeEach(() => {
  server = new FakeAuthServer();
  apiClient.defaults.adapter = server.adapter;
  axios.defaults.adapter = server.adapter;
  mockKeychain.tokens = server.issue();
  mockKeychain.pending = null;
  server.expireAccess();
  expired = [];
  setOnAuthExpired((notice) => expired.push(notice));
});

afterEach(() => jest.restoreAllMocks());

it('several requests that hit an expired token renew once and all go through', async () => {
  const results = await Promise.all([
    apiClient.get('/a'),
    apiClient.get('/b'),
    apiClient.get('/c'),
  ]);
  expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
  expect(server.refreshCalls).toBe(1);
  expect(server.alerts).toBe(0);
});

it('the lost reply (app backgrounded or network switched mid-renewal) never raises the theft alert', async () => {
  server.dropNextReply = true;
  await expect(apiClient.get('/a')).rejects.toBeInstanceOf(AxiosError);
  expect(server.refreshCalls).toBe(2); // the spend, then one prompt retry that learned SUPERSEDED
  expect(server.alerts).toBe(0);
  expect(mockKeychain.tokens).toBeNull();
  expect(expired).toEqual([SESSION_ENDED_NOTICES.lostReply]);
});

it('reopened long after a renewal that got no answer, the app does not present that token again', async () => {
  mockKeychain.pending = Date.now() - 9 * 60 * 60 * 1000;
  await expect(apiClient.get('/a')).rejects.toBeInstanceOf(AxiosError);
  expect(server.refreshCalls).toBe(0);
  expect(server.alerts).toBe(0);
  expect(mockKeychain.tokens).toBeNull();
  expect(expired).toEqual([SESSION_ENDED_NOTICES.lostReply]);
});

it('no answer for the whole window keeps the session (offline is not signed out)', async () => {
  let skew = 0;
  const realNow = Date.now.bind(Date);
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
  axios.defaults.adapter = async (config) => {
    skew += SAFE_RETRY_MS;
    throw new AxiosError('Network Error', 'ERR_NETWORK', config, {});
  };
  await expect(apiClient.get('/a')).rejects.toBeInstanceOf(AxiosError);
  expect(mockKeychain.tokens).not.toBeNull();
  expect(expired).toEqual([]); // this used to sign the app out on a dropped connection
});

it('a genuine replay ends the session with the server sentence, and the alert is not suppressed', async () => {
  const held = mockKeychain.tokens!.refreshToken;
  server.refresh(held); // spent elsewhere
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + GRACE_MS + 1_000);
  await expect(apiClient.get('/a')).rejects.toBeInstanceOf(AxiosError);
  expect(server.alerts).toBe(1);
  expect(mockKeychain.tokens).toBeNull();
  expect(expired).toEqual([SESSION_ENDED_NOTICES.reuse]);
});

it('becoming an organizer renews through the same single flight', async () => {
  mockKeychain.tokens = server.issue();
  const before = mockKeychain.tokens.refreshToken;
  const outcome = await renewSession();
  expect(outcome.kind).toBe('renewed');
  expect(mockKeychain.tokens!.refreshToken).not.toBe(before);
  expect(server.refreshCalls).toBe(1);
});
