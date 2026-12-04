import type { Logger } from '@nestjs/common';
import { currentRequest } from '../../common/request-context';
import { errorCode, scrubText } from '../../common/error-log-line';
import { PaymentProviderError } from '../domain/payment-errors';
import { providerErrorOutcome } from './provider-timeouts';

/**
 * One line, in JSON, when a call to a payment provider fails.
 *
 * Before this, a failed "create the order" left no trace of its own: the exception filter's line
 * said a request returned 500 and nothing said which provider was asked, for what, how long it
 * took or what the provider answered. The line carries the request's correlation id (from the
 * request context the correlation middleware opens), so it joins the filter's line for the same
 * request.
 *
 * Identifiers, timings and codes only. No request or response body, no buyer data: the
 * provider's own code is kept, its free-text description is not.
 */
export interface ProviderCallFailure {
  provider: string;
  /** What was asked: `createOrder`, `createPayment`, ... */
  operation: string;
  startedAt: number;
  error: unknown;
  /** A cuid; identifies a booking, never a person. */
  bookingId?: string;
  /** The attempt number, when the caller retries. */
  attempt?: number;
}

export function providerFailureLine(f: ProviderCallFailure, now: number = Date.now()): string {
  const normalized = f.error instanceof PaymentProviderError ? f.error : null;
  const cause = normalized ? normalized.causeError : f.error;
  const providerCode = cause === undefined ? undefined : errorCode(cause);
  const errorName =
    cause instanceof Error
      ? cause.name
      : cause === undefined || cause === null
        ? String(cause)
        : typeof cause;
  return JSON.stringify({
    event: 'payment_provider_call_failed',
    correlationId: currentRequest()?.correlationId ?? null,
    provider: scrubText(f.provider).slice(0, 40),
    operation: f.operation,
    ...(f.bookingId ? { bookingId: f.bookingId } : {}),
    ...(f.attempt !== undefined ? { attempt: f.attempt } : {}),
    durationMs: Math.max(0, now - f.startedAt),
    // timeout | connection | http_<status> | error: codes and statuses only, never a body.
    outcome: providerErrorOutcome(f.error),
    // The normalized code, or UNNORMALIZED: an adapter let a raw SDK error through.
    errorCode: normalized ? normalized.code : 'UNNORMALIZED',
    ...(providerCode ? { providerCode } : {}),
    errorName: scrubText(errorName).slice(0, 80),
  });
}

/** Write the failure line. Never throws: logging must not change what the caller sees. */
export function logProviderFailure(logger: Pick<Logger, 'error'>, f: ProviderCallFailure): void {
  try {
    logger.error(providerFailureLine(f));
  } catch {
    // Nothing: the caller is already handling a failure.
  }
}
