import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type PaymentEnv, type ReconciliationDiscrepancy } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { AppException, ErrorCodes } from '../../common/errors';
import { resolvePaymentEnv, type PaymentEnvName } from '../configuration/payment-environment';
import { PaymentProviderRegistry } from '../orchestration/provider-registry';
import {
  agingBuckets,
  detectDiscrepancies,
  discrepanciesToCsv,
  type DiscrepancyCandidate,
  type OurPayment,
  type OurRefund,
} from './discrepancy-detectors';
import { OpsAlertService } from '../../ops/alerts/ops-alert.service';
import { discrepancyOpenedAlert } from '../../ops/alerts/ops-alert-messages';

interface Actor {
  userId?: string;
  ip?: string | null;
}

/**
 * Discrepancies about a CUSTOMER'S MONEY held by the platform: captured, and applied to no
 * booking. Their only true resolutions are "refunded" or "the booking was restored", and both
 * are facts the provider and our records can prove - so a person cannot resolve or ignore one
 * by saying so. 2026-11-25: "Resolve" was pressed to mean "seen", and the queue then reported a
 * customer's ₹712.98 as dealt with while nothing had been refunded.
 */
export const MONEY_HELD_TYPES = ['PAYMENT_MISSING_INTERNALLY', 'DUPLICATE_CAPTURE'] as const;

/** Workflow states a person may set by acknowledging; later ones are set by the workflow. */
const ACKNOWLEDGE_FROM = [null, 'ACKNOWLEDGED'];

/**
 * Finance reconciliation + discrepancy queue (ADR-029). Detects differences between
 * our records and provider truth (+ internal invariants), files them into a triage
 * queue, and supports assignment / resolution / CSV export / aging. Financial
 * records are NEVER auto-corrected — resolution is a human, audited decision.
 */
