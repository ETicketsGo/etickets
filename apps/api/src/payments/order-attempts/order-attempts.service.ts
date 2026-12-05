import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Prisma, ProviderOrderAttemptStatus, type ProviderOrderAttempt } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AppException, ErrorCodes } from '../../common/errors';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';

export type OrderAttempt = ProviderOrderAttempt;

/** What the caller must do next for this payment. */
export type Acquired =
  /** The payment already holds a live order: hand that one back. */
  | { kind: 'stored' }
  /** This caller owns a new attempt and must ask the provider, with `attempt.idempotencyKey`. */
  | { kind: 'fresh'; attempt: OrderAttempt }
  /**
   * An earlier attempt's outcome is unknown (UNCERTAIN), or its order was found but not yet
   * stored (LOCATED): reconcile it. NEVER create a new order.
   */
  | { kind: 'uncertain'; attempt: OrderAttempt };

export interface AcquireInput {
  paymentId: string;
  bookingId: string;
  /** The routed provider, when known before the call. */
  provider: string | null;
  /**
   * The order the payment holds and the caller considers still usable, or null. Asked again on
   * every look, because a request this one waited for may have just stored one.
   */
  liveOrderId: () => Promise<string | null>;
  /** How long one provider call may take, plus margin. After it, a silent caller is presumed gone. */
  leaseMs: number;
  /** How long to wait for another request's in-flight attempt before answering "try again". */
  waitMs: number;
  /** Request values a replay must repeat exactly. */
  requestExpiresAt?: Date | null;
  returnToApp?: boolean;
}

/** How often a request waiting on another request's attempt looks again. */
const POLL_MS = 250;

/**
 * The customer-facing answer whenever an order's outcome is not yet known.
 *
 * Distinct from PAYMENT_PROVIDER_UNAVAILABLE, which the storefront reads as "this platform cannot
 * take this currency at all" and answers by disabling Pay. Here Pay must stay available.
 */
export function setupUnconfirmed(bookingId: string): AppException {
  return new AppException(
    ErrorCodes.PAYMENT_SETUP_UNCONFIRMED,
    'We are still confirming your payment set-up with the payment provider. No payment window was opened, so no new payment has started. Please try again in a minute.',
    HttpStatus.SERVICE_UNAVAILABLE,
    { bookingId },
  );
}

/**
 * Whether a failed provider call may still have created the order: a timeout, no answer, a
 * provider 5xx / 429, or anything nobody normalized. A refusal the provider made BEFORE acting
 * (bad credentials, an invalid request, a decline) is a definite "nothing created".
 */
export function outcomeUnknown(err: unknown): boolean {
  if (!(err instanceof PaymentProviderError)) return !(err instanceof AppException);
  return (
    err.code === PaymentErrorCode.PROVIDER_TIMEOUT ||
    err.code === PaymentErrorCode.PROVIDER_UNAVAILABLE ||
    err.code === PaymentErrorCode.DUPLICATE ||
    err.code === PaymentErrorCode.UNKNOWN
  );
}

/**
 * ── ONE ORDER PER PAYMENT ATTEMPT, DECIDED BY THE DATABASE ──────────────────────────
 *
 * Every request to a provider to open an order is written down BEFORE it is sent
 * (`ProviderOrderAttempt`, unique per payment and attempt number). That one row is what makes
 * duplicate orders impossible rather than unlikely:
 *
 * - Two "pay" requests at once both try to write attempt N; the unique index lets exactly one
 *   through. The other waits for its answer. This holds across replicas and without Redis.
 * - A process that dies mid-call leaves its attempt IN_FLIGHT. When its lease runs out the
 *   attempt becomes UNCERTAIN - never "nothing happened".
 * - An UNCERTAIN attempt is resolved only by a provider answer that NAMES the order (Razorpay:
 *   the order listed under our receipt; Stripe: the same session replayed under the same
 *   idempotency key). An empty search is not an answer: Razorpay's receipt search was measured
 *   lagging 18.5 s on QA, and nothing bounds that lag. Until resolved, the buyer is told to try
 *   again in a minute and the worker keeps looking.
 * - A new attempt starts only after the last one provably created nothing (REJECTED), or its
 *   order was stored and is no longer usable (CREATED, closed or failed).
 */
