import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';

/**
 * How long a call to Razorpay or Stripe may take before we stop waiting for it.
 *
 * ── WHY THREE BOUNDS ────────────────────────────────────────────────────────────────
 * Razorpay's SDK builds its axios client with NO timeout: a provider that accepted the
 * connection and then said nothing held the buyer's "Pay" request open until the platform's
 * proxy gave up, with the seats still held. Stripe's SDK defaults to 80 s per attempt and two
 * network retries. Neither is a bound a buyer can wait through.
 *
 *   ORDER  creating the thing a buyer pays (a Razorpay order, a Stripe Checkout Session). A
 *          buyer is waiting on the request, so it is short.
 *   READ   lookups that move no money (payment, order, refund lists, accounts, links).
 *   MONEY  calls that move money (refunds, transfers, reversals). Longer, because giving up
 *          early only turns an answer into an "unknown" that reconciliation has to settle.
 *
 * All three are optional configuration with safe defaults. A value that is missing, not a
 * whole number, or outside 1 ms..120 s is ignored in favour of the default, so a typo cannot
 * remove the bound. A tiny ORDER value is the QA lever for provoking a timeout on purpose.
 */
export interface ProviderTimeouts {
  orderMs: number;
  readMs: number;
  moneyMs: number;
  /**
   * Stripe's own retries of a READ or MONEY call (0..3). Safe because the Stripe SDK sends one
   * idempotency key across its retries of a request (ours when we give one). Order creation is
   * never retried by the SDK: the orchestrator retries it under the same key instead, inside
   * its own time limit.
   */
  stripeMaxNetworkRetries: number;
}

export const PROVIDER_TIMEOUT_DEFAULTS: Readonly<ProviderTimeouts> = Object.freeze({
  orderMs: 10_000,
  readMs: 10_000,
  moneyMs: 30_000,
  stripeMaxNetworkRetries: 1,
});

export const PROVIDER_TIMEOUT_VARIABLES = {
  orderMs: 'PAYMENT_PROVIDER_ORDER_TIMEOUT_MS',
  readMs: 'PAYMENT_PROVIDER_READ_TIMEOUT_MS',
  moneyMs: 'PAYMENT_PROVIDER_MONEY_TIMEOUT_MS',
  stripeMaxNetworkRetries: 'STRIPE_MAX_NETWORK_RETRIES',
} as const;

const MAX_TIMEOUT_MS = 120_000;

/**
 * How long past the SDK's own timeout the hard ceiling waits. The SDK's timer should always
 * fire first and report a clean timeout; the ceiling is for the SDK that never settles at all.
 */
export const CEILING_GRACE_MS = 1_000;

function wholeNumber(raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** The bounds for this process, from configuration, defaults where unset or unusable. */
export function providerTimeouts(config: {
  get<T = unknown>(key: string): T | undefined;
}): ProviderTimeouts {
  const d = PROVIDER_TIMEOUT_DEFAULTS;
  const v = PROVIDER_TIMEOUT_VARIABLES;
  return {
    orderMs: wholeNumber(config.get(v.orderMs), 1, MAX_TIMEOUT_MS, d.orderMs),
    readMs: wholeNumber(config.get(v.readMs), 1, MAX_TIMEOUT_MS, d.readMs),
    moneyMs: wholeNumber(config.get(v.moneyMs), 1, MAX_TIMEOUT_MS, d.moneyMs),
    stripeMaxNetworkRetries: wholeNumber(
      config.get(v.stripeMaxNetworkRetries),
      0,
      3,
      d.stripeMaxNetworkRetries,
    ),
  };
}

/**
 * A hard ceiling on a provider call, for when the SDK's own timeout cannot be trusted to fire
 * (a stalled body read, a retry loop, an SDK that never settles its promise).
 *
 * It stops the WAITING, not the request: the request may still reach the provider and act. So
 * the error it throws is PROVIDER_TIMEOUT, which every caller already reads as "outcome
 * unknown", never as "nothing happened".
 */
export function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ceiling = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  // A rejection that arrives after the ceiling has fired must not become an unhandled one.
  work.catch(() => undefined);
  return Promise.race([work, ceiling]).finally(() => clearTimeout(timer));
}

/** The error the ceiling throws: a timeout, with an outcome nobody may assume. */
export function ceilingTimeout(
  provider: string,
  operation: string,
  ms: number,
): PaymentProviderError {
  return new PaymentProviderError(
    PaymentErrorCode.PROVIDER_TIMEOUT,
    `${provider} did not answer ${operation} within ${ms}ms.`,
    provider,
  );
}

/** Node / axios error codes that mean the socket never produced an answer. */
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT']);
const CONNECTION_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_NETWORK',
  'UND_ERR_SOCKET',
]);

/** Razorpay no-answer codes written by our axios interceptor (see razorpay-payment.provider). */
export const RAZORPAY_NO_ANSWER = {
  timeout: 'ETG_NO_ANSWER_TIMEOUT',
  connection: 'ETG_NO_ANSWER_CONNECTION',
} as const;

/**
 * What kind of failure a provider call ended in, for the log line: `timeout`, `connection`
 * (no answer at all), `http_<status>` (the provider answered), or `error` (anything else).
 * Reads codes and statuses only; never a message body.
 */
export function providerErrorOutcome(err: unknown): string {
  const seen = new Set<unknown>();
  let current: unknown = err;
  let fallback = 'error';
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (
      current instanceof PaymentProviderError &&
      current.code === PaymentErrorCode.PROVIDER_TIMEOUT
    ) {
      return 'timeout';
    }
    const e = current as {
      statusCode?: unknown;
      status?: unknown;
      code?: unknown;
      type?: unknown;
      message?: unknown;
      error?: { code?: unknown };
      response?: { status?: unknown };
    };
    const nestedCode = typeof e.error?.code === 'string' ? e.error.code : undefined;
    if (nestedCode === RAZORPAY_NO_ANSWER.timeout) return 'timeout';
    if (nestedCode === RAZORPAY_NO_ANSWER.connection) return 'connection';
    if (e.type === 'StripeConnectionError') {
      return typeof e.message === 'string' && /timeout/i.test(e.message) ? 'timeout' : 'connection';
    }
    const status =
      typeof e.statusCode === 'number'
        ? e.statusCode
        : typeof e.response?.status === 'number'
          ? e.response.status
          : null;
    if (status !== null) return `http_${status}`;
    if (typeof e.code === 'string' && TIMEOUT_CODES.has(e.code)) return 'timeout';
    if (typeof e.code === 'string' && CONNECTION_CODES.has(e.code)) return 'connection';
    if (
      current instanceof PaymentProviderError &&
      current.code === PaymentErrorCode.PROVIDER_UNAVAILABLE
    ) {
      fallback = 'connection';
    }
    current =
      current instanceof PaymentProviderError
        ? current.causeError
        : (current as { cause?: unknown }).cause;
  }
  return fallback;
}

/** True for a timeout / no-answer code an axios error carries. */
export function isTimeoutCode(code: unknown): boolean {
  return typeof code === 'string' && TIMEOUT_CODES.has(code);
}
