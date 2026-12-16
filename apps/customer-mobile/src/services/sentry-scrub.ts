import { redactSecretKeys as scrub } from '@eticketsgo/shared-types';

/** Free text can carry what a person typed or a provider echoed back: strip the obvious. */
const TEXT_RULES: Array<[RegExp, string]> = [
  [/\bBearer\s+[\w.~+/-]+=*/gi, 'Bearer [token]'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]'],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]'],
  [/\b(otp|code|passcode|pin)(\W{0,3})\d{4,8}\b/gi, '$1$2[code]'],
  [/\b(?:\d[ -]?){12,18}\d\b/g, '[number]'],
  [/\+\d{1,3}[\s-]?\d[\d\s-]{6,}\d/g, '[number]'],
  [/\b\d{10,}\b/g, '[number]'],
  // Query strings carry one-use links and tokens.
  [/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1'],
];

export function redactText(text: string): string {
  return TEXT_RULES.reduce((out, [re, to]) => out.replace(re, to), text);
}

/** Minimal event shape: this file stays free of the native Sentry import so it is unit-testable. */
interface ScrubbableEvent {
  message?: string;
  user?: { id?: string | number } & Record<string, unknown>;
  request?: { headers?: unknown; data?: unknown; cookies?: unknown; query_string?: unknown };
  extra?: unknown;
  exception?: { values?: Array<{ value?: string }> };
  breadcrumbs?: Array<{ message?: string; data?: unknown }>;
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
  }
  if (event.extra) event.extra = scrub(event.extra);
  for (const crumb of event.breadcrumbs ?? []) scrubMobileBreadcrumb(crumb);
  return event;
}

export function scrubMobileBreadcrumb<T extends { message?: string; data?: unknown }>(crumb: T): T {
  if (typeof crumb.message === 'string') crumb.message = redactText(crumb.message);
  if (crumb.data) crumb.data = scrub(crumb.data);
  return crumb;
}
