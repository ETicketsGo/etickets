import { redactSecretKeys as scrub } from '@eticketsgo/shared-types';

/**
 * Path segments that ARE a credential: a share or transfer link token (/share/<token>,
 * /public/share/<token>, /attendee-invites/<token>/accept) and a guest's booking access link.
 * Whoever holds one can open the link or accept the ticket, so it never reaches a report.
 */
const PATH_TOKEN = /(\/(?:share|attendee-invites|access)\/)[A-Za-z0-9_-]{8,}/g;

/** A URL or path with its credential segments replaced. */
export function redactPath(path: string): string {
  return path.replace(PATH_TOKEN, '$1[token]');
}

/** Free text can carry what a person typed or a provider echoed back: strip the obvious. */
const TEXT_RULES: [RegExp, string][] = [
  [/\bBearer\s+[\w.~+/-]+=*/gi, 'Bearer [token]'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]'],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]'],
  [/\b(otp|code|passcode|pin)(\W{0,3})\d{4,8}\b/gi, '$1$2[code]'],
  [/\b(?:\d[ -]?){12,18}\d\b/g, '[number]'],
  [/\+\d{1,3}[\s-]?\d[\d\s-]{6,}\d/g, '[number]'],
  [/\b\d{10,}\b/g, '[number]'],
  // Query strings carry one-use links and tokens.
  [/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1'],
  [PATH_TOKEN, '$1[token]'],
];

export function redactText(text: string): string {
  return TEXT_RULES.reduce((out, [re, to]) => out.replace(re, to), text);
}

/** Every string inside a value, redacted; keys and structure kept. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}

/** Minimal event shape: this file stays free of the native Sentry import so it is unit-testable. */
interface ScrubbableEvent {
  message?: string;
  user?: { id?: string | number } & Record<string, unknown>;
  request?: {
    url?: string;
    headers?: unknown;
    data?: unknown;
    cookies?: unknown;
    query_string?: unknown;
  };
  /** A performance event's name, often the request path. */
  transaction?: string;
  spans?: { description?: string; data?: unknown }[];
  tags?: unknown;
  extra?: unknown;
  exception?: { values?: { value?: string }[] };
  breadcrumbs?: { message?: string; data?: unknown }[];
}

/** Applied to every outgoing event: only the account id may remain of the user. */
export function scrubMobileEvent<T extends ScrubbableEvent>(event: T): T {
  if (event.user) event.user = event.user.id ? { id: String(event.user.id) } : undefined;
  if (typeof event.message === 'string') event.message = redactText(event.message);
  for (const ex of event.exception?.values ?? []) {
    if (typeof ex.value === 'string') ex.value = redactText(ex.value);
  }
  if (event.request) {
    if (event.request.headers) event.request.headers = scrub(event.request.headers);
    if (event.request.data) event.request.data = scrub(event.request.data);
    delete event.request.cookies;
    delete event.request.query_string;
    if (typeof event.request.url === 'string') event.request.url = redactText(event.request.url);
  }
  if (event.extra) event.extra = redactDeep(scrub(event.extra));
  if (typeof event.transaction === 'string') event.transaction = redactText(event.transaction);
  for (const span of event.spans ?? []) {
    if (typeof span.description === 'string') span.description = redactText(span.description);
    if (span.data) span.data = redactDeep(span.data);
  }
  if (event.tags) event.tags = redactDeep(event.tags);
  for (const crumb of event.breadcrumbs ?? []) scrubMobileBreadcrumb(crumb);
  return event;
}

export function scrubMobileBreadcrumb<T extends { message?: string; data?: unknown }>(crumb: T): T {
  if (typeof crumb.message === 'string') crumb.message = redactText(crumb.message);
  // data.url / data.urls of an http breadcrumb carry the request path.
  if (crumb.data) crumb.data = redactDeep(scrub(crumb.data));
  return crumb;
}
