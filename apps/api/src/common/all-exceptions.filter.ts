import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ErrorCodes } from './errors';
import { captureException } from '../observability/sentry';
import { PaymentProviderError, PaymentErrorCode } from '../payments/domain/payment-errors';
import { safeRequestPath } from './request-path';
import { isPersonalKey } from '../payments/webhooks/payload-redaction';
import { serverErrorLine } from './error-log-line';

/** Where the structured line goes. A seam for the spec; stderr in every real process. */
export type ErrorLineSink = (line: string) => void;
const stderrSink: ErrorLineSink = (line) => {
  process.stderr.write(`${line}
`);
};

interface ErrorEnvelope {
  code: string;
  message: string;
  details: Record<string, unknown>;
  correlationId: string;
}

/** Renders every thrown error into the standard ETicketsGo error envelope. */
/**
 * What was actually thrown, in a form somebody can act on.
 *
 * ── THE BUG THIS FIXES ─────────────────────────────────────────────────────────────
 * This used to be `exception instanceof Error ? exception.stack : String(exception)`, and a
 * value that is not an Error stringifies to `[object Object]`. That is exactly what payment SDKs
 * throw: Razorpay rejects with a plain `{statusCode, error: {code, description}}`, so every
 * gateway failure logged six useless characters.
 *
 * The cost was not theoretical. A 500 on the QA payment endpoint, and a production API that
 * crash-looped on boot, were both diagnosed by reading the request body back rather than the log
 * - the log said `[object Object]` each time. An API that cannot say why it failed is one nobody
 * can operate.
 *
 * ── WHY THE REDACTION ──────────────────────────────────────────────────────────────
 * Serialising an unknown object means serialising whatever it carries, and a provider error can
 * hold the request that produced it. Anything whose key looks like a credential is replaced
 * before it reaches a log line that ships to a log service.
 */
const SENSITIVE =
  /key|secret|token|password|authorization|signature|cvv|card|cookie|recovery|totp|qr_?svg/i;
/**
 * Personal data, which is not a credential but must not ship to a log service either: a
 * provider error can echo the buyer's email, phone, UPI address or the OTP that was sent.
 * Field names only, so an error `code` or a `reason` still reads normally.
 */
const PERSONAL =
  /otp|passcode|email|phone|mobile|contact|vpa|upi|holder|buyer|full_?name|first_?name|last_?name/i;
const hidden = (k: string) => SENSITIVE.test(k) || PERSONAL.test(k) || isPersonalKey(k);

function redact(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 4) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, 40)
      .map(([k, v]) => [k, hidden(k) ? '[redacted]' : redact(v, depth + 1)]),
  );
}

export function describeThrown(exception: unknown): string {
  // An Error's stack already carries its message, and is what a reader wants first.
  if (exception instanceof Error)
    return exception.stack ?? `${exception.name}: ${exception.message}`;
  try {
    const json = JSON.stringify(redact(exception));
    /*
      `JSON.stringify(undefined)` returns undefined, not a string, and the logger prints that as a
      blank line - which is how the first version of this fix reported a real 500: better than
      `[object Object]`, and still nothing to act on. Something DID throw undefined, so the SHAPE
      of the value has to be reported even when it carries no content.
    */
    return json ?? `threw ${exception === undefined ? 'undefined' : typeof exception}`;
  } catch {
    // Circular, or something that refuses to serialise. Say what it was rather than nothing.
    return `unserialisable ${Object.prototype.toString.call(exception)}`;
  }
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exception');

  /*
    A field, not a constructor parameter: the filter is registered with `useClass`, and Nest would
    try to inject a function-typed parameter and refuse to boot. The spec replaces it.
  */
  sink: ErrorLineSink = stderrSink;

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { correlationId?: string }>();
    const correlationId = req.correlationId ?? 'unknown';

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: ErrorEnvelope = {
      code: ErrorCodes.INTERNAL,
      message: 'Something went wrong.',
      details: {},
      correlationId,
    };

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();
      if (typeof response === 'string') {
        body = {
          ...body,
          code: mapStatusToCode(status),
          /*
            The rate limiter throws with the text "ThrottlerException: Too Many Requests",
            which named a class to somebody who had only pressed a button too often.
          */
          message:
            status === HttpStatus.TOO_MANY_REQUESTS
              ? 'Too many attempts. Wait a little while and try again.'
              : response,
        };
      } else if (typeof response === 'object' && response !== null) {
        const r = response as Record<string, unknown>;
        body = {
          code: (r.code as string) ?? mapStatusToCode(status),
          message:
            (r.message as string) ??
            (Array.isArray(r.message) ? (r.message as string[]).join(', ') : 'Request failed.'),
          details: (r.details as Record<string, unknown>) ?? {},
          correlationId,
        };
      }
    } else if (exception instanceof PaymentProviderError) {
      // Classify normalized payment failures instead of letting them fall through
      // to an opaque 500 (which also mis-pages Sentry for ordinary card declines).
      const mapped = mapPaymentError(exception);
      status = mapped.status;
      body = {
        code: mapped.code,
        message: mapped.message,
        details: { provider: exception.provider, reason: exception.code },
        correlationId,
      };
    }

    // Query string dropped and webhook credential segments redacted, by the same
    // helper the request interceptor uses. See `request-path.ts`.
    const path = safeRequestPath(req);
    if (status >= 500) {
      const area = requestArea(path);
      /*
        The human line, WITHOUT a second argument. Passing `describeThrown(exception)` there made
        Nest write it to stderr as a separate multi-line chunk, and on the 2026-12-04 payment 500
        the log service kept only an empty line of it. Everything that chunk carried is now in
        the single JSON line below, redacted, so nothing depends on a multi-line write surviving.
      */
      this.logger.error(`[${correlationId}] ${req.method} ${path} -> ${status}`);
      try {
        this.sink(
          serverErrorLine({ correlationId, method: req.method, path, status, area }, exception),
        );
      } catch {
        // A log line must never turn an error response into a crashed request.
      }
      // Report only unexpected server errors to Sentry (no-op unless SENTRY_DSN
      // is set). Expected 4xx AppExceptions are filtered out above by status.
      captureException(exception, {
        correlationId,
        method: req.method,
        // The redacted path, not the raw one: this leaves the estate entirely.
        path,
        // Which money path failed, so alert rules can page on checkout and payments alone.
        area,
        status: String(status),
        ...(exception instanceof PaymentProviderError
          ? { provider: exception.provider, provider_reason: exception.code }
          : {}),
      });
    } else {
      this.logger.warn(`[${correlationId}] ${req.method} ${path} -> ${status} ${body.code}`);
    }

    res.status(status).json(body);
  }
}