@Injectable()
export class OrderAttemptsService {
  private readonly logger = new Logger(OrderAttemptsService.name);
  /** Overridable in tests. */
  protected sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  constructor(private readonly prisma: PrismaService) {}

  async acquire(input: AcquireInput): Promise<Acquired> {
    const deadline = Date.now() + input.waitMs;
    for (;;) {
      await this.expireLeases(input.paymentId);
      const last = await this.latest(input.paymentId);

      if (
        last?.status === ProviderOrderAttemptStatus.UNCERTAIN ||
        last?.status === ProviderOrderAttemptStatus.LOCATED
      ) {
        return { kind: 'uncertain', attempt: last };
      }
      if (last?.status === ProviderOrderAttemptStatus.IN_FLIGHT) {
        // Another request is asking the provider right now. Wait for its answer.
        if (Date.now() >= deadline) throw setupUnconfirmed(input.bookingId);
        await this.sleep(POLL_MS);
        continue;
      }
      if (last?.status === ProviderOrderAttemptStatus.CREATED) {
        const live = await input.liveOrderId();
        if (live && last.providerOrderId === live) return { kind: 'stored' };
      }
      // None yet, the last one created nothing, or its order is no longer usable: start one.
      const started = await this.start(input, (last?.attemptNo ?? 0) + 1);
      if (started) return { kind: 'fresh', attempt: started };
      // Lost the race to another request; look again.
    }
  }

  /**
   * The attempt this payment holds an UNCERTAIN answer for, if one was left by code that recorded
   * a lost answer in `payment.metadata` (before this table existed). Converted once, so a
   * deploy never forgets an outcome that was already unknown.
   */
  async adoptLegacyNote(
    paymentId: string,
    bookingId: string,
    provider: string,
    since: Date,
  ): Promise<void> {
    const any = await this.prisma.providerOrderAttempt.findFirst({ where: { paymentId } });
    if (any) return;
    await this.prisma.providerOrderAttempt
      .create({
        data: {
          paymentId,
          bookingId,
          provider,
          attemptNo: 1,
          idempotencyKey: `ord_${bookingId}_1`,
          status: ProviderOrderAttemptStatus.UNCERTAIN,
          leaseUntil: since,
          failureCode: 'LEGACY_NOTE',
          createdAt: since,
        },
      })
      .catch((err: unknown) => {
        if (!isUniqueViolation(err)) throw err;
      });
  }

