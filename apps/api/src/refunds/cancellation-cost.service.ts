import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { AuditService } from '../audit/audit.service';
import { OpsAlertService } from '../ops/alerts/ops-alert.service';
import { AppException, ErrorCodes } from '../common/errors';
import { independenceFailure } from '../payouts/payout-account-safety';
import {
  HOLDS_BOOKING_WHERE,
  holdsBooking,
  statusFor,
  type CostBearer,
  type CostStatus,
} from './cancellation-cost-rules';

export { HOLDS_BOOKING_WHERE, holdsBooking, statusFor, type CostBearer, type CostStatus };

/**
 * The payment processing cost the provider keeps when a paid show is cancelled, and who bears it.
 *
 * ── THE RULES (owner, 2026-12-12 and 2026-12-13) ─────────────────────────────────
 * In every show or event cancellation the buyer gets everything back, fees included, and
 * ETicketsGo gives up its own booking fee. The payment provider (Razorpay, Stripe) keeps its
 * processing fee - and its GST - on the refund. Who bears that ACTUAL cost is the cancellation's
 * recorded decision (`cancellation-responsibility.ts`, on `EventSession`):
 *   - ORGANIZER (the organizer cancelled, or an admin cancelled because of them): CHARGED, once
 *     per payment, deducted from what they are owed, or owed back when there is not enough;
 *   - PLATFORM (an admin cancelled because of ETicketsGo, or chose it): ABSORBED. Never charged
 *     to the organizer; the figure is still fetched and recorded, so the platform's cancellation
 *     cost is reportable;
 *   - nobody decided (a show cancelled before decisions were recorded, or a path that records
 *     none): UNDECIDED. Nothing is charged, the booking is held out of payouts, and an admin
 *     decides on the Cancellation costs page (`decideByHand`), once.
 *
 * ── HOW IT IS CHARGED EXACTLY ONCE ────────────────────────────────────────────────
 * One `CancellationProcessingCost` row per payment, with `paymentId`, `bookingId` and `refundId`
 * each UNIQUE in the database, written with ON CONFLICT DO NOTHING. A refund resent after a lost
 * answer, a booking refunded in several rows, a re-run of the cancellation fan-out and two
 * workers racing each other all meet the same unique key. Every change of status afterwards is a
 * conditional update on the state it was read in, so a decision, an entered fee or a waiver
 * applies once and a second attempt is refused. A database CHECK keeps the bearer and the status
 * from disagreeing. The deduction itself is a CHARGED row's amount added to its refund's
 * `organizerShareOfRefund`, and the payout ledger takes each booking's deductions once.
 *
 * ── ACTUAL FIGURES ONLY ───────────────────────────────────────────────────────────
 * The amount is the provider's own (`Payment.processingFeeMinor` when recorded, otherwise asked of
 * the provider: Razorpay payment `fee`, Stripe balance-transaction `fee`). Never
 * `Booking.paymentFeeMinor`, which is our estimate charged to the buyer. While the provider has not
 * answered, the row is PENDING: nothing is charged, and when the organizer bears it
 * `PayoutsService.settle` holds that booking out of payouts, so no payout goes out on a figure
 * known to be incomplete.
 *
 * ── EVERY FEE MODE ────────────────────────────────────────────────────────────────
 * In ORGANIZER_PAYS and SHARED the organizer's own fee on the cancelled tickets is handed back on
 * every cancellation refund (`Refund.organizerFeeReturnedMinor`), whoever bears the processing
 * cost. So a fully cancelled booking nets the organizer minus the actual cost when they bear it,
 * and exactly zero when ETicketsGo does.
 *
 * ── A COST THE PROVIDER NEVER STATES, OR NOBODY DECIDED ───────────────────────────
 * Asked again with a capped back-off (`nextAttemptDelayMs`). After a day still holding a booking
 * (PENDING on the organizer, or UNDECIDED), finance is alerted once (CANCELLATION_COST_PENDING)
 * with the reason, and a person settles it on the admin Cancellation costs page.
 *
 * ── WHEN ──────────────────────────────────────────────────────────────────────────
 * Only once the refund is COMPLETED - a refund that never pays the buyer costs nobody anything -
 * and run from the cancellation-refund sweep, which asks the data rather than hooking every path
 * by which a refund completes (call, webhook, reconcile, admin retry).
 */