@Injectable()
export class FinanceReconciliationService {
  private readonly env: PaymentEnvName;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly registry: PaymentProviderRegistry,
    config: ConfigService,
    // Optional so a hand-built service in a unit test needs no alert double.
    @Optional() private readonly alerts?: OpsAlertService,
  ) {
    this.env = resolvePaymentEnv(config.get<string>('APP_ENV'));
  }

  /** Detect discrepancies in a window and file new ones into the queue. */
  async detect(
    from: Date,
    to: Date,
    actor?: Actor,
  ): Promise<{ detected: number; created: number }> {
    const [payments, refunds] = await Promise.all([
      this.prisma.payment.findMany({
        where: {
          status: 'SUCCEEDED',
          createdAt: { gte: from, lte: to },
          providerRef: { not: null },
        },
        select: {
          bookingId: true,
          providerRef: true,
          provider: true,
          amountMinor: true,
          currency: true,
        },
      }),
      this.prisma.refund.findMany({
        where: { status: 'COMPLETED', createdAt: { gte: from, lte: to } },
        select: {
          bookingId: true,
          amountMinor: true,
          providerRef: true,
          booking: { select: { payment: { select: { amountMinor: true, provider: true } } } },
        },
      }),
    ]);

    const ourPayments: OurPayment[] = [];
    for (const p of payments) {
      const adapter = this.registry.get(p.provider);
      let providerStatus: OurPayment['providerStatus'] = undefined; // not looked up
      if (adapter?.getPayment && p.providerRef) {
        try {
          providerStatus = await adapter.getPayment(p.providerRef);
        } catch {
          providerStatus = null; // looked up + missing
        }
      }
      ourPayments.push({
        bookingId: p.bookingId,
        providerRef: p.providerRef ?? '',
        provider: p.provider,
        amountMinor: p.amountMinor,
        currency: p.currency,
        providerStatus,
      });
    }

    const ourRefunds: OurRefund[] = refunds.map((r) => ({
      bookingId: r.bookingId,
      provider: r.booking?.payment?.provider ?? 'unknown',
      providerRef: r.providerRef ?? '',
      amountMinor: r.amountMinor,
      paymentAmountMinor: r.booking?.payment?.amountMinor ?? 0,
    }));

    const candidates = detectDiscrepancies({ payments: ourPayments, refunds: ourRefunds });
    let created = 0;
    for (const c of candidates) {
      if (await this.fileDiscrepancy(c)) created += 1;
    }

    await this.audit.record({
      actorUserId: actor?.userId ?? null,
      ip: actor?.ip ?? null,
      action: 'PAYMENT_DISCREPANCY_DETECTION',
      entityType: 'ReconciliationDiscrepancy',
      metadata: {
        env: this.env,
        detected: candidates.length,
        created,
        from: from.toISOString(),
        to: to.toISOString(),
      },
    });
    return { detected: candidates.length, created };
  }

  /** Daily run for the current environment (last 25h to overlap the boundary). */
  async runDailyDetection(): Promise<{ detected: number; created: number }> {
    const to = new Date();
    const from = new Date(to.getTime() - 25 * 3600 * 1000);
    return this.detect(from, to);
  }

  /**
   * File one discrepancy into the triage queue, unless an open one already exists for the same
   * (env, type, entityRef). Public so a payment path that meets money it cannot apply — a
   * capture on an expired booking — files it the same way the daily detection would.
   */
  async fileDiscrepancy(c: DiscrepancyCandidate): Promise<boolean> {
    // Dedupe: never file a second open discrepancy for the same (env,type,entityRef).
    const existing = await this.prisma.reconciliationDiscrepancy.findFirst({
      where: {
        env: this.env as PaymentEnv,
        type: c.type,
        entityRef: c.entityRef,
        status: { in: ['OPEN', 'ASSIGNED'] },
      },
    });
    if (existing) return false;
    const row = await this.prisma.reconciliationDiscrepancy.create({
      data: {
        env: this.env as PaymentEnv,
        type: c.type,
        provider: c.provider,
        entityRef: c.entityRef,
        amountMinor: c.amountMinor,
        currency: c.currency,
        detail: c.detail,
      },
    });
    // Only a NEW open item alerts; the dedupe above already stopped repeats. Not awaited.
    void this.alerts?.notify(
      discrepancyOpenedAlert({
        discrepancyId: row?.id ?? 'unknown',
        type: c.type,
        provider: c.provider,
        entityRef: c.entityRef,
        amountMinor: c.amountMinor ?? null,
        currency: c.currency ?? null,
        env: this.env,
        detail: c.detail,
      }),
    );
    return true;
  }

  async list(
    filter: { status?: string; type?: string } = {},
  ): Promise<ReconciliationDiscrepancy[]> {
    return this.prisma.reconciliationDiscrepancy.findMany({
      where: {
        env: this.env as PaymentEnv,
        ...(filter.status ? { status: filter.status as never } : {}),
        ...(filter.type ? { type: filter.type as never } : {}),
      },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
  }

  async assign(id: string, userId: string, actor: Actor): Promise<ReconciliationDiscrepancy> {
    const row = await this.update(id, { status: 'ASSIGNED', assignedToUserId: userId });
    await this.record(actor, 'PAYMENT_DISCREPANCY_ASSIGNED', id, { assignedTo: userId });
    return row;
  }

  /**
   * Mark an item seen, with a note, without claiming anything about the money. The item stays
   * open. This is what "Resolve" was being used for.
   */
  async acknowledge(id: string, notes: string, actor: Actor): Promise<ReconciliationDiscrepancy> {
    const existing = await this.prisma.reconciliationDiscrepancy.findUnique({ where: { id } });
    if (!existing) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Discrepancy not found.', HttpStatus.NOT_FOUND);
    }
    const row = ACKNOWLEDGE_FROM.includes(existing.workflowState)
      ? await this.prisma.reconciliationDiscrepancy.update({
          where: { id },
          data: { workflowState: 'ACKNOWLEDGED' },
        })
      : existing;
    await this.record(actor, 'PAYMENT_DISCREPANCY_ACKNOWLEDGED', id, { notes });
    return row;
  }

  /**
   * Money items resolved or ignored WITHOUT provider evidence: the read-only audit that finds
   * every item closed the way the 2026-11-25 one was. Changes nothing.
   */
  async resolvedWithoutEvidence(): Promise<ReconciliationDiscrepancy[]> {
    return this.prisma.reconciliationDiscrepancy.findMany({
      where: {
        env: this.env as PaymentEnv,
        type: { in: [...MONEY_HELD_TYPES] },
        status: { in: ['RESOLVED', 'IGNORED'] },
        evidence: { equals: Prisma.DbNull },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Refuse to close a money item on a person's say-so. It closes itself, with evidence, when the
   * late-capture workflow sees the refund processed or the booking restored.
   */
  private async assertMayClose(id: string): Promise<void> {
    const existing = await this.prisma.reconciliationDiscrepancy.findUnique({ where: { id } });
    if (!existing) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Discrepancy not found.', HttpStatus.NOT_FOUND);
    }
    if (!(MONEY_HELD_TYPES as readonly string[]).includes(existing.type)) return;
    if (existing.evidence) return;
    throw new AppException(
      ErrorCodes.CONFLICT,
      'This is a customer payment the platform is still holding. It is resolved only when the ' +
        'payment provider confirms the refund, or the booking is restored, and then it resolves ' +
        'itself with that evidence. Use Acknowledge to mark it as seen, and the refund actions ' +
        'on this item to return the money.',
      HttpStatus.CONFLICT,
      { discrepancyId: id, type: existing.type },
    );
  }

  async resolve(id: string, notes: string, actor: Actor): Promise<ReconciliationDiscrepancy> {
    await this.assertMayClose(id);
    const row = await this.update(id, {
      status: 'RESOLVED',
      workflowState: 'FINANCIALLY_RESOLVED',
      resolutionNotes: notes,
      resolvedAt: new Date(),
    });
    await this.record(actor, 'PAYMENT_DISCREPANCY_RESOLVED', id, { notes });
    return row;
  }

  async ignore(id: string, notes: string, actor: Actor): Promise<ReconciliationDiscrepancy> {
    await this.assertMayClose(id);
    const row = await this.update(id, {
      status: 'IGNORED',
      resolutionNotes: notes,
      resolvedAt: new Date(),
    });
    await this.record(actor, 'PAYMENT_DISCREPANCY_IGNORED', id, { notes });
    return row;
  }

  async csv(filter: { status?: string; type?: string } = {}): Promise<string> {
    return discrepanciesToCsv(await this.list(filter));
  }

  async aging(): Promise<{ bucket: string; count: number }[]> {
    const open = await this.prisma.reconciliationDiscrepancy.findMany({
      where: { env: this.env as PaymentEnv, status: { in: ['OPEN', 'ASSIGNED'] } },
      select: { createdAt: true },
    });
    return agingBuckets(open, Date.now());
  }

  private async update(
    id: string,
    data: Record<string, unknown>,
  ): Promise<ReconciliationDiscrepancy> {
    const existing = await this.prisma.reconciliationDiscrepancy.findUnique({ where: { id } });
    if (!existing) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Discrepancy not found.', HttpStatus.NOT_FOUND);
    }
    return this.prisma.reconciliationDiscrepancy.update({ where: { id }, data });
  }

  private async record(
    actor: Actor,
    action: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      actorUserId: actor.userId,
      ip: actor.ip,
      action,
      entityType: 'ReconciliationDiscrepancy',
      entityId,
      metadata,
    });
  }
}
