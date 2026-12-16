/*
  Content-Security-Policy for the three web apps - REPORT-ONLY (2026-11).

  Why: session tokens live in localStorage (docs/security/AUTH-SESSION-RENEWAL-2026-11.md), so
  any script that runs on our origins can read them, and until now no app sent a script-src
  policy at all. This phase only OBSERVES: the browser enforces nothing, and reports what an
  enforced policy would have blocked to /api/csp-report on the same origin. Enforcement is a
  separate, owner-approved step (docs/security/CSP-ROLLOUT-2026-11.md).

  Off unless the BUILD has CSP_REPORT_ONLY=on (Next bakes headers() into the build), so main can
  ship to production without it until the owner approves.

  Plain .mjs so next.config.mjs can import it without a TypeScript step.
*/
/** The origin of a URL, or null for anything that is not an absolute http(s) URL. */
function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** Sentry's ingest host, allowed in connect-src ONLY when the build has a DSN (error reporting is off otherwise). */
function sentrySources(dsn) {
  const origin = typeof dsn === 'string' && dsn.startsWith('https://') ? originOf(dsn) : null;
  return origin ? [origin] : [];
}

/** Third parties, by what they are for. Inventory: see the rollout doc. */
const RAZORPAY = {
  script: ['https://checkout.razorpay.com'],
  frame: ['https://api.razorpay.com', 'https://checkout.razorpay.com'],
  connect: ['https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
  img: ['https://cdn.razorpay.com'],
  form: ['https://api.razorpay.com'],
};
const TURNSTILE = {
  script: ['https://challenges.cloudflare.com'],
  frame: ['https://challenges.cloudflare.com'],
  connect: ['https://challenges.cloudflare.com'],
  img: [],
  form: [],
};

/**
 * The policy text for one app.
 * @param {{ app: 'customer-web' | 'organizer-web' | 'admin-web', apiUrls?: (string | undefined)[], imageOrigins?: string[] }} options
 */
export function buildCsp({ app, apiUrls = [], imageOrigins = [], sentryDsn }) {
  const api = [...new Set(apiUrls.map((u) => (u ? originOf(u) : null)).filter(Boolean))];
  // No API origin known at build time: the domains our APIs are served from (QA uses Railway's).
  const apiSources = api.length ? api : ['https://*.eticketsgo.com', 'https://*.up.railway.app'];
  /*
    Event posters and organizer logos/covers are served from the public image bucket (the API's
    R2_PUBLIC_BASE_URL), not from the API. Found by the QA crawl. The exact origin comes from the
    build (CSP_IMG_ORIGINS); without it, any r2.dev bucket - which anyone can create, so the exact
    origin is required before enforcing.
  */
  const images = [...new Set(imageOrigins.map(originOf).filter(Boolean))];
  const imageSources = images.length ? images : ['https://*.r2.dev'];
  // The admin console takes no payments; the storefront and the organizer counter do.
  const parties = app === 'admin-web' ? [TURNSTILE] : [RAZORPAY, TURNSTILE];
  const pick = (k) => parties.flatMap((p) => p[k]);
  const directives = {
    'default-src': ["'self'"],
    /*
      'unsafe-inline' is needed today: Next.js streams its hydration data as inline scripts and
      the consoles set their theme with an inline script before paint. Removing it needs nonces
      (per-request rendering) or hashes - phase 2 in the rollout doc. No 'unsafe-eval': nothing
      we ship needs it, and a report naming it would be news.
    */
    'script-src': ["'self'", "'unsafe-inline'", ...pick('script')],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:', ...apiSources, ...imageSources, ...pick('img')],
    'font-src': ["'self'", 'data:'],
    // Where data can be SENT. The control that matters most for a stolen token.
    'connect-src': ["'self'", ...apiSources, ...pick('connect'), ...sentrySources(sentryDsn)],
    'frame-src': pick('frame').length ? pick('frame') : ["'none'"],
    'worker-src': ["'self'", 'blob:'],
    'manifest-src': ["'self'"],
    'media-src': ["'self'", 'blob:'],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'", ...pick('form')],
    'report-uri': ['/api/csp-report'],
  };
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${[...new Set(v)].join(' ')}`)
    .join('; ');
}

/** The header to add, or null when this build has the observation switched off. */
export function cspReportOnlyHeader({ app, env = process.env }) {
  if ((env.CSP_REPORT_ONLY ?? '').trim().toLowerCase() !== 'on') return null;
  return {
    key: 'Content-Security-Policy-Report-Only',
    value: buildCsp({
      app,
      apiUrls: [env.NEXT_PUBLIC_API_URL, env.API_URL],
      sentryDsn: env.NEXT_PUBLIC_SENTRY_DSN || env.SENTRY_DSN,
      imageOrigins: (env.CSP_IMG_ORIGINS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    }),
  };
}

/*
  ── WHAT A REPORT MAY CARRY INTO OUR LOGS ─────────────────────────────────────────────
  A violation report describes the page it happened on, and our URLs can hold secrets: guest
  booking links, share and invitation tokens, unsubscribe tokens, booking ids, query strings.
  Reports are also sent by anyone who wants to (the endpoint is public). So only the fields
  needed to fix a policy are kept, every URL is cut down to its origin and a path whose
  id-like segments are replaced, and free text (script samples) is dropped entirely.
*/
const KEEP_KEYWORDS = new Set([
  'inline',
  'eval',
  'data',
  'blob',
  'self',
  'wasm-eval',
  'trusted-types-policy',
  'trusted-types-sink',
]);

function isIdLike(segment) {
  if (segment.length >= 16 && /[0-9]/.test(segment) && /[a-z]/i.test(segment)) return true;
  if (/^[0-9a-f-]{12,}$/i.test(segment)) return true; // uuids, hashes
  if (/^\d{4,}$/.test(segment)) return true;
  if (segment.length >= 24) return true; // long tokens of any alphabet
  return false;
}

/** A URL reduced to origin + path with id-like segments replaced; keywords kept; else null. */
export function scrubUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  const v = value.trim().slice(0, 2048);
  if (KEEP_KEYWORDS.has(v.toLowerCase())) return v.toLowerCase();
  try {
    const u = new URL(v);
    if (u.protocol === 'data:' || u.protocol === 'blob:') return u.protocol.slice(0, -1);
    // Any other non-web scheme (javascript:, chrome-extension:, ...) is reported by name only:
    // what follows the colon is content, not a location.
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return u.protocol.slice(0, 32);
    const path = u.pathname
      .split('/')
      .map((s) => (isIdLike(decodeURIComponent(s)) ? ':id' : s.slice(0, 64)))
      .join('/')
      .slice(0, 256);
    return `${u.origin}${path}`;
  } catch {
    return null;
  }
}

const str = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : null);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Turn a raw report body (legacy `report-uri` JSON or Reporting API array) into at most 20
 * scrubbed records. Anything unrecognised yields nothing.
 */
export function scrubCspReports(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const out = [];
  for (const item of items.slice(0, 20)) {
    const r = item?.['csp-report'] ?? item?.body ?? null;
    if (!r || typeof r !== 'object') continue;
    out.push({
      directive: str(r['effective-directive'] ?? r.effectiveDirective ?? r['violated-directive']),
      blocked: scrubUrl(r['blocked-uri'] ?? r.blockedURL),
      page: scrubUrl(r['document-uri'] ?? r.documentURL),
      source: scrubUrl(r['source-file'] ?? r.sourceFile),
      line: num(r['line-number'] ?? r.lineNumber),
      column: num(r['column-number'] ?? r.columnNumber),
      disposition: str(r.disposition, 16),
    });
  }
  return out;
}
