/*
  Sentry for the three web apps: ONE configuration and ONE scrub (OPS-01).

  Same posture as the api and worker (apps/api/src/observability/sentry.ts):
    - a complete no-op unless a valid DSN is present, so no DSN means no init, no network, and no
      build break;
    - environment from APP_ENV (never NODE_ENV: QA and UAT run production builds), release from
      the commit the image was built from;
    - errors plus a LOW trace sample, no session replay (cost and privacy), sendDefaultPii off;
    - every outgoing event, transaction and breadcrumb goes through the scrub below.

  Plain .mjs (like csp.mjs) so next.config.mjs and the unit tests can import it with no
  TypeScript step. It imports nothing from Sentry: the apps' instrumentation files hand the
  returned options to Sentry.init, which keeps this file testable and the Sentry SDK out of it.

  The text and key rules below are the api's (kept in step by hand: the api file pulls in Nest).
*/
import { scrubUrl } from './csp.mjs';

/** Default share of requests traced. Errors are always sent; this is only performance data. */
export const DEFAULT_TRACES_SAMPLE_RATE = 0.05;

const SENSITIVE_KEY =
  /pass(word|code)?|otp|recovery|qr_?svg|secret|token|authori[sz]ation|cookie|card|cvv|cvc|\bpan\b|aadhaa?r|upi|vpa|phone|mobile|msisdn|e-?mail|account_?(number|no)|ifsc|iban|signature|api_?key|private|razorpay|stripe|payment|session/i;

const TEXT_RULES = [
  [/\bBearer\s+[\w.~+/-]+=*/gi, 'Bearer [token]'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]'],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]'],
  [/\b[\w.-]{2,}@[a-z]{2,}\b/gi, '[vpa]'],
  [/\b(otp|code|passcode|pin)(\W{0,3})\d{4,8}\b/gi, '$1$2[code]'],
  [/\b(?:\d[ -]?){12,18}\d\b/g, '[number]'],
  [/\+\d{1,3}[\s-]?\d[\d\s-]{6,}\d/g, '[number]'],
  [/\b\d{10,}\b/g, '[number]'],
];

const SCRUBBED_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-turnstile-token',
  'x-play-integrity-token',
  'x-etg-internal-key',
  'x-etg-client-ip',
  'x-forwarded-for',
  'x-real-ip',
]);

/** URLs in free text are cut to origin + path with id-like segments replaced (guest links, tokens). */
function redactUrls(text) {
  return text.replace(/https?:\/\/[^\s"'<>)]+/gi, (u) => scrubUrl(u) ?? '[url]');
}

/** Redact personal data and secrets from free text. */
export function redactText(text) {
  let out = redactUrls(text);
  for (const [pattern, replacement] of TEXT_RULES) out = out.replace(pattern, replacement);
  return out;
}

/** A copy of `value` with sensitive keys replaced and every string redacted. Depth-limited. */
export function redactValue(value, depth = 0) {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object' || depth > 6) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : redactValue(v, depth + 1);
  }
  return out;
}

const RUNTIME_CONTEXTS = new Set(['runtime', 'os', 'device', 'app', 'browser', 'culture', 'trace']);

/** Breadcrumb scrub. Never throws. */
export function scrubSentryBreadcrumb(crumb) {
  try {
    if (typeof crumb.message === 'string') crumb.message = redactText(crumb.message);
    if (crumb.data) crumb.data = redactValue(crumb.data);
  } catch {
    /* best-effort */
  }
  return crumb;
}

/** Event (and transaction) scrub. Never throws; never drops the event. */
export function scrubSentryEvent(event) {
  try {
    if (typeof event.message === 'string') event.message = redactText(event.message);
    for (const ex of event.exception?.values ?? []) {
      if (typeof ex.value === 'string') ex.value = redactText(ex.value);
    }
    if (event.extra) event.extra = redactValue(event.extra);
    if (event.contexts) {
      for (const name of Object.keys(event.contexts)) {
        if (!RUNTIME_CONTEXTS.has(name)) event.contexts[name] = redactValue(event.contexts[name]);
      }
    }
    if (event.tags) event.tags = redactValue(event.tags);
    for (const crumb of event.breadcrumbs ?? []) scrubSentryBreadcrumb(crumb);
    for (const span of event.spans ?? []) {
      if (typeof span.description === 'string') span.description = redactText(span.description);
      if (span.data) span.data = redactValue(span.data);
    }
    if (typeof event.transaction === 'string') event.transaction = redactText(event.transaction);
    if (event.request) {
      if (typeof event.request.url === 'string') {
        // Query string and fragment dropped: they carry tokens (guest links, share links).
        event.request.url = scrubUrl(event.request.url) ?? '[url]';
      }
      delete event.request.cookies;
      delete event.request.data;
      delete event.request.query_string;
      const headers = event.request.headers;
      if (headers) {
        for (const key of Object.keys(headers)) {
          if (SCRUBBED_HEADERS.has(key.toLowerCase())) delete headers[key];
        }
      }
    }
    // No user identity is ever attached on purpose; drop it so none can ride along.
    delete event.user;
  } catch {
    /* scrubbing is best-effort; never block error reporting */
  }
  return event;
}

/** A DSN is `https://<public key>@<host>/<project id>`; anything else counts as unset. */
export function validDsn(dsn) {
  if (typeof dsn !== 'string') return null;
  const v = dsn.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || !u.username || u.password || u.pathname.length < 2) return null;
    return v;
  } catch {
    return null;
  }
}

/** qa / uat / production, from APP_ENV-style values. Blank means production. */
export function normaliseEnvironment(raw) {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return 'production';
  if (v === 'prod') return 'production';
  return v.replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'production';
}

function clampRate(raw, fallback) {
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

/**
 * The options for Sentry.init, or null (do not init) without a valid DSN.
 * @param {{ app: string, side: 'client' | 'server', dsn?: string, environment?: string,
 *           release?: string, tracesSampleRate?: string | number }} input
 */
export function buildSentryOptions({ app, side, dsn, environment, release, tracesSampleRate }) {
  const valid = validDsn(dsn);
  if (!valid) return null;
  return {
    dsn: valid,
    environment: normaliseEnvironment(environment),
    release: release?.trim() || undefined,
    // Which app an event came from (one project per app, but the tag survives a shared project).
    initialScope: { tags: { service: app, side } },
    tracesSampleRate: clampRate(tracesSampleRate, DEFAULT_TRACES_SAMPLE_RATE),
    // No session replay, ever: it records what people type and see.
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    sendDefaultPii: false,
    // Sentry's SDK hint pings must not follow us around; also no source-map debug noise.
    ignoreErrors: ['ResizeObserver loop', 'Non-Error promise rejection captured'],
    denyUrls: [/^chrome-extension:\/\//i, /^moz-extension:\/\//i, /^safari-extension:\/\//i],
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryEvent,
    beforeBreadcrumb: scrubSentryBreadcrumb,
  };
}

/** Server and edge: runtime environment variables. */
export function serverSentryOptions(app, env) {
  return buildSentryOptions({
    app,
    side: 'server',
    dsn: env.SENTRY_DSN || env.NEXT_PUBLIC_SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT || env.APP_ENV || env.NEXT_PUBLIC_APP_ENV,
    release: env.SENTRY_RELEASE || env.GIT_SHA || env.RAILWAY_GIT_COMMIT_SHA,
    tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
  });
}
