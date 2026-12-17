import { Injectable, Logger } from '@nestjs/common';
import { NotificationType, PaymentStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { NotificationService } from '../../notifications/notification.service';
import { staffHolding } from '../../notifications/admin-audience.service';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import { redactProviderError } from '../provider/reversal-outcome';
import type { ReversalOutcome } from '../provider/payment-provider.interface';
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
}

const CAPTURED = [
  PaymentStatus.SUCCEEDED,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
];
/** Razorpay's documented minimum transfer amount (paise). */
const MIN_TRANSFER_MINOR = 100;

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
    if (payment.organizerNetMinor < MIN_TRANSFER_MINOR) return 'SKIPPED';
    const adapter = this.adapter();
    if (!adapter) return 'SKIPPED';

    let row: { id: string };
    try {
      row = await this.prisma.routeTransfer.create({
        data: {
          settlementId: s.id,
          paymentId: payment.id,
          providerPaymentRef: payment.providerRef,
          linkedAccountId: s.connectedAccountId,
          amountMinor: payment.organizerNetMinor,
          currency: payment.currency.toLowerCase(),
          status: 'REQUESTED',
        },
        select: { id: true },
      });
    } catch {
      return 'EXISTS'; // unique paymentId: this payment already has its transfer row
    }

    const outcome = await adapter
      .createHeldPaymentTransfer({
        paymentRef: payment.providerRef,
        linkedAccountId: s.connectedAccountId,
        amountMinor: payment.organizerNetMinor,
        currency: payment.currency,
        notes: { settlementId: s.id, paymentId: payment.id, routeTransferId: row.id },
      })
      .catch((err: unknown) => ({ kind: 'INDETERMINATE' as const, raw: redactProviderError(err) }));

    if (outcome.kind === 'ACCEPTED') {
      await this.prisma.routeTransfer.update({
        where: { id: row.id },
        data: { status: 'HELD', providerTransferId: outcome.transferId },
      });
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

  /** Make sure every captured payment of an AUTOMATIC settlement has its held transfer. */
  async ensureHeld(settlementId: string): Promise<void> {
    const missing = await this.prisma.payment.findMany({
      where: { settlementId, provider: 'razorpay', status: { in: CAPTURED }, routeTransfer: null },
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

    const rows = await this.prisma.routeTransfer.findMany({ where: { settlementId } });
    const unconfirmed = rows.filter((r) => ['REQUESTED', 'UNKNOWN', 'FAILED'].includes(r.status));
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
    if (net !== ledgerPayableMinor) {
      return {
        kind: 'NOT_READY',
        message: `Held transfers (${net}) do not match what is payable (${ledgerPayableMinor}). Nothing was released.`,
      };
    }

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

    const released = rows.reduce((t, r) => t + r.amountMinor, 0);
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
   * A refund of a payment whose share is in a Route transfer (held or released): take the
   * refunded share back out of that transfer. Recorded as a SettlementReversalAttempt BEFORE the
   * call; completed only by Razorpay evidence (`applyReversalEvidence`), never by our request.
   */
  async reverseForRefund(paymentId: string, shareMinor: number, cause: string): Promise<void> {
    if (shareMinor <= 0) return;
    const row = await this.prisma.routeTransfer.findUnique({
      where: { paymentId },
      include: { settlement: { select: { id: true, organizationId: true } } },
    });
    if (!row?.providerTransferId || !['HELD', 'RELEASED', 'SETTLED'].includes(row.status)) return;
    const adapter = this.adapter();
    if (!adapter) return;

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
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.routeTransfer.updateMany({
        where: { id: row.id, reversedMinor: { lt: cumulativeReversedMinor } },
        data: { reversedMinor: cumulativeReversedMinor },
      });
      if (moved.count === 0) return;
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
    });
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
      if (r.status === 'RELEASED' && t.settlementStatus === 'settled') settled += 1;
    }
    return { settled, reversals };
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