/** What to record for one completed cancellation refund. Pure; see the spec. */
export type CancellationCostDecision =
  | { kind: 'NONE'; reason: string }
  | {
      kind: 'RECORD';
      status: CostStatus;
      costBearer: CostBearer | null;
      amountMinor: number | null;
      /** The tax inside `amountMinor` (GST on Razorpay's fee), when the payment recorded it. */
      providerTaxMinor: number | null;
      source: string | null;
      note: string | null;
    };

export interface CancellationCostFacts {
  paymentMethod: string;
  payment: {
    amountMinor: number;
    processingFeeMinor: number | null;
    processingFeeTaxMinor?: number | null;
  } | null;
  /** The cancellation's recorded bearer; null when nobody decided. */
  costBearer: CostBearer | null;
}

export function decideCancellationCost(f: CancellationCostFacts): CancellationCostDecision {
  // Cash and counter sales never touched a provider; a free booking has no payment to charge on.
  if (f.paymentMethod !== 'ONLINE') return { kind: 'NONE', reason: 'not paid online' };
  if (!f.payment || f.payment.amountMinor <= 0) return { kind: 'NONE', reason: 'no paid payment' };
  /*
    No fee-mode exception: the refund hands the organizer's own fee back in ORGANIZER_PAYS and
    SHARED (`organizerFeeReturnedMinor`), so the actual cost never stacks on a fee they also lost.
  */
  const fee = f.payment.processingFeeMinor;
  const known = fee !== null && fee >= 0;
  const status = statusFor(f.costBearer, known);
  return {
    kind: 'RECORD',
    status,
    costBearer: f.costBearer,
    amountMinor: known ? fee : null,
    providerTaxMinor: known ? (f.payment.processingFeeTaxMinor ?? null) : null,
    source: known ? 'payment_record' : null,
    note:
      status === 'UNDECIDED'
        ? "Nobody decided who bears this cancellation's processing fee. An admin must decide."
        : known
          ? null
          : "Waiting for the payment provider's actual fee.",
  };
}

/** The first wait before asking the provider again. Doubles per miss up to `RETRY_CAP_MS`. */
export const RETRY_AFTER_MS = 10 * 60_000;
/** The longest wait between two asks: a figure that never comes is still asked about daily-ish. */
export const RETRY_CAP_MS = 6 * 60 * 60_000;
/** How long a cost may stay PENDING before finance is alerted (once per cost). */
export const PENDING_ALERT_AFTER_MS = 24 * 60 * 60_000;

/** Capped exponential back-off after `attempts` misses (1 → 10 min, 2 → 20 min, ... ≤ 6 h). */
export function nextAttemptDelayMs(attempts: number): number {
  const n = Math.max(1, attempts);
  return Math.min(RETRY_CAP_MS, RETRY_AFTER_MS * 2 ** Math.min(n - 1, 20));
}

/** A person entering the provider dashboard's figure for a cost whose figure is unknown. */
export interface EnterFeeInput {
  amountMinor: number;
  evidenceRef: string;
  reason: string;
}

/** An admin deciding who bears an UNDECIDED cost. */
export interface DecideInput {
  costBearer: CostBearer;
  reason: string;
}

/** List filters for the admin page. */
export interface CostListQuery {
  status?: CostStatus;
  currency?: string;
  organizationId?: string;
  page?: number;
  pageSize?: number;
}

@Injectable()
export class CancellationCostService {
  private readonly logger = new Logger('Refunds');

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  /** Record the cost of newly completed cancellation refunds, then ask about unknown figures. */
  async sweep(
    opts: { batchSize?: number; now?: Date } = {},
  ): Promise<{ recorded: number; charged: number; pending: number; alerted: number }> {
    const recorded = await this.record(opts.batchSize ?? 100);
    const { charged, pending } = await this.resolvePending(opts.batchSize ?? 50, opts.now);
    const alerted = await this.alertLongPending(opts.now);
    if (recorded > 0 || charged > 0) {
      this.logger.warn(
        `cancellation processing cost: ${recorded} recorded, ${charged} figures received, ${pending} still waiting`,
      );
    }
    return { recorded, charged, pending, alerted };
  }