/**
 * The product area of a request path, for grouping and alert routing in Sentry. Checked most
 * specific first; anything else is `other`. Paths arrive already redacted and without a query.
 */
export function requestArea(path: string): string {
  const p = path.replace(/^\/api(\/v\d+)?/, '');
  if (/^\/payments\/webhooks\//.test(p)) return 'payments.webhook';
  if (/^\/(refunds|bookings\/[^/]+\/refund)/.test(p) || /\/refunds?(\/|$)/.test(p))
    return 'refunds';
  if (/^\/payments\//.test(p)) return 'payments';
  if (/^\/(bookings|checkout|holds)(\/|$)/.test(p)) return 'checkout';
  if (/^\/(payouts|admin\/payouts|settlements)(\/|$)/.test(p)) return 'payouts';
  if (/^\/auth(\/|$)/.test(p)) return 'auth';
  if (/^\/admin(\/|$)/.test(p)) return 'admin';
  return 'other';
}

/** Maps a normalized payment error to an HTTP status + safe client envelope. */
function mapPaymentError(e: PaymentProviderError): {
  status: HttpStatus;
  code: string;
  message: string;
} {
  switch (e.code) {
    case PaymentErrorCode.CARD_DECLINED:
      return {
        status: HttpStatus.PAYMENT_REQUIRED,
        code: 'PAYMENT_DECLINED',
        message: 'Your card was declined.',
      };
    case PaymentErrorCode.INSUFFICIENT_FUNDS:
      return {
        status: HttpStatus.PAYMENT_REQUIRED,
        code: 'PAYMENT_INSUFFICIENT_FUNDS',
        message: 'Insufficient funds.',
      };
    case PaymentErrorCode.INVALID_REQUEST:
    case PaymentErrorCode.UNSUPPORTED:
    case PaymentErrorCode.WEBHOOK_INVALID:
      return {
        status: HttpStatus.BAD_REQUEST,
        code: 'PAYMENT_INVALID_REQUEST',
        message: 'The payment request was invalid.',
      };
    case PaymentErrorCode.DUPLICATE:
      return {
        status: HttpStatus.CONFLICT,
        code: 'PAYMENT_DUPLICATE',
        message: 'Duplicate payment request.',
      };
    case PaymentErrorCode.PROVIDER_TIMEOUT:
      // The provider may still act on what we sent; a retry reuses it rather than duplicating.
      return {
        status: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
        message:
          'The payment provider is taking too long to respond. Please try again in a minute.',
      };
    case PaymentErrorCode.PROVIDER_UNAVAILABLE:
    case PaymentErrorCode.AUTHENTICATION_FAILED:
      return {
        status: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
        message: 'The payment provider is temporarily unavailable. Please try again.',
      };
    default:
      return {
        status: HttpStatus.BAD_GATEWAY,
        code: 'PAYMENT_ERROR',
        message: 'Payment could not be processed.',
      };
  }
}

function mapStatusToCode(status: number): string {
  switch (status) {
    case HttpStatus.UNAUTHORIZED:
      return ErrorCodes.UNAUTHORIZED;
    case HttpStatus.FORBIDDEN:
      return ErrorCodes.FORBIDDEN;
    case HttpStatus.NOT_FOUND:
      return ErrorCodes.NOT_FOUND;
    case HttpStatus.CONFLICT:
      return ErrorCodes.CONFLICT;
    case HttpStatus.BAD_REQUEST:
      return ErrorCodes.VALIDATION_FAILED;
    // Was unmapped, so a throttled request reported INTERNAL — a server fault, to a client that
    // had merely been told to slow down.
    case HttpStatus.TOO_MANY_REQUESTS:
      return ErrorCodes.RATE_LIMITED;
    // An upload over its size cap (multer) answered INTERNAL, which reads as a server fault.
    case HttpStatus.PAYLOAD_TOO_LARGE:
      return ErrorCodes.PAYLOAD_TOO_LARGE;
    default:
      return ErrorCodes.INTERNAL;
  }
}

/** Exposed for the spec: the log line a 500 produces is the thing under test. */
export const __testing = { describeThrown };