  /**
   * The provider answered with an order: mark the attempt CREATED and store the order on the
   * payment in ONE transaction, so there is never an order the payment does not know about.
   * Accepts an attempt that has meanwhile been marked UNCERTAIN (its lease ran out while the call
   * was slow). Returns false when another path already resolved it to a different order.
   */
  async resolveCreated(
    attempt: Pick<OrderAttempt, 'id'>,
    orderId: string,
    provider: string | null,
    storeOnPayment: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const moved = await tx.providerOrderAttempt.updateMany({
        where: {
          id: attempt.id,
          status: {
            in: [
              ProviderOrderAttemptStatus.IN_FLIGHT,
              ProviderOrderAttemptStatus.UNCERTAIN,
              ProviderOrderAttemptStatus.LOCATED,
            ],
          },
        },
        data: {
          status: ProviderOrderAttemptStatus.CREATED,
          providerOrderId: orderId,
          ...(provider ? { provider } : {}),
          resolvedAt: new Date(),
        },
      });
      if (moved.count === 0) {
        const now = await tx.providerOrderAttempt.findUnique({ where: { id: attempt.id } });
        if (now?.status !== ProviderOrderAttemptStatus.CREATED || now.providerOrderId !== orderId) {
          return false;
        }
      }
      await storeOnPayment(tx);
      return true;
    });
  }

  /** The provider refused before acting: provably nothing was created. */
  async markRejected(attempt: Pick<OrderAttempt, 'id'>, code: string): Promise<void> {
    await this.prisma.providerOrderAttempt.updateMany({
      where: {
        id: attempt.id,
        status: {
          in: [ProviderOrderAttemptStatus.IN_FLIGHT, ProviderOrderAttemptStatus.UNCERTAIN],
        },
      },
      data: {
        status: ProviderOrderAttemptStatus.REJECTED,
        failureCode: code,
        resolvedAt: new Date(),
      },
    });
  }

  /** No answer: the order may exist. Never throws - the caller is already failing. */
  async markUncertain(attempt: Pick<OrderAttempt, 'id'>, code: string): Promise<void> {
    try {
      await this.prisma.providerOrderAttempt.updateMany({
        where: { id: attempt.id, status: ProviderOrderAttemptStatus.IN_FLIGHT },
        data: { status: ProviderOrderAttemptStatus.UNCERTAIN, failureCode: code },
      });
    } catch (err) {
      // Not lost: the lease runs out and the attempt becomes UNCERTAIN on the next look.
      this.logger.warn(
        `order attempt outcome unknown, lease will mark it attempt=${attempt.id}: ${
          err instanceof Error ? err.name : 'error'
        }`,
      );
    }
  }

  /** The provider was asked about an UNCERTAIN attempt and did not name an order (yet). */
  async noteChecked(attempt: Pick<OrderAttempt, 'id'>): Promise<void> {
    await this.prisma.providerOrderAttempt
      .update({
        where: { id: attempt.id },
        data: { checkCount: { increment: 1 }, lastCheckedAt: new Date() },
      })
      .catch(() => undefined);
  }

  /**
   * The provider has named the order an UNCERTAIN attempt made. Recorded on the attempt only:
   * storing it on the payment needs the booking's money split, which the buyer's next "pay"
   * supplies. Until then the attempt still blocks new ones.
   */
  async markLocated(attempt: Pick<OrderAttempt, 'id'>, orderId: string): Promise<boolean> {
    const r = await this.prisma.providerOrderAttempt.updateMany({
      where: { id: attempt.id, status: ProviderOrderAttemptStatus.UNCERTAIN },
      data: {
        status: ProviderOrderAttemptStatus.LOCATED,
        providerOrderId: orderId,
        checkCount: { increment: 1 },
        lastCheckedAt: new Date(),
      },
    });
    return r.count === 1;
  }

  /** Orders this payment's OTHER attempts already account for (never adopted twice). */
  async knownOrderIds(paymentId: string): Promise<Set<string>> {
    const rows = await this.prisma.providerOrderAttempt.findMany({
      where: { paymentId, providerOrderId: { not: null } },
      select: { providerOrderId: true },
    });
    return new Set(rows.map((r) => r.providerOrderId as string));
  }

  /** IN_FLIGHT attempts whose caller has been silent past its lease become UNCERTAIN. */
  async expireLeases(paymentId?: string): Promise<number> {
    const r = await this.prisma.providerOrderAttempt.updateMany({
      where: {
        ...(paymentId ? { paymentId } : {}),
        status: ProviderOrderAttemptStatus.IN_FLIGHT,
        leaseUntil: { lt: new Date() },
      },
      data: { status: ProviderOrderAttemptStatus.UNCERTAIN, failureCode: 'LEASE_EXPIRED' },
    });
    return r.count;
  }

  private latest(paymentId: string): Promise<OrderAttempt | null> {
    return this.prisma.providerOrderAttempt.findFirst({
      where: { paymentId },
      orderBy: { attemptNo: 'desc' },
    });
  }

  /** Write attempt `attemptNo` ahead of the call, or null when another request wrote it first. */
  private async start(input: AcquireInput, attemptNo: number): Promise<OrderAttempt | null> {
    try {
      return await this.prisma.providerOrderAttempt.create({
        data: {
          paymentId: input.paymentId,
          bookingId: input.bookingId,
          provider: input.provider,
          attemptNo,
          idempotencyKey: `ord_${input.bookingId}_${attemptNo}`,
          status: ProviderOrderAttemptStatus.IN_FLIGHT,
          leaseUntil: new Date(Date.now() + input.leaseMs),
          requestExpiresAt: input.requestExpiresAt ?? null,
          returnToApp: input.returnToApp === true,
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') ||
    (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002')
  );
}
