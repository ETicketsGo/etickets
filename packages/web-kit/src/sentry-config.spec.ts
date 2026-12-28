import { describe, expect, it } from 'vitest';
import { buildCsp } from '../csp.mjs';
import {
  buildSentryOptions,
  normaliseEnvironment,
  scrubSentryBreadcrumb,
  scrubSentryEvent,
  serverSentryOptions,
} from '../sentry-config.mjs';
import { cleanRuntimeValue } from './runtime-config';

const DSN = 'https://abc123@o1.ingest.sentry.io/42';

describe('Sentry init is a no-op without a DSN', () => {
  it.each([undefined, '', '   ', 'not a url', 'http://abc@host/1', 'https://host/1'])(
    'returns no options for %j',
    (dsn) => {
      expect(buildSentryOptions({ app: 'customer-web', side: 'client', dsn })).toBeNull();
    },
  );
  it('reads nothing from an empty server environment', () => {
    expect(serverSentryOptions('admin-web', {})).toBeNull();
    expect(serverSentryOptions('admin-web', { APP_ENV: 'qa', GIT_SHA: 'abc' })).toBeNull();
  });
  it('the browser DSN is only served when valid', () => {
    expect(cleanRuntimeValue('SENTRY_DSN', DSN)).toBe(DSN);
    expect(cleanRuntimeValue('SENTRY_DSN', 'http://abc@host/1')).toBeUndefined();
    expect(cleanRuntimeValue('SENTRY_DSN', '')).toBeUndefined();
  });
});

describe('Sentry options with a DSN', () => {
  it('is privacy-first, low-sample and replay-free', () => {
    const o = serverSentryOptions('organizer-web', {
      SENTRY_DSN: DSN,
      APP_ENV: 'QA',
      GIT_SHA: 'deadbeef',
    });
    expect(o).toMatchObject({
      dsn: DSN,
      environment: 'qa',
      release: 'deadbeef',
      sendDefaultPii: false,
      tracesSampleRate: 0.05,
      replaysSessionSampleRate: 0,
      replaysOnErrorSampleRate: 0,
      initialScope: { tags: { service: 'organizer-web', side: 'server' } },
    });
  });
  it('falls back to the public DSN, honours a sample rate, ignores a bad one', () => {
    expect(
      serverSentryOptions('admin-web', {
        NEXT_PUBLIC_SENTRY_DSN: DSN,
        SENTRY_TRACES_SAMPLE_RATE: '0',
      })?.tracesSampleRate,
    ).toBe(0);
    expect(
      serverSentryOptions('admin-web', { SENTRY_DSN: DSN, SENTRY_TRACES_SAMPLE_RATE: '7' })
        ?.tracesSampleRate,
    ).toBe(0.05);
  });
  it('names environments by APP_ENV, blank meaning production', () => {
    expect(normaliseEnvironment('UAT')).toBe('uat');
    expect(normaliseEnvironment('prod')).toBe('production');
    expect(normaliseEnvironment(undefined)).toBe('production');
  });
});

describe('the scrubber', () => {
  it('strips credentials, identity, request bodies and secret-bearing URLs', () => {
    const event: Record<string, any> = {
      message: 'no user a@b.com, phone +91 98765 43210, OTP 482913, vpa asha@okicici',
      exception: {
        values: [{ value: 'Bearer abc.def.ghi failed for card 4111 1111 1111 1111' }],
      },
      user: { email: 'a@b.com', ip_address: '1.2.3.4', id: '9' },
      request: {
        url: 'https://www.eticketsgo.com/bookings/guest/cm9x8y7z6w5v4u3t2s1r0q9p8o7n?token=SECRET#frag',
        query_string: 'token=SECRET',
        cookies: { session: 'SECRET' },
        data: { password: 'x' },
        headers: {
          Authorization: 'Bearer SECRET',
          Cookie: 'a=b',
          'x-etg-internal-key': 'SECRET',
          'user-agent': 'keep-me',
        },
      },
      extra: { qrToken: 'SECRET', email: 'a@b.com', bookingStatus: 'PAID', note: 'mail a@b.com' },
      tags: { page: '/x', who: 'a@b.com' },
      contexts: { custom: { refreshToken: 'SECRET', ok: 1 }, runtime: { name: 'node' } },
      breadcrumbs: [
        {
          message: 'GET https://x.com/a?otp=123456',
          data: { url: 'https://x.com/a?t=1', authToken: 'S' },
        },
      ],
      transaction: 'GET https://www.eticketsgo.com/share/0123456789abcdef0123456789abcdef',
    };
    const out = JSON.stringify(scrubSentryEvent(event));
    for (const leak of [
      'a@b.com',
      '98765',
      '482913',
      'okicici',
      'SECRET',
      '4111',
      '1.2.3.4',
      'abc.def.ghi',
      'cm9x8y7z',
      '0123456789abcdef',
      'token=',
      'otp=123456',
    ]) {
      expect(out, leak).not.toContain(leak);
    }
    expect(event.user).toBeUndefined();
    expect(event.request.headers['user-agent']).toBe('keep-me');
    expect(event.extra.bookingStatus).toBe('PAID');
    expect(event.contexts.runtime.name).toBe('node');
    expect(event.contexts.custom.ok).toBe(1);
  });
  it('scrubs breadcrumbs and never throws on odd input', () => {
    const crumb = scrubSentryBreadcrumb({ message: 'a@b.com', data: { cookie: 'x' } });
    expect(JSON.stringify(crumb)).not.toMatch(/a@b\.com|"x"/);
    expect(() => scrubSentryEvent({ request: { url: 42 }, spans: [null] } as never)).not.toThrow();
  });
});

describe('CSP', () => {
  const base = { app: 'customer-web' as const, apiUrls: ['https://api.example.com/api'] };
  it('allows the Sentry ingest host only when a DSN is set', () => {
    expect(buildCsp(base)).not.toContain('sentry.io');
    expect(buildCsp({ ...base, sentryDsn: DSN })).toContain('https://o1.ingest.sentry.io');
    expect(buildCsp({ ...base, sentryDsn: DSN })).not.toContain('abc123');
  });
});
