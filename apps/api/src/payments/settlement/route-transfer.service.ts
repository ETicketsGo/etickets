import { Injectable, Logger } from '@nestjs/common';
import type { RouteTransferStatus, SettlementStatus } from '@prisma/client';
import { NotificationType, PaymentStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { NotificationService } from '../../notifications/notification.service';
import { staffHolding } from '../../notifications/admin-audience.service';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import { redactProviderError } from '../provider/reversal-outcome';
import type {
  ReversalOutcome,
  TransferInput,
  TransferOutcome,
} from '../provider/payment-provider.interface';
import { TRANSFER_FAILURE_AUDIENCE } from './settlement-audience';

/** The Route surface of the Razorpay adapter this service needs. Checked at runtime. */
interface RouteAdapter {
  createHeldPaymentTransfer(input: {
    paymentRef: string;
    linkedAccountId: string;
    amountMinor: number;
    currency: string;
    notes?: Record<string, string>;
  }): Promise<
    { kind: 'ACCEPTED'; transferId: string; raw: unknown } | { kind: 'INDETERMINATE'; raw: unknown }
  >;
  setRouteTransferHold(
    transferId: string,
    onHold: boolean,
  ): Promise<{ kind: 'CONFIRMED'; raw: unknown } | { kind: 'INDETERMINATE'; raw: unknown }>;
  getRouteTransfer(transferId: string): Promise<{
    status: string | null;
    settlementStatus: string | null;
    onHold: boolean | null;
    amountMinor: number | null;
    amountReversedMinor: number | null;
  }>;
  reverseTransfer(input: {
    transferId: string;
    amountMinor?: number;
    idempotencyKey: string;
  }): Promise<ReversalOutcome>;
  /** Direct transfer from the platform balance (POST /v1/transfers). Optional on the adapter. */
  createTransfer?(input: TransferInput): Promise<TransferOutcome>;
}

const CAPTURED = [
  PaymentStatus.SUCCEEDED,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
];
/** Razorpay's documented minimum transfer amount (paise). */
const MIN_TRANSFER_MINOR = 100;
/** Rows that record a payment's share but carry no Razorpay transfer. */
const NO_TRANSFER: RouteTransferStatus[] = ['NOT_HELD', 'TOO_SMALL'];
/**
 * The one direct transfer per settlement that pays the shares too small to hold. Recorded as a
 * SettlementTransferAttempt under this key: a lost answer leaves it UNKNOWN, which blocks every
 * later payout of the settlement until an operator settles it with Razorpay (never resent).
 */
export const topUpKey = (settlementId: string) => `route_topup_${settlementId}`;

/** Thrown inside the claim transaction when a carried amount moved under us; rolls it back. */
class CarryMoved extends Error {}

/**
 * The organizer's amounts still carried from OTHER released Route settlements to the same
 * linked account and currency: what the next below-minimum transfer adds on top.
 */
export function carriedForOrganizer(
  s: { organizationId: string; currency: string; connectedAccountId: string | null },
  excludeSettlementId: string,
) {
  return {
    id: { not: excludeSettlementId },
    organizationId: s.organizationId,
    provider: 'razorpay',
    currency: s.currency,
    payoutMode: 'AUTOMATIC' as const,
    connectedAccountId: s.connectedAccountId,
    status: { in: ['TRANSFERRED', 'PARTIALLY_REFUNDED', 'REVERSED'] as SettlementStatus[] },
    owedBelowMinimumMinor: { gt: 0 },
    carryPaidByAttemptId: null,
  };
}

export type RouteReleaseResult =
  | { kind: 'RELEASED'; releasedMinor: number; transferredMinor: number }
  | { kind: 'NOT_READY'; message: string }
  | { kind: 'FAILED'; message: string; indeterminate: boolean };

/**
 * India automatic payouts through Razorpay Route.
 *
 *   capture   -> a transfer of the organizer's share from THAT payment to their linked account,
 *                created ON HOLD (Razorpay keeps the money; the organizer cannot use it)
 *   refund    -> the refunded share is reversed out of that held transfer
 *   release   -> after the event + holding period, every held transfer of the event is released
 *                (PATCH on_hold=false); Razorpay then settles it to the organizer's bank
 *   cancelled -> nothing is ever released; the buyers' refunds reverse the held transfers
 *
 * One RouteTransfer row per payment (unique), written BEFORE Razorpay is called, so a payment is
 * never transferred twice and a lost answer always leaves a row an operator can see.
 * Only settlements in AUTOMATIC mode are touched, and only while RAZORPAY_ROUTE_ENABLED is on.
 */
@Injectable()
export class RouteTransferService {
  private readonly logger = new Logger(RouteTransferService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly resolver: PaymentProviderResolver,
  ) {}

  private adapter(): RouteAdapter | null {
    let p: unknown;
    try {
      p = this.resolver.get('razorpay');
    } catch {
      return null;
    }
    const a = p as Partial<RouteAdapter> | null;
    return a &&
      typeof a.createHeldPaymentTransfer === 'function' &&
      typeof a.setRouteTransferHold === 'function' &&
      typeof a.getRouteTransfer === 'function' &&
      typeof a.reverseTransfer === 'function'
      ? (a as RouteAdapter)
      : null;
  }

  /** Capture: hold the organizer's share of one payment. Idempotent per payment. */
  async holdForPayment(paymentId: string): Promise<'HELD' | 'SKIPPED' | 'EXISTS' | 'UNKNOWN'> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        provider: true,
        status: true,
        providerRef: true,
        organizerNetMinor: true,
        currency: true,
        settlement: {
          select: {
            id: true,
            payoutMode: true,
            connectedAccountId: true,
            organizationId: true,
            eventId: true,
          },
        },
      },
    });
    const s = payment?.settlement;
    if (!payment || !s || payment.provider !== 'razorpay') return 'SKIPPED';
    if (s.payoutMode !== 'AUTOMATIC' || !s.connectedAccountId || !payment.providerRef) {
      return 'SKIPPED';
    }
    if (!CAPTURED.includes(payment.status as never)) return 'SKIPPED';
    const adapter = this.adapter();
    if (!adapter) return 'SKIPPED';

    /*
      Refunds that reached this payment before it had a transfer sit on a NOT_HELD row. The hold
      is the organizer's share NET of them, so a refunded payment is never held in full (and a
      fully refunded one is not held at all). Claiming that row (NOT_HELD -> REQUESTED) or
      creating the row is the single point that stops a payment being transferred twice.
    */
    const prior = await this.prisma.routeTransfer.findUnique({
      where: { paymentId: payment.id },
      select: { id: true, status: true, unappliedRefundMinor: true },
    });
    if (prior && prior.status !== 'NOT_HELD') return 'EXISTS';
    const refunded = prior?.unappliedRefundMinor ?? 0;
    const amount = payment.organizerNetMinor - refunded;
    if (amount <= 0) return 'SKIPPED'; // fully refunded: nothing to hold, the NOT_HELD row says why
    if (amount < MIN_TRANSFER_MINOR) {
      /*
        Razorpay cannot transfer it. The row is made TOO_SMALL - final, never retried - so the
        release reads this share as not paid through Route instead of waiting on it forever, and
        the operator is told once, when the row is written.
      */
      const marked = await this.markTooSmall(payment, s.id, prior, refunded);
      if (marked) {
        await this.audit
          .record({
            action: 'ROUTE_SHARE_BELOW_MINIMUM',
            entityType: 'Settlement',
            entityId: s.id,
            metadata: {
              paymentId: payment.id,
              shareMinor: amount,
              // Not an alert: it is paid automatically with this or a later below-minimum
              // transfer. Paying it by hand as well would pay it twice.
              paidBy: 'below-minimum transfer',
            },
          })
          .catch(() => undefined);
      }
      return 'SKIPPED';
    }

    let row: { id: string };
    if (prior) {
      const claimed = await this.prisma.routeTransfer.updateMany({
        where: { id: prior.id, status: 'NOT_HELD', unappliedRefundMinor: refunded },
        data: {
          status: 'REQUESTED',
          providerPaymentRef: payment.providerRef,
          linkedAccountId: s.connectedAccountId,
          amountMinor: amount,
          unappliedRefundMinor: 0,
        },
      });
      if (claimed.count === 0) return 'EXISTS'; // raced with another hold or a new refund
      row = { id: prior.id };
    } else {
      try {
        row = await this.prisma.routeTransfer.create({
          data: {
            settlementId: s.id,
            paymentId: payment.id,
            providerPaymentRef: payment.providerRef,
            linkedAccountId: s.connectedAccountId,
            amountMinor: amount,
            currency: payment.currency.toLowerCase(),
            status: 'REQUESTED',
          },
          select: { id: true },
        });
      } catch {
        return 'EXISTS'; // unique paymentId: this payment already has its transfer row
      }
    }

    const outcome = await adapter
      .createHeldPaymentTransfer({
        paymentRef: payment.providerRef,
        linkedAccountId: s.connectedAccountId,
        amountMinor: amount,
        currency: payment.currency,
        notes: { settlementId: s.id, paymentId: payment.id, routeTransferId: row.id },
      })
      .catch((err: unknown) => ({ kind: 'INDETERMINATE' as const, raw: redactProviderError(err) }));

    if (outcome.kind === 'ACCEPTED') {
      const held = await this.prisma.routeTransfer.update({
        where: { id: row.id },
        data: { status: 'HELD', providerTransferId: outcome.transferId },
      });
      // A refund that landed while the transfer was being created is reversed out of it now.
      if (held.unappliedRefundMinor > 0) await this.applyUnappliedRefund(held.id);
      return 'HELD';
    }
    const message = String((outcome.raw as { message?: unknown } | null)?.message ?? 'no answer');
    await this.prisma.routeTransfer.update({
      where: { id: row.id },
      data: { status: 'UNKNOWN', lastError: message.slice(0, 500) },
    });
    await this.alert(s.id, `Route transfer for a payment could not be confirmed: ${message}`);
    return 'UNKNOWN';
  }

  /** Write the final TOO_SMALL row for a share Razorpay cannot transfer. True only for the writer. */
  private async markTooSmall(
    payment: { id: string; providerRef: string | null; currency: string },
    settlementId: string,
    prior: { id: string; unappliedRefundMinor: number } | null,
    refunded: number,
  ): Promise<boolean> {
    if (prior) {
      const moved = await this.prisma.routeTransfer.updateMany({
        where: { id: prior.id, status: 'NOT_HELD', unappliedRefundMinor: refunded },
        data: { status: 'TOO_SMALL', lastError: 'Below the Razorpay minimum transfer.' },
      });
      return moved.count === 1;
    }
    try {
      await this.prisma.routeTransfer.create({
        data: {
          settlementId,
          paymentId: payment.id,
          providerPaymentRef: payment.providerRef ?? '',
          linkedAccountId: '',
          amountMinor: 0,
          currency: payment.currency.toLowerCase(),
          status: 'TOO_SMALL',
          lastError: 'Below the Razorpay minimum transfer.',
        },
      });
      return true;
    } catch {
      return false; // unique paymentId: another worker wrote the row first
    }
  }

  /** Make sure every captured payment of an AUTOMATIC settlement has its held transfer. */
  async ensureHeld(settlementId: string): Promise<void> {
    const missing = await this.prisma.payment.findMany({
      where: {
        settlementId,
        provider: 'razorpay',
        status: { in: CAPTURED },
        OR: [{ routeTransfer: null }, { routeTransfer: { status: 'NOT_HELD' } }],
      },
      select: { id: true },
      take: 200,
    });
    for (const p of missing) await this.holdForPayment(p.id);
  }

  /**
   * Release every held transfer of a settlement the caller has CLAIMED (TRANSFER_PROCESSING).
   *
   * Refuses (NOT_READY) rather than releasing a wrong amount: when a payment has no confirmed
   * held transfer, when a reversal is still in flight, or when what the transfers would release
   * does not equal what the ledger says is payable. Partial progress is safe - each row records
   * its own release, and a retry releases only what is still held.
   */
  async releaseHeld(settlementId: string, ledgerPayableMinor: number): Promise<RouteReleaseResult> {
    const adapter = this.adapter();
    if (!adapter) return { kind: 'NOT_READY', message: 'Razorpay Route is not available.' };
    await this.ensureHeld(settlementId);

    const rows = await this.prisma.routeTransfer.findMany({
      where: { settlementId },
      include: { payment: { select: { organizerNetMinor: true } } },
    });
    const unconfirmed = rows.filter(
      (r) =>
        ['REQUESTED', 'UNKNOWN', 'FAILED'].includes(r.status) ||
        (r.status === 'NOT_HELD' &&
          (r.payment?.organizerNetMinor ?? 0) - r.unappliedRefundMinor > 0),
    );
    const unapplied = rows.filter(
      (r) => !NO_TRANSFER.includes(r.status) && r.unappliedRefundMinor > 0,
    );
    if (unapplied.length > 0) {
      return {
        kind: 'NOT_READY',
        message: `${unapplied.length} refund(s) could not yet be taken back from their Route transfer. Resolve them in Razorpay before paying out.`,
      };
    }
    if (unconfirmed.length > 0) {
      return {
        kind: 'NOT_READY',
        message: `${unconfirmed.length} payment(s) have no confirmed Route transfer. Check them in Razorpay before paying out.`,
      };
    }
    const inFlight = await this.prisma.settlementReversalAttempt.count({
      where: { settlementId, status: { in: ['REQUESTED', 'PROCESSING', 'UNKNOWN'] } },
    });
    if (inFlight > 0) {
      return {
        kind: 'NOT_READY',
        message: 'A refund reversal is still being confirmed by Razorpay.',
      };
    }
    const net = rows.reduce((t, r) => t + r.amountMinor - r.reversedMinor, 0);
    // Shares too small for Razorpay are not paid through Route; the operator was told to pay them.
    const tooSmall = rows
      .filter((r) => r.status === 'TOO_SMALL')
      .reduce(
        (t, r) => t + Math.max(0, (r.payment?.organizerNetMinor ?? 0) - r.unappliedRefundMinor),
        0,
      );
    if (net + tooSmall !== ledgerPayableMinor) {
      return {
        kind: 'NOT_READY',
        message: `Held transfers (${net}) do not match what is payable (${ledgerPayableMinor}). Nothing was released.`,
      };
    }

    /*
      Shares too small to hold are still the organizer's. Together they are paid in ONE direct
      transfer from the platform balance, before any hold is lifted; when even their sum is below
      Razorpay's minimum it is recorded on the settlement as carried, never dropped.
    */
    const topUp = await this.payBelowMinimumShares(settlementId, tooSmall, adapter);
    if (topUp.kind !== 'OK') return topUp.result;

    for (const r of rows.filter((x) => x.status === 'HELD' && x.providerTransferId)) {
      if (r.amountMinor - r.reversedMinor <= 0) continue; // fully reversed: nothing to release
      const res = await adapter
        .setRouteTransferHold(r.providerTransferId!, false)
        .catch((err: unknown) => ({
          kind: 'INDETERMINATE' as const,
          raw: redactProviderError(err),
        }));
      if (res.kind !== 'CONFIRMED') {
        const message = String((res.raw as { message?: unknown } | null)?.message ?? 'no answer');
        await this.prisma.routeTransfer.update({
          where: { id: r.id },
          data: { lastError: message.slice(0, 500) },
        });
        return {
          kind: 'FAILED',
          message: `Razorpay did not confirm the release: ${message}`,
          indeterminate: false,
        };
      }
      await this.prisma.routeTransfer.update({
        where: { id: r.id },
        data: { status: 'RELEASED', releasedAt: new Date(), lastError: null },
      });
    }

    const released = rows.reduce((t, r) => t + r.amountMinor, 0) + topUp.paidMinor;
    const confirmedReversals = await this.prisma.settlementReversalAttempt.aggregate({
      where: { settlementId, status: 'COMPLETED' },
      _sum: { confirmedMinor: true },
    });
    return {
      kind: 'RELEASED',
      releasedMinor: released,
      transferredMinor: released - (confirmedReversals._sum.confirmedMinor ?? 0),
    };
  }

  /**
   * Pay (or carry) the settlement's shares that were too small to hold, together with any amounts
   * carried from the organizer's EARLIER settlements.
   *
   * Razorpay will not transfer less than its minimum (100 paise). Below it, an amount is carried
   * on its settlement (`owedBelowMinimumMinor`) and added to the organizer's next below-minimum
   * transfer once own + carried reaches the minimum. Exactly once:
   *   - the transfer attempt is written, and every carried settlement it includes is CLAIMED
   *     (`carryPaidByAttemptId`), in ONE transaction, conditional on nobody else claiming it;
   *   - a definite refusal releases the claims (the amounts are carried again, never dropped);
   *   - a lost answer keeps them claimed and blocks for a person (never paid twice).
   * Idempotent across retries: a SUCCEEDED transfer for the same own amount is reused.
   */
  private async payBelowMinimumShares(
    settlementId: string,
    ownMinor: number,
    adapter: RouteAdapter,
  ): Promise<{ kind: 'OK'; paidMinor: number } | { kind: 'STOP'; result: RouteReleaseResult }> {
    const key = topUpKey(settlementId);
    const prior = await this.prisma.settlementTransferAttempt.findMany({
      where: { settlementId, idempotencyKey: key },
      orderBy: { requestedAt: 'asc' },
    });
    const stop = (message: string, kind: 'NOT_READY' | 'FAILED' = 'NOT_READY', ind = false) => ({
      kind: 'STOP' as const,
      result:
        kind === 'NOT_READY'
          ? ({ kind, message } as RouteReleaseResult)
          : ({ kind, message, indeterminate: ind } as RouteReleaseResult),
    });
    if (prior.some((a) => a.status === 'UNKNOWN' || a.status === 'REQUESTED')) {
      return stop(
        'The transfer of the shares below the Razorpay minimum has no confirmed outcome. Check it in Razorpay before paying out.',
      );
    }
    const sent = prior.find((a) => a.status === 'SUCCEEDED');
    if (sent) {
      if (sent.requestedMinor - sent.includedCarryMinor !== ownMinor) {
        await this.alert(
          settlementId,
          `The below-minimum transfer (${sent.requestedMinor - sent.includedCarryMinor}) no longer matches those shares (${ownMinor}). Resolve it in Razorpay.`,
        );
        return stop('The below-minimum transfer no longer matches the shares it paid.');
      }
      return { kind: 'OK', paidMinor: ownMinor };
    }

    const settlement = await this.prisma.settlement.findUnique({
      where: { id: settlementId },
      select: {
        organizationId: true,
        connectedAccountId: true,
        currency: true,
        owedBelowMinimumMinor: true,
        carryPaidByAttemptId: true,
      },
    });
    if (!settlement) return stop('Settlement not found.');
    // This settlement's own carry was already paid inside a later settlement's transfer.
    if (settlement.carryPaidByAttemptId) return { kind: 'OK', paidMinor: 0 };

    const carries = settlement.connectedAccountId
      ? await this.prisma.settlement.findMany({
          where: carriedForOrganizer(settlement, settlementId),
          select: { id: true, owedBelowMinimumMinor: true },
          orderBy: { createdAt: 'asc' },
          take: 100,
        })
      : [];
    const carriedMinor = carries.reduce((t, c) => t + c.owedBelowMinimumMinor, 0);

    if (ownMinor + carriedMinor < MIN_TRANSFER_MINOR) {
      // Carried, in the open, and added to the organizer's next below-minimum transfer.
      const changed = await this.prisma.settlement.updateMany({
        where: { id: settlementId, owedBelowMinimumMinor: { not: ownMinor } },
        data: { owedBelowMinimumMinor: ownMinor },
      });
      if (changed.count === 1 && ownMinor > 0) {
        await this.audit
          .record({
            action: 'ROUTE_BELOW_MINIMUM_CARRIED',
            entityType: 'Settlement',
            entityId: settlementId,
            metadata: {
              carriedMinor: ownMinor,
              organizerCarriedTotalMinor: ownMinor + carriedMinor,
            },
          })
          .catch(() => undefined);
      }
      return { kind: 'OK', paidMinor: 0 };
    }

    if (!settlement.connectedAccountId || typeof adapter.createTransfer !== 'function') {
      return stop('The shares below the Razorpay minimum cannot be transferred to this account.');
    }
    const destination = settlement.connectedAccountId;
    const total = ownMinor + carriedMinor;
    let attemptId: string;
    try {
      attemptId = await this.prisma.$transaction(async (tx) => {
        const attempt = await tx.settlementTransferAttempt.create({
          data: {
            settlementId,
            requestedMinor: total,
            includedCarryMinor: carriedMinor,
            currency: settlement.currency,
            provider: 'razorpay',
            destinationAccountId: destination,
            idempotencyKey: key,
            status: 'REQUESTED',
          },
        });
        for (const c of carries) {
          const claimed = await tx.settlement.updateMany({
            where: {
              id: c.id,
              carryPaidByAttemptId: null,
              owedBelowMinimumMinor: c.owedBelowMinimumMinor,
            },
            data: { carryPaidByAttemptId: attempt.id },
          });
          if (claimed.count !== 1) throw new CarryMoved();
        }
        // This settlement's own share is inside this transfer, so it is no longer carried.
        await tx.settlement.update({
          where: { id: settlementId },
          data: { owedBelowMinimumMinor: 0 },
        });
        return attempt.id;
      });
    } catch (err) {
      if (err instanceof CarryMoved) {
        return stop(
          'A carried amount changed while it was being paid. It is tried again next run.',
        );
      }
      throw err;
    }

    const outcome: TransferOutcome = await adapter
      .createTransfer({
        amountMinor: total,
        currency: settlement.currency,
        destinationAccountId: destination,
        idempotencyKey: key,
        metadata: {
          settlementId,
          purpose: 'below_minimum_shares',
          ...(carriedMinor > 0 ? { carriedMinor: String(carriedMinor) } : {}),
        },
      })
      .catch((err: unknown) => ({ kind: 'INDETERMINATE' as const, raw: redactProviderError(err) }));
    if (outcome.kind === 'ACCEPTED') {
      const now = new Date();
      await this.prisma.$transaction([
        this.prisma.settlementTransferAttempt.update({
          where: { id: attemptId },
          data: { status: 'SUCCEEDED', providerTransferId: outcome.transferId, respondedAt: now },
        }),
        this.prisma.settlement.updateMany({
          where: { carryPaidByAttemptId: attemptId },
          data: { carryPaidAt: now },
        }),
      ]);
      if (carriedMinor > 0) {
        await this.audit
          .record({
            action: 'ROUTE_CARRIED_AMOUNTS_PAID',
            entityType: 'Settlement',
            entityId: settlementId,
            metadata: {
              attemptId,
              carriedMinor,
              settlements: carries.map((c) => c.id),
            },
          })
          .catch(() => undefined);
      }
      return { kind: 'OK', paidMinor: ownMinor };
    }
    const refused = outcome.kind === 'REFUSED';
    await this.prisma.$transaction([
      this.prisma.settlementTransferAttempt.update({
        where: { id: attemptId },
        data: {
          status: refused ? 'FAILED' : 'UNKNOWN',
          lastError: refused ? outcome.message.slice(0, 500) : null,
          respondedAt: new Date(),
        },
      }),
      /*
        Refused: nothing moved, so every amount goes back to being carried (own included).
        No answer: the claims stay, so nothing can be paid a second time while a person checks.
      */
      ...(refused
        ? [
            this.prisma.settlement.updateMany({
              where: { carryPaidByAttemptId: attemptId },
              data: { carryPaidByAttemptId: null },
            }),
            this.prisma.settlement.update({
              where: { id: settlementId },
              data: { owedBelowMinimumMinor: settlement.owedBelowMinimumMinor },
            }),
          ]
        : []),
    ]);
    await this.alert(
      settlementId,
      refused
        ? `Razorpay refused the below-minimum transfer: ${outcome.message}`
        : 'The below-minimum transfer got no answer from Razorpay. Check it there before anything is resent.',
    );
    return stop(
      refused
        ? `Razorpay refused the below-minimum transfer: ${outcome.message}`
        : 'The below-minimum transfer got no answer from Razorpay.',
      'FAILED',
      !refused,
    );
  }

  /**
   * A refund of a payment whose share is in a Route transfer (held or released): take the
   * refunded share back out of that transfer. Recorded as a SettlementReversalAttempt BEFORE the
   * call; completed only by Razorpay evidence (`applyReversalEvidence`), never by our request.
   */
  async reverseForRefund(
    paymentId: string,
    shareMinor: number,
    cause: string,
    knownSettlementId?: string,
  ): Promise<void> {
    if (shareMinor <= 0) return;
    const row = await this.prisma.routeTransfer.findUnique({
      where: { paymentId },
      include: { settlement: { select: { id: true, organizationId: true } } },
    });
    if (!row) {
      /*
        No transfer yet: record the refund on a NOT_HELD row so the hold, when it is made, is the
        organizer's share net of it. Never dropped: this row is what the hold and the release read.
      */
      const payment = await this.prisma.payment.findUnique({
        where: { id: paymentId },
        select: { settlementId: true, currency: true, providerRef: true },
      });
      // The caller knows the settlement even when the payment is not linked to it yet.
      const settlementId = payment?.settlementId ?? knownSettlementId;
      if (!payment || !settlementId) {
        await this.alert(
          knownSettlementId ?? 'unknown',
          `A refund of ${shareMinor} on Route payment ${paymentId} has no settlement to record it on. Check it in Razorpay.`,
        );
        return;
      }
      try {
        await this.prisma.routeTransfer.create({
          data: {
            settlementId,
            paymentId,
            providerPaymentRef: payment.providerRef ?? '',
            linkedAccountId: '',
            amountMinor: 0,
            currency: payment.currency.toLowerCase(),
            status: 'NOT_HELD',
            unappliedRefundMinor: shareMinor,
          },
        });
        return;
      } catch {
        // A hold was created in the meantime: treat it like any existing row.
        const now = await this.prisma.routeTransfer.findUnique({ where: { paymentId } });
        if (now) return this.reverseForRefund(paymentId, shareMinor, cause, settlementId);
        await this.alert(
          settlementId,
          `A refund of ${shareMinor} on a Route payment could not be recorded. Check it in Razorpay.`,
        );
        return;
      }
    }
    /*
      Every increment below is conditional on the status just read. A hold that moved the row on
      in between (NOT_HELD -> REQUESTED -> HELD) would otherwise get a refund it never reads; a
      miss re-reads the row and takes the path its new status calls for.
    */
    const addUnapplied = async (): Promise<boolean> => {
      const moved = await this.prisma.routeTransfer.updateMany({
        where: { id: row.id, status: row.status },
        data: { unappliedRefundMinor: { increment: shareMinor } },
      });
      return moved.count === 1;
    };
    if (NO_TRANSFER.includes(row.status)) {
      if (!(await addUnapplied()))
        return this.reverseForRefund(paymentId, shareMinor, cause, knownSettlementId);
      if (row.status === 'TOO_SMALL')
        await this.refundBelowMinimumShare(row.settlementId, shareMinor);
      return;
    }
    const adapter = this.adapter();
    if (
      !row.providerTransferId ||
      !['HELD', 'RELEASED', 'SETTLED'].includes(row.status) ||
      !adapter
    ) {
      /*
        The transfer is being created, its outcome is unknown, or it was refused: there is nothing
        confirmed to reverse from. Kept on the row (the release refuses while it is there) and an
        operator is told, because only Razorpay can say what this payment's transfer holds.
      */
      if (!(await addUnapplied()))
        return this.reverseForRefund(paymentId, shareMinor, cause, knownSettlementId);
      if (row.status !== 'REQUESTED') {
        await this.alert(
          row.settlementId,
          `A refund of ${shareMinor} could not be taken back: this payment's Route transfer is ${row.status}. Check it in Razorpay.`,
        );
      }
      return;
    }

    const open = await this.prisma.settlementReversalAttempt.findMany({
      where: {
        settlementId: row.settlementId,
        status: { in: ['REQUESTED', 'PROCESSING', 'UNKNOWN'] },
        evidence: { path: ['routeTransferId'], equals: row.id },
      },
      select: { requestedMinor: true },
    });
    const pending = open.reduce((t, a) => t + a.requestedMinor, 0);
    const amount = Math.min(shareMinor, row.amountMinor - row.reversedMinor - pending);
    if (amount <= 0) return;

    const attempt = await this.prisma.settlementReversalAttempt.create({
      data: {
        settlementId: row.settlementId,
        reason: 'REFUND',
        requestedMinor: amount,
        currency: row.currency,
        provider: 'razorpay',
        idempotencyKey: `route_reverse_${row.id}_${cause}`,
        status: 'REQUESTED',
        evidence: { routeTransferId: row.id, providerTransferId: row.providerTransferId },
      },
    });
    const outcome = await adapter
      .reverseTransfer({
        transferId: row.providerTransferId,
        amountMinor: amount,
        idempotencyKey: attempt.idempotencyKey,
      })
      .catch((err: unknown) => ({ kind: 'INDETERMINATE' as const, raw: redactProviderError(err) }));
    if (outcome.kind === 'ACCEPTED' || outcome.kind === 'CONFIRMED') {
      // Razorpay's answer never proves completion; the webhook or reconciliation does.
      await this.prisma.settlementReversalAttempt.update({
        where: { id: attempt.id },
        data: {
          status: 'PROCESSING',
          providerReversalId: outcome.reversalId,
          respondedAt: new Date(),
        },
      });
      return;
    }
    await this.prisma.settlementReversalAttempt.update({
      where: { id: attempt.id },
      data: {
        status: outcome.kind === 'REFUSED' ? 'FAILED' : 'UNKNOWN',
        lastError: outcome.kind === 'REFUSED' ? outcome.message : null,
        respondedAt: new Date(),
      },
    });
    await this.alert(
      row.settlementId,
      'A Route reversal for a refund did not complete. Check it in Razorpay.',
    );
  }

  /**
   * A refund of a share too small to hold. Before the release the release nets it. After it, a
   * carried amount comes down by it; a share already paid in the below-minimum transfer cannot
   * be taken back automatically, so the operator is told.
   */
  private async refundBelowMinimumShare(settlementId: string, shareMinor: number): Promise<void> {
    const paid = await this.prisma.settlementTransferAttempt.count({
      where: { settlementId, idempotencyKey: topUpKey(settlementId), status: 'SUCCEEDED' },
    });
    if (paid > 0) {
      await this.alert(
        settlementId,
        `A refund of ${shareMinor} hit a share already paid in the below-minimum transfer. Take it back in Razorpay.`,
      );
      return;
    }
    const s = await this.prisma.settlement.findUnique({
      where: { id: settlementId },
      select: { owedBelowMinimumMinor: true, carryPaidByAttemptId: true },
    });
    if (s?.carryPaidByAttemptId) {
      await this.alert(
        settlementId,
        `A refund of ${shareMinor} hit a carried share already paid with a later payout. Take it back in Razorpay.`,
      );
      return;
    }
    const less = Math.min(shareMinor, s?.owedBelowMinimumMinor ?? 0);
    if (less > 0) {
      await this.prisma.settlement.updateMany({
        where: {
          id: settlementId,
          owedBelowMinimumMinor: { gte: less },
          carryPaidByAttemptId: null,
        },
        data: { owedBelowMinimumMinor: { decrement: less } },
      });
    }
  }

  /** A refund recorded while the transfer was being created, reversed once it is HELD. */
  private async applyUnappliedRefund(routeTransferId: string): Promise<void> {
    const row = await this.prisma.routeTransfer.findUnique({ where: { id: routeTransferId } });
    if (!row || row.unappliedRefundMinor <= 0) return;
    const amount = row.unappliedRefundMinor;
    const taken = await this.prisma.routeTransfer.updateMany({
      where: { id: row.id, unappliedRefundMinor: amount },
      data: { unappliedRefundMinor: 0 },
    });
    if (taken.count === 1)
      await this.reverseForRefund(row.paymentId, amount, `late_${row.reversedMinor}_${amount}`);
  }

  /**
   * Razorpay evidence about a Route transfer's cumulative reversed amount (`transfer.reversed`
   * webhook or a read). Applies only the increase, once: open attempts for this transfer are
   * completed oldest first, and a released settlement's transferred figure comes down by the
   * same amount. Returns false when the transfer is not a Route transfer we hold.
   */
  async applyReversalEvidence(
    providerTransferId: string,
    cumulativeReversedMinor: number,
  ): Promise<boolean> {
    const row = await this.prisma.routeTransfer.findUnique({ where: { providerTransferId } });
    if (!row) return false;
    const applied = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.routeTransfer.updateMany({
        where: { id: row.id, reversedMinor: { lt: cumulativeReversedMinor } },
        data: { reversedMinor: cumulativeReversedMinor },
      });
      if (moved.count === 0) return false;
      let delta = cumulativeReversedMinor - row.reversedMinor;
      const open = await tx.settlementReversalAttempt.findMany({
        where: {
          settlementId: row.settlementId,
          status: { in: ['REQUESTED', 'PROCESSING', 'UNKNOWN'] },
          evidence: { path: ['routeTransferId'], equals: row.id },
        },
        orderBy: { requestedAt: 'asc' },
      });
      const now = new Date();
      for (const a of open) {
        if (delta < a.requestedMinor) break;
        await tx.settlementReversalAttempt.update({
          where: { id: a.id },
          data: { status: 'COMPLETED', confirmedMinor: a.requestedMinor, settledAt: now },
        });
        delta -= a.requestedMinor;
      }
      if (delta > 0) {
        // A reversal we did not ask for (dashboard): recorded so the ledger and Razorpay agree.
        await tx.settlementReversalAttempt.create({
          data: {
            settlementId: row.settlementId,
            reason: 'ADJUSTMENT',
            requestedMinor: delta,
            confirmedMinor: delta,
            currency: row.currency,
            provider: 'razorpay',
            idempotencyKey: `route_adjust_${row.id}_${cumulativeReversedMinor}`,
            status: 'COMPLETED',
            settledAt: now,
            evidence: { routeTransferId: row.id, providerTransferId },
          },
        });
      }
      if (row.status === 'RELEASED' || row.status === 'SETTLED') {
        await tx.settlement.update({
          where: { id: row.settlementId },
          data: { transferredMinor: { decrement: cumulativeReversedMinor - row.reversedMinor } },
        });
      }
      return true;
    });
    // A reversal can empty the last transfer still waiting to settle: the settlement is then done.
    if (applied) await this.confirmIfAllSettled(row.settlementId);
    return true;
  }

  /** Reconciliation: settle-status and reversals Razorpay knows about that we missed. */
  async reconcile(limit = 50): Promise<{ settled: number; reversals: number }> {
    const adapter = this.adapter();
    if (!adapter) return { settled: 0, reversals: 0 };
    const rows = await this.prisma.routeTransfer.findMany({
      where: { status: { in: ['HELD', 'RELEASED'] }, providerTransferId: { not: null } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    let settled = 0;
    let reversals = 0;
    for (const r of rows) {
      const t = await adapter.getRouteTransfer(r.providerTransferId!).catch(() => null);
      if (!t) continue;
      if (t.amountReversedMinor != null && t.amountReversedMinor > r.reversedMinor) {
        if (await this.applyReversalEvidence(r.providerTransferId!, t.amountReversedMinor))
          reversals += 1;
      }
      await this.prisma.routeTransfer.update({
        where: { id: r.id },
        data: {
          providerStatusRaw: t.status,
          settlementStatusRaw: t.settlementStatus,
          ...(r.status === 'RELEASED' && t.settlementStatus === 'settled'
            ? { status: 'SETTLED', settledAt: new Date() }
            : {}),
        },
      });
      if (r.status === 'RELEASED' && t.settlementStatus === 'settled') {
        settled += 1;
        await this.confirmIfAllSettled(r.settlementId);
      }
    }

    // The below-minimum direct transfers: paid only once Razorpay reports them settled.
    const topUps = await this.prisma.settlementTransferAttempt.findMany({
      where: {
        provider: 'razorpay',
        idempotencyKey: { startsWith: 'route_topup_' },
        status: 'SUCCEEDED',
        providerTransferId: { not: null },
        // NULL-safe: a plain NOT would skip the rows never read yet (providerStatusRaw null).
        OR: [{ providerStatusRaw: null }, { providerStatusRaw: { not: 'settled' } }],
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    for (const a of topUps) {
      const t = await adapter.getRouteTransfer(a.providerTransferId!).catch(() => null);
      if (!t) continue;
      await this.prisma.settlementTransferAttempt.update({
        where: { id: a.id },
        data: {
          providerStatusRaw: t.settlementStatus ?? t.status,
          lastReconciledAt: new Date(),
          reconcileCount: { increment: 1 },
        },
      });
    }

    // Released Route settlements still waiting: re-checked every run, so no event is needed.
    const waiting = await this.prisma.settlement.findMany({
      where: {
        provider: 'razorpay',
        payoutMode: 'AUTOMATIC',
        status: { in: ['TRANSFERRED', 'PARTIALLY_REFUNDED', 'REVERSED'] },
        transferConfirmedAt: null,
      },
      select: { id: true },
      take: limit,
    });
    for (const w of waiting) await this.confirmIfAllSettled(w.id);
    return { settled, reversals };
  }

  /**
   * A released Route settlement is PAID only when Razorpay has settled every transfer that still
   * carries money to the linked account. Until then it reads "released, waiting for Razorpay".
   */
  async confirmIfAllSettled(settlementId: string): Promise<boolean> {
    const rows = await this.prisma.routeTransfer.findMany({
      where: { settlementId, status: { notIn: NO_TRANSFER } },
      select: { status: true, amountMinor: true, reversedMinor: true },
    });
    /*
      Only transfers still carrying money must be settled. When reversals emptied all of them
      there is nothing left to wait for (the settlement status below proves the release happened).
    */
    const carrying = rows.filter((r) => r.amountMinor - r.reversedMinor > 0);
    if (carrying.some((r) => r.status !== 'SETTLED')) return false;
    // The below-minimum direct transfer, when one was made, must be settled as well.
    const topUps = await this.prisma.settlementTransferAttempt.findMany({
      where: { settlementId, idempotencyKey: topUpKey(settlementId) },
      select: { status: true, providerStatusRaw: true },
    });
    if (topUps.some((a) => a.status !== 'SUCCEEDED' || a.providerStatusRaw !== 'settled')) {
      return false;
    }
    const done = await this.prisma.settlement.updateMany({
      where: {
        id: settlementId,
        status: { in: ['TRANSFERRED', 'PARTIALLY_REFUNDED', 'REVERSED'] },
        transferConfirmedAt: null,
      },
      data: { transferConfirmedAt: new Date() },
    });
    if (done.count === 1) {
      await this.audit
        .record({
          action: 'SETTLEMENT_TRANSFER_CONFIRMED',
          entityType: 'Settlement',
          entityId: settlementId,
          metadata: { source: 'ROUTE_SETTLED' },
        })
        .catch(() => undefined);
    }
    return done.count === 1;
  }

  private async alert(settlementId: string, error: string): Promise<void> {
    this.logger.error(`settlement ${settlementId}: ${error}`);
    try {
      await this.audit.record({
        action: 'ROUTE_TRANSFER_ATTENTION',
        entityType: 'Settlement',
        entityId: settlementId,
        metadata: { error },
      });
      const staff = await staffHolding(this.prisma, TRANSFER_FAILURE_AUDIENCE).catch(() => []);
      for (const a of staff) {
        await this.notifications
          .send({
            type: NotificationType.TRANSFER_FAILED,
            userId: a.id,
            toEmail: a.email,
            payload: { settlementId, error },
            channels: ['in_app', 'email'],
          })
          .catch(() => undefined);
      }
    } catch (err) {
      this.logger.warn(`could not alert operators: ${(err as Error).message}`);
    }
  }
}