  /**
   * One cost row per completed cancellation refund whose payment has none yet, with the bearer
   * the cancellation recorded. Returns how many rows were actually written; a row another worker
   * wrote first is skipped by the database, not by this code.
   */
  async record(take = 100): Promise<number> {
    const refunds = await this.prisma.refund.findMany({
      where: {
        status: 'COMPLETED',
        sessionCancelled: true,
        processingCost: null,
        booking: { cancellationCost: null },
      },
      select: {
        id: true,
        organizationId: true,
        booking: {
          select: {
            id: true,
            currency: true,
            paymentMethod: true,
            payment: {
              select: {
                id: true,
                amountMinor: true,
                processingFeeMinor: true,
                processingFeeTaxMinor: true,
              },
            },
            eventSession: {
              select: { cancellationResponsibility: true, cancellationCostBearer: true },
            },
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
      take,
    });

    let written = 0;
    for (const r of refunds) {
      const b = r.booking;
      const decision = decideCancellationCost({
        paymentMethod: b.paymentMethod,
        payment: b.payment,
        costBearer: b.eventSession?.cancellationCostBearer ?? null,
      });
      if (decision.kind === 'NONE' || !b.payment) continue;
      const now = new Date();
      const res = await this.prisma.cancellationProcessingCost.createMany({
        data: [
          {
            paymentId: b.payment.id,
            bookingId: b.id,
            refundId: r.id,
            organizationId: r.organizationId,
            currency: b.currency.toUpperCase(),
            status: decision.status,
            costBearer: decision.costBearer,
            responsibility: b.eventSession?.cancellationResponsibility ?? null,
            amountMinor: decision.amountMinor,
            providerTaxMinor: decision.providerTaxMinor,
            source: decision.source,
            note: decision.note,
            resolvedAt:
              decision.status === 'CHARGED' || decision.status === 'ABSORBED' ? now : null,
          },
        ],
        // ON CONFLICT DO NOTHING: the unique keys, not this loop, make it once per payment.
        skipDuplicates: true,
      });
      written += res.count;
    }
    return written;
  }

  /**
   * Ask the provider for the actual fee on rows whose figure is unknown (PENDING, and UNDECIDED
   * so the deciding admin sees the figure), not asked about recently. A figure is accepted only
   * from the provider in the booking's currency; anything else leaves the row as it was, with the
   * reason, for the next pass or a person. A PENDING row becomes CHARGED (organizer) or ABSORBED
   * (ETicketsGo); an UNDECIDED one keeps waiting for its decision, now with the figure.
   */
  async resolvePending(take = 50, now = new Date()): Promise<{ charged: number; pending: number }> {
    const rows = await this.prisma.cancellationProcessingCost.findMany({
      where: {
        status: { in: ['PENDING', 'UNDECIDED'] },
        amountMinor: null,
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      },
      select: {
        id: true,
        status: true,
        costBearer: true,
        attempts: true,
        currency: true,
        payment: {
          select: {
            provider: true,
            providerRef: true,
            processingFeeMinor: true,
            processingFeeTaxMinor: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
      take,
    });

    let charged = 0;
    for (const row of rows) {
      const outcome = await this.ask(row);
      if (outcome.kind === 'CHARGED') {
        // Conditional on the state read: a decision or a hand-entered fee in between wins.
        const res = await this.prisma.cancellationProcessingCost.updateMany({
          where: {
            id: row.id,
            status: row.status,
            costBearer: row.costBearer,
            amountMinor: null,
          },
          data: {
            status: statusFor(row.costBearer as CostBearer | null, true),
            amountMinor: outcome.amountMinor,
            providerTaxMinor: outcome.taxMinor,
            source: outcome.source,
            ...(row.status === 'PENDING' ? { note: null, resolvedAt: now } : {}),
            attempts: { increment: 1 },
            lastAttemptAt: now,
            nextAttemptAt: null,
          },
        });
        charged += res.count;
      } else {
        await this.prisma.cancellationProcessingCost.updateMany({
          where: { id: row.id, status: row.status, amountMinor: null },
          data: {
            ...(row.status === 'PENDING' ? { note: outcome.note } : {}),
            attempts: { increment: 1 },
            lastAttemptAt: now,
            // Capped back-off: a provider that never states the fee is not asked every pass.
            nextAttemptAt: new Date(now.getTime() + nextAttemptDelayMs(row.attempts + 1)),
          },
        });
      }
    }
    const pending = await this.prisma.cancellationProcessingCost.count({
      where: { status: 'PENDING' },
    });
    return { charged, pending };
  }

  /**
   * Tell finance, once per cost, about any cost still holding a booking (PENDING on the
   * organizer, or UNDECIDED) a day after it was recorded. Silence would hold the organizer's money
   * with nobody knowing why. Marked before sending (conditional on not yet marked), so two workers
   * cannot both alert; an alert lost in delivery is not resent, the cost stays on the admin page.
   */
  async alertLongPending(now = new Date()): Promise<number> {
    const rows = await this.prisma.cancellationProcessingCost.findMany({
      where: {
        ...HOLDS_BOOKING_WHERE,
        pendingAlertedAt: null,
        createdAt: { lt: new Date(now.getTime() - PENDING_ALERT_AFTER_MS) },
      },
      select: {
        id: true,
        status: true,
        bookingId: true,
        refundId: true,
        organizationId: true,
        currency: true,
        note: true,
        attempts: true,
        createdAt: true,
        payment: { select: { provider: true } },
      },
      take: 50,
    });
    let alerted = 0;
    for (const row of rows) {
      const claimed = await this.prisma.cancellationProcessingCost.updateMany({
        where: { id: row.id, status: row.status, pendingAlertedAt: null },
        data: { pendingAlertedAt: now },
      });
      if (claimed.count !== 1) continue;
      alerted += 1;
      const hours = Math.floor((now.getTime() - row.createdAt.getTime()) / 3_600_000);
      const undecided = row.status === 'UNDECIDED';
      void this.alerts?.notify({
        kind: 'CANCELLATION_COST_PENDING',
        key: row.id,
        summary: undecided
          ? `A cancellation processing cost has waited ${hours} h for an admin to decide who bears it`
          : `A cancellation processing cost has waited ${hours} h for the provider's fee`,
        facts: {
          costId: row.id,
          bookingId: row.bookingId,
          refundId: row.refundId,
          organizationId: row.organizationId,
          provider: row.payment.provider,
          currency: row.currency,
          attempts: row.attempts,
          reason: (row.note ?? 'No answer from the provider yet.').slice(0, 300),
          effect: undecided
            ? 'The booking is held out of payouts until an admin decides who bears the cost.'
            : 'The booking is held out of payouts until the cost is known, entered or waived.',
        },
        where:
          'Admin console, Payouts & reconciliation > Cancellation costs (FINANCE_RESOLVE, recent ' +
          "MFA): decide who bears it, enter the provider dashboard's fee with its reference, or waive it.",
      });
    }
    return alerted;
  }

  /** The admin page: costs by status, currency and organizer, oldest first, paged. */
  async list(q: CostListQuery = {}) {
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 25));
    const where = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.currency ? { currency: q.currency.toUpperCase() } : {}),
      ...(q.organizationId ? { organizationId: q.organizationId } : {}),
    };
    const [rows, total, counts] = await Promise.all([
      this.prisma.cancellationProcessingCost.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          status: true,
          costBearer: true,
          responsibility: true,
          currency: true,
          amountMinor: true,
          providerTaxMinor: true,
          source: true,
          note: true,
          attempts: true,
          lastAttemptAt: true,
          nextAttemptAt: true,
          pendingAlertedAt: true,
          resolvedAt: true,
          resolutionReason: true,
          evidenceRef: true,
          decidedAt: true,
          decisionReason: true,
          createdAt: true,
          refundId: true,
          organizationId: true,
          organization: { select: { name: true } },
          booking: {
            select: {
              id: true,
              reference: true,
              event: { select: { id: true, title: true } },
              eventSession: {
                select: { startsAt: true, cancellationReason: true, cancelledAt: true },
              },
            },
          },
          payment: { select: { provider: true, providerRef: true, amountMinor: true } },
        },
      }),
      this.prisma.cancellationProcessingCost.count({ where }),
      this.prisma.cancellationProcessingCost.groupBy({
        by: ['status'],
        where: {
          ...(q.currency ? { currency: q.currency.toUpperCase() } : {}),
          ...(q.organizationId ? { organizationId: q.organizationId } : {}),
        },
        _count: { _all: true },
      }),
    ]);
    const byStatus: Record<CostStatus, number> = {
      PENDING: 0,
      UNDECIDED: 0,
      CHARGED: 0,
      ABSORBED: 0,
    };
    for (const c of counts) byStatus[c.status as CostStatus] = c._count._all;
    return {
      data: rows.map((r) => ({ ...r, holdsBooking: holdsBooking(r as never) })),
      counts: byStatus,
      meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  /** PENDING costs, oldest first (kept for the existing API route). */
  listPending(take = 100) {
    return this.prisma.cancellationProcessingCost.findMany({
      where: { status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take,
      select: {
        id: true,
        bookingId: true,
        refundId: true,
        organizationId: true,
        costBearer: true,
        currency: true,
        note: true,
        attempts: true,
        lastAttemptAt: true,
        nextAttemptAt: true,
        pendingAlertedAt: true,
        createdAt: true,
        payment: { select: { provider: true, providerRef: true, amountMinor: true } },
      },
    });
  }

  /**
   * Enter the provider dashboard's figure for a cost whose figure is unknown, with the reference
   * it was read from. A PENDING cost becomes CHARGED (organizer) or ABSORBED (ETicketsGo); an
   * UNDECIDED one keeps waiting for its decision, now with the figure. Once: conditional on the
   * figure still being unknown.
   */
  async enterFeeByHand(
    costId: string,
    input: EnterFeeInput,
    actorUserId: string,
    now = new Date(),
  ) {
    const reason = this.requireReason(input.reason);
    if (!Number.isInteger(input.amountMinor) || input.amountMinor < 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The fee must be a whole number of minor units, zero or more.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const evidenceRef = input.evidenceRef.trim();
    if (!evidenceRef) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Give the provider dashboard reference the fee was read from.',
        HttpStatus.BAD_REQUEST,
      );
    }
    await this.assertIndependent(costId, actorUserId, 'ENTER_FEE');
    return this.prisma.$transaction(async (tx) => {
      const row = await this.loadForChange(tx, costId);
      if (input.amountMinor > row.payment.amountMinor) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'The fee cannot be more than the payment it was charged on.',
          HttpStatus.BAD_REQUEST,
        );
      }
      if (row.amountMinor !== null || (row.status !== 'PENDING' && row.status !== 'UNDECIDED')) {
        throw this.alreadySettled(row.status, 'Its fee is already known');
      }
      const next = statusFor(row.costBearer as CostBearer | null, true);
      const moved = await tx.cancellationProcessingCost.updateMany({
        where: { id: costId, status: row.status, costBearer: row.costBearer, amountMinor: null },
        data: {
          status: next,
          amountMinor: input.amountMinor,
          source: 'entered_by_finance',
          evidenceRef: evidenceRef.slice(0, 200),
          resolutionReason: reason.slice(0, 500),
          resolvedByUserId: actorUserId,
          resolvedAt: now,
          nextAttemptAt: null,
          ...(next !== 'UNDECIDED' ? { note: null } : {}),
        },
      });
      if (moved.count !== 1) throw this.alreadySettled(row.status, 'It changed meanwhile');
      await this.audit.recordInTransaction(tx, {
        actorUserId,
        organizationId: row.organizationId,
        action: 'CANCELLATION_COST_ENTERED',
        entityType: 'CancellationProcessingCost',
        entityId: row.id,
        metadata: {
          bookingId: row.bookingId,
          refundId: row.refundId,
          currency: row.currency,
          amountMinor: input.amountMinor,
          evidenceRef,
          from: row.status,
          to: next,
          costBearer: row.costBearer,
          reason,
        },
      });
      return tx.cancellationProcessingCost.findUniqueOrThrow({ where: { id: costId } });
    });
  }

  /**
   * An admin decides who bears an UNDECIDED cost: rule (d) after the fact. Once: conditional on the
   * row still being UNDECIDED with the figure it was read with, so deciding twice - or racing a
   * second admin - is refused and never re-decides who pays.
   */
  async decideByHand(costId: string, input: DecideInput, actorUserId: string, now = new Date()) {
    const reason = this.requireReason(input.reason);
    if (input.costBearer !== 'ORGANIZER' && input.costBearer !== 'PLATFORM') {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Choose who bears it: the organizer or ETicketsGo.',
        HttpStatus.BAD_REQUEST,
      );
    }
    await this.assertIndependent(costId, actorUserId, 'DECIDE');
    return this.prisma.$transaction(async (tx) => {
      const row = await this.loadForChange(tx, costId);
      if (row.status !== 'UNDECIDED') {
        throw this.alreadySettled(row.status, 'Who bears it is already decided');
      }
      const next = statusFor(input.costBearer, row.amountMinor !== null);
      const moved = await tx.cancellationProcessingCost.updateMany({
        where: { id: costId, status: 'UNDECIDED', costBearer: null, amountMinor: row.amountMinor },
        data: {
          status: next,
          costBearer: input.costBearer,
          decidedByUserId: actorUserId,
          decidedAt: now,
          decisionReason: reason.slice(0, 500),
          note: next === 'PENDING' ? "Waiting for the payment provider's actual fee." : null,
          ...(next === 'PENDING' ? {} : { resolvedAt: now }),
        },
      });
      if (moved.count !== 1) throw this.alreadySettled(row.status, 'It changed meanwhile');
      await this.audit.recordInTransaction(tx, {
        actorUserId,
        organizationId: row.organizationId,
        action: 'CANCELLATION_COST_DECIDED',
        entityType: 'CancellationProcessingCost',
        entityId: row.id,
        metadata: {
          bookingId: row.bookingId,
          refundId: row.refundId,
          currency: row.currency,
          costBearer: input.costBearer,
          amountMinor: row.amountMinor,
          to: next,
          reason,
        },
      });
      return tx.cancellationProcessingCost.findUniqueOrThrow({ where: { id: costId } });
    });
  }

  /**
   * Waive a cost the organizer would bear, or one nobody decided: ETicketsGo absorbs it (ABSORBED,
   * bearer PLATFORM, the figure kept when known). Not for a CHARGED cost - it may already be in a
   * payout - nor for one ETicketsGo already bears. Once: conditional on the state read.
   */
  async waiveByHand(
    costId: string,
    input: { reason: string },
    actorUserId: string,
    now = new Date(),
  ) {
    const reason = this.requireReason(input.reason);
    await this.assertIndependent(costId, actorUserId, 'WAIVE');
    return this.prisma.$transaction(async (tx) => {
      const row = await this.loadForChange(tx, costId);
      const waivable =
        row.status === 'UNDECIDED' || (row.status === 'PENDING' && row.costBearer === 'ORGANIZER');
      if (!waivable) throw this.alreadySettled(row.status, 'It can no longer be waived');
      const moved = await tx.cancellationProcessingCost.updateMany({
        where: {
          id: costId,
          status: row.status,
          costBearer: row.costBearer,
          amountMinor: row.amountMinor,
        },
        data: {
          status: 'ABSORBED',
          costBearer: 'PLATFORM',
          source: row.amountMinor === null ? 'waived_by_finance' : undefined,
          note: 'Waived by finance: ETicketsGo absorbs it.',
          resolutionReason: reason.slice(0, 500),
          resolvedByUserId: actorUserId,
          resolvedAt: now,
          nextAttemptAt: null,
        },
      });
      if (moved.count !== 1) throw this.alreadySettled(row.status, 'It changed meanwhile');
      await this.audit.recordInTransaction(tx, {
        actorUserId,
        organizationId: row.organizationId,
        action: 'CANCELLATION_COST_WAIVED',
        entityType: 'CancellationProcessingCost',
        entityId: row.id,
        metadata: {
          bookingId: row.bookingId,
          refundId: row.refundId,
          currency: row.currency,
          amountMinor: row.amountMinor,
          from: row.status,
          reason,
        },
      });
      return tx.cancellationProcessingCost.findUniqueOrThrow({ where: { id: costId } });
    });
  }

  private requireReason(raw: string): string {
    const reason = (raw ?? '').trim();
    if (reason.length < 10) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Say why, in at least 10 characters.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return reason;
  }

  /*
    Independence, the same rule as payout bank-account verification and settlement release
    (`independenceFailure`): a person who belongs to the organization the cost is charged to may
    not decide, enter or waive it, because each moves that organization's payout. There is no
    sole-operator exception: founder-operated mode never waives ORGANIZATION_MEMBER. Audited.
  */
  private async assertIndependent(costId: string, actorUserId: string, action: string) {
    const owner = await this.prisma.cancellationProcessingCost.findUnique({
      where: { id: costId },
      select: { organizationId: true },
    });
    if (!owner) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Cost not found.', HttpStatus.NOT_FOUND);
    }
    const memberships = await this.prisma.organizationMember.count({
      where: { organizationId: owner.organizationId, userId: actorUserId },
    });
    const failure = independenceFailure({
      actorUserId,
      savedByUserId: null,
      actorIsMember: memberships > 0,
    });
    if (!failure) return;
    await this.audit.record({
      actorUserId,
      organizationId: owner.organizationId,
      action: 'CANCELLATION_COST_RESOLVE_REFUSED',
      entityType: 'CancellationProcessingCost',
      entityId: costId,
      metadata: { reasonCode: failure, attempted: action },
    });
    throw new AppException(
      ErrorCodes.SEPARATION_OF_DUTIES,
      'You belong to this organization, so someone else must settle its processing cost.',
      HttpStatus.FORBIDDEN,
      { hold: failure, rule: 'COST_RESOLVER_INDEPENDENT', reason: failure },
    );
  }

  private async loadForChange(tx: Prisma.TransactionClient, costId: string) {
    const row = await tx.cancellationProcessingCost.findUnique({
      where: { id: costId },
      select: {
        id: true,
        status: true,
        costBearer: true,
        amountMinor: true,
        organizationId: true,
        bookingId: true,
        refundId: true,
        currency: true,
        payment: { select: { amountMinor: true } },
      },
    });
    if (!row) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Cost not found.', HttpStatus.NOT_FOUND);
    }
    return row;
  }

  private alreadySettled(status: string, why: string): AppException {
    return new AppException(
      ErrorCodes.CONFLICT,
      `${why} (this cost is ${status.toLowerCase()}); it can be settled only once. Reload the page.`,
      HttpStatus.CONFLICT,
    );
  }

  private async ask(row: {
    currency: string;
    payment: {
      provider: string;
      providerRef: string | null;
      processingFeeMinor: number | null;
      processingFeeTaxMinor: number | null;
    };
  }): Promise<
    | { kind: 'CHARGED'; amountMinor: number; taxMinor: number | null; source: string }
    | { kind: 'PENDING'; note: string }
  > {
    const p = row.payment;
    if (p.processingFeeMinor !== null && p.processingFeeMinor >= 0) {
      return {
        kind: 'CHARGED',
        amountMinor: p.processingFeeMinor,
        // The tax on the provider's fee, recorded with it at capture (null when it was not).
        taxMinor: p.processingFeeTaxMinor,
        source: 'payment_record',
      };
    }
    if (!p.providerRef) {
      return { kind: 'PENDING', note: 'The payment has no provider reference to ask about.' };
    }
    try {
      const fee = await this.payments.providerProcessingFee(p.providerRef, p.provider);
      if (fee.kind === 'NOT_YET') return { kind: 'PENDING', note: fee.reason };
      /*
        A fee in another currency than the booking (a Stripe account settling in USD for a CAD
        charge) is real, but it is not this booking's money: converting it would be our estimate.
        A person decides. The test provider states no currency because it charges nothing.
      */
      if (fee.currency && fee.currency !== row.currency.toUpperCase()) {
        return {
          kind: 'PENDING',
          note: `The provider's fee is in ${fee.currency} but the booking is in ${row.currency}; a person must decide.`,
        };
      }
      return {
        kind: 'CHARGED',
        amountMinor: fee.feeMinor,
        taxMinor: fee.taxMinor,
        source: fee.source,
      };
    } catch (err) {
      return {
        kind: 'PENDING',
        note: `The provider could not be asked: ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          500,
        ),
      };
    }
  }
}
