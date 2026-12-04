import { redactText } from '../observability/sentry';
import { isPersonalKey } from '../payments/webhooks/payload-redaction';

/**
 * One self-sufficient, single-line JSON record for a server error.
 *
 * ── THE LOG THAT SAID NOTHING ────────────────────────────────────────────────────────
 * A 500 on the payment endpoint left exactly two log entries: the filter's human line
 * (`[corr] POST /api/bookings/<id>/pay -> 500`) and one EMPTY error line. The thrown value's
 * description is handed to Nest's logger as a second argument, and through `new Logger(ctx)` any
 * string in that slot is written to stderr as a SEPARATE, usually multi-line write (a stack). What
 * the log service keeps of a multi-line write is not something this process controls, and on that
 * day it kept nothing. With no Sentry DSN on that environment, the cause was unrecoverable.
 *
 * So every 5xx now also writes ONE line of JSON, carrying everything needed to start on it:
 * correlation id, method, redacted path, status, area, error name, error code, a redacted message
 * and the stack collapsed into the same line (JSON escapes the newlines). A log service that
 * keeps single lines - Railway parses a JSON line into searchable attributes - keeps all of it.
 *
 * ── WHAT IT NEVER CONTAINS ───────────────────────────────────────────────────────────
 * Credentials, tokens, card data, emails, phones, OTPs, UPI ids or names. Object values are
 * redacted by KEY (the same lists as `describeThrown`), and every string that reaches the line -
 * message, stack, codes - goes through the Sentry text scrubber plus a `key: value` scrubber for
 * prose that echoes a field (Prisma's invocation errors print the arguments they were given).
 */

export const MESSAGE_LIMIT = 500;
export const STACK_LIMIT = 4096;

const SENSITIVE_KEY = /key|secret|token|password|authorization|signature|cvv|card|cookie/i;
const PERSONAL_KEY =
  /otp|passcode|email|phone|mobile|contact|vpa|upi|holder|buyer|full_?name|first_?name|last_?name|^name$/i;
const hiddenKey = (k: string) => SENSITIVE_KEY.test(k) || PERSONAL_KEY.test(k) || isPersonalKey(k);

/*
  `buyerName: "Asha K"`, `"email":"a@b.c"`, `key_secret=abc`: a field name that is sensitive,
  followed by `:` or `=` and a value. The value is replaced whatever it looks like, because a name
  has no pattern a text scrubber could recognise.
*/
const KEYED_VALUE =
  /(["']?)([A-Za-z_][\w-]*?(?:key|secret|token|password|authorization|signature|cvv|card|cookie|otp|passcode|email|phone|mobile|contact|vpa|upi|holder|buyer|name)[\w-]*)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,})\]]+)/gi;

/** Free text with personal data and credentials removed. Never throws. */
export function scrubText(text: string): string {
  try {
    return redactText(text.replace(KEYED_VALUE, '$1$2$1$3[redacted]'));
  } catch {
    return '[unredactable text]';
  }
}

function redactObject(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 4) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redactObject(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, 40)
      .map(([k, v]) => [k, hiddenKey(k) ? '[redacted]' : redactObject(v, depth + 1)]),
  );
}

function cap(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}...[+${text.length - limit}]` : text;
}

function stringField(obj: unknown, key: string): string | undefined {
  if (obj === null || typeof obj !== 'object') return undefined;
  const v = (obj as Record<string, unknown>)[key];
  return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
}

/**
 * The code a reader searches for: a Prisma code (P2002), a normalized payment code
 * (PROVIDER_UNAVAILABLE), a Node system code (ECONNRESET), or a provider's own code
 * (Razorpay's `{statusCode, error: {code}}`). Codes are identifiers, scrubbed anyway.
 */
export function errorCode(thrown: unknown): string | undefined {
  const direct = stringField(thrown, 'code') ?? stringField(thrown, 'errorCode');
  if (direct) return scrubText(direct).slice(0, 80);
  const nested = (thrown as { error?: unknown } | null | undefined)?.error;
  const provider = stringField(nested, 'code');
  const status = stringField(thrown, 'statusCode');
  if (provider || status)
    return scrubText([provider, status && `HTTP_${status}`].filter(Boolean).join(' ')).slice(0, 80);
  return undefined;
}

export interface ThrownSummary {
  errorName: string;
  errorCode?: string;
  message: string;
  stack?: string;
  provider?: string;
  cause?: { errorName: string; errorCode?: string; message: string };
}

/** Name, code, redacted message and collapsed stack of whatever was thrown. Never throws. */
export function summarizeThrown(thrown: unknown, depth = 0): ThrownSummary {
  try {
    if (thrown instanceof Error) {
      const name = thrown.name || thrown.constructor?.name || 'Error';
      // A Prisma message starts with a newline ("\nInvalid `prisma.x.y()` invocation:") and
      // carries blank lines; collapse whitespace so the first 500 characters are content.
      const message = cap(
        scrubText(
          String(thrown.message ?? '')
            .replace(/\s+/g, ' ')
            .trim(),
        ),
        MESSAGE_LIMIT,
      );
      const rawStack = typeof thrown.stack === 'string' ? thrown.stack.trim() : '';
      const summary: ThrownSummary = {
        errorName: scrubText(name).slice(0, 80),
        errorCode: errorCode(thrown),
        message: message || '(empty message)',
        ...(rawStack ? { stack: cap(scrubText(rawStack), STACK_LIMIT) } : {}),
      };
      const provider = stringField(thrown, 'provider');
      if (provider) summary.provider = scrubText(provider).slice(0, 40);
      const cause =
        (thrown as { causeError?: unknown; cause?: unknown }).causeError ??
        (thrown as { cause?: unknown }).cause;
      if (cause !== undefined && depth < 1) {
        const c = summarizeThrown(cause, depth + 1);
        summary.cause = {
          errorName: c.errorName,
          ...(c.errorCode ? { errorCode: c.errorCode } : {}),
          message: cap(c.message, 200),
        };
      }
      return summary;
    }
    if (thrown === undefined || thrown === null) {
      return { errorName: `thrown ${String(thrown)}`, message: '(nothing was thrown with it)' };
    }
    if (typeof thrown !== 'object') {
      return {
        errorName: `thrown ${typeof thrown}`,
        message: cap(scrubText(String(thrown)), MESSAGE_LIMIT),
      };
    }
    let json: string;
    try {
      json = JSON.stringify(redactObject(thrown)) ?? '';
    } catch {
      json = `unserialisable ${Object.prototype.toString.call(thrown)}`;
    }
    const ctor = (thrown as { constructor?: { name?: string } }).constructor?.name;
    return {
      errorName: `thrown ${ctor && ctor !== 'Object' ? ctor : 'object'}`,
      errorCode: errorCode(thrown),
      message: cap(scrubText(json), MESSAGE_LIMIT),
    };
  } catch {
    return { errorName: 'unknown', message: '(the thrown value could not be described)' };
  }
}

export interface ServerErrorContext {
  correlationId: string;
  method: string;
  /** Already redacted (`safeRequestPath`). */
  path: string;
  status: number;
  area: string;
}

/**
 * The single-line JSON record for one 5xx. `level` and `message` are the two keys Railway reads
 * as the entry's severity and text; everything else becomes a searchable attribute.
 */
export function serverErrorLine(ctx: ServerErrorContext, thrown: unknown): string {
  const s = summarizeThrown(thrown);
  const record = {
    level: 'error',
    message: `http ${ctx.status} ${ctx.method} ${ctx.path} ${s.errorName}${s.errorCode ? ` ${s.errorCode}` : ''}`,
    event: 'http_server_error',
    correlationId: String(ctx.correlationId).slice(0, 128),
    method: ctx.method,
    path: ctx.path,
    status: ctx.status,
    area: ctx.area,
    errorName: s.errorName,
    ...(s.errorCode ? { errorCode: s.errorCode } : {}),
    ...(s.provider ? { provider: s.provider } : {}),
    errorMessage: s.message,
    ...(s.cause ? { cause: s.cause } : {}),
    stack: s.stack ?? '(no stack)',
  };
  // JSON.stringify escapes every newline, so this is one line whatever the error held.
  return JSON.stringify(record);
}
