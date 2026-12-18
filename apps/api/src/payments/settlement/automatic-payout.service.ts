import { Injectable, Logger, Optional } from '@nestjs/common';
import { RazorpayLinkedAccountService } from '../razorpay/razorpay-linked-account.service';
import { canTransitionSettlement, type SettlementStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { PayoutSettingsService } from '../../payouts/payout-settings.service';
import { payableEventWhere } from '../../payouts/payouts.service';
import { SettlementService } from './settlement.service';
import { TransferReaderRegistry } from './transfer-reader.registry';
import { RouteTransferService } from './route-transfer.service';
import {
  DISPUTE_BLOCK_REASON,
  OPEN_DISPUTE_STATUSES,
  providerAccountVerified,
} from './automatic-payout-rules';

export interface AutomaticPayoutRun {
  enabled: boolean;
  considered: number;
  released: number;
  waiting: number;
  failed: number;
  confirmed: number;
  recovered: number;
  holdsLifted: number;
  routeSettled: number;
  routeReversals: number;
  optedIn: number;
}

/** A recovery read waits this long so a slow-but-live release is not second-guessed mid-call. */
const RECOVERY_GRACE_MS = 5 * 60 * 1000;

/**
 * The automatic payout job (worker job `automatic-payouts`, every 15 minutes).
 *
 *   1. lift holds an open dispute put on, once no dispute is open any more
 *   2. release every AUTOMATIC settlement whose event finished, whose holding period passed,
 *      that has no open dispute and whose provider account is verified
 *   3. confirm transfers the provider has not confirmed yet (a missed webhook)
 *   4. recover transfers whose answer we never got, ONLY when the provider shows it sent exactly
 *      what we asked for - never by sending again
 *
 * Every money movement goes through `SettlementService` (Stripe) or `RouteTransferService`
 * (Razorpay), which carry every safeguard. This class decides WHEN, never HOW MUCH.
 * Off unless PAYOUT_EXECUTION_ENABLED and AUTOMATIC_PAYOUTS_ENABLED are both true.
 */
@Injectable()
export class AutomaticPayoutService {
  private readonly logger = new Logger(AutomaticPayoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: PayoutSettingsService,
    private readonly settlements: SettlementService,
    private readonly readers: TransferReaderRegistry,
    private readonly route: RouteTransferService,
    // Optional so hand-built test instances need not supply it; Nest always does.
    @Optional() private readonly linkedAccounts?: RazorpayLinkedAccountService,
  ) {}

  async run(now = new Date(), limit = 50): Promise<AutomaticPayoutRun> {
    const report: AutomaticPayoutRun = {
      enabled: this.settlements.automaticPayoutsEnabled,
      considered: 0,
      released: 0,
      waiting: 0,
      failed: 0,
      confirmed: 0,
      recovered: 0,
      holdsLifted: 0,
      routeSettled: 0,
      routeReversals: 0,
      optedIn: 0,
    };
    if (!report.enabled) return report;

    // Route accounts still waiting on Razorpay are re-read (a missed webhook costs one run).
    await this.linkedAccounts
      ?.refreshPending()
      .catch((err: unknown) =>
        this.logger.warn(`linked account refresh failed: ${(err as Error).message}`),
      );
    // Default-on: newly verified organizers are switched to automatic payouts here.
    report.optedIn = await this.settlements.optInVerifiedAccounts();
    report.holdsLifted = await this.liftDisputeHolds();
    await this.releaseDue(now, limit, report);
    report.confirmed = await this.confirmPending(limit);
    report.recovered = await this.recoverUnknown(now, limit);
    const route = await this.route.reconcile(limit);
    report.routeSettled = route.settled;
    report.routeReversals = route.reversals;
    return report;
  }

  /** Step 1: a hold that an open dispute placed comes off by itself once no dispute is open. */
  private async liftDisputeHolds(): Promise<number> {
    const blocked = await this.prisma.settlement.findMany({
      where: { payoutMode: 'AUTOMATIC', status: 'BLOCKED', blockedReason: DISPUTE_BLOCK_REASON },
      select: {
        id: true,
        eventId: true,
        organizationId: true,
        event: { select: { status: true } },
      },
      take: 100,
    });
    let lifted = 0;
    for (const s of blocked) {
      if (await this.hasOpenDispute(s.eventId)) continue;
      const to: SettlementStatus = s.event?.status === 'COMPLETED' ? 'ELIGIBLE' : 'HELD';
      const done = await this.prisma.settlement.updateMany({
        where: { id: s.id, status: 'BLOCKED', blockedReason: DISPUTE_BLOCK_REASON },
        data: { status: to, blockedReason: null },
      });
      if (done.count === 1) {
        lifted += 1;
        await this.audit.record({
          organizationId: s.organizationId,
          action: 'SETTLEMENT_HOLD_LIFTED',
          entityType: 'Settlement',
          entityId: s.id,
          metadata: { reason: 'no open dispute', automatic: true },
        });
      }
    }
    return lifted;
  }

  private async hasOpenDispute(eventId: string): Promise<boolean> {
    const open = await this.prisma.dispute.count({
      where: { eventId, status: { in: [...OPEN_DISPUTE_STATUSES] } },
    });
    return open > 0;
  }

  /** Step 2. */
  private async releaseDue(now: Date, limit: number, report: AutomaticPayoutRun): Promise<void> {
    const candidates = await this.prisma.settlement.findMany({
      where: {
        payoutMode: 'AUTOMATIC',
        OR: [
          { status: { in: ['PENDING', 'HELD', 'ELIGIBLE', 'APPROVED'] } },
          { status: 'FAILED', nextAutoAttemptAt: { lte: now } },
        ],
        // Cancelled shows never pay out; the money goes back to the buyers.
        event: { cancelledAt: null, status: { in: ['COMPLETED', 'ARCHIVED'] } },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        organizationId: true,
        eventId: true,
        provider: true,
        status: true,
        accountId: true,
      },
    });

    for (const s of candidates) {
      report.considered += 1;
      try {
        const ready = await this.isDue(s, now);
        if (!ready) {
          report.waiting += 1;
          continue;
        }
        await this.approveForRelease(s.id, s.status as SettlementStatus);
        // Stripe: a transfer now. Razorpay: release the Route holds. Both inside the release.
        await this.settlements.releaseAutomatically(s.id);
        report.released += 1;
      } catch (err) {
        // The release recorded the failure, scheduled the retry and alerted when it had to.
        report.failed += 1;
        this.logger.warn(
          `automatic release of settlement ${s.id} did not complete: ${(err as Error).message}`,
        );
      }
    }
  }

  /** Finished + held long enough + no open dispute + verified account + nothing unresolved. */
  private async isDue(
    s: {
      id: string;
      organizationId: string;
      eventId: string;
      provider: string;
      accountId: string | null;
    },
    now: Date,
  ): Promise<boolean> {
    const terms = await this.settings.effectiveFor(s.organizationId);
    const payable = await this.prisma.event.count({
      where: { id: s.eventId, ...payableEventWhere(now, terms.holdDays) },
    });
    if (payable === 0) return false;
    if (await this.hasOpenDispute(s.eventId)) return false;

    const account = await this.prisma.organizerPaymentAccount.findFirst({
      where: { organizationId: s.organizationId, provider: s.provider },
      select: { providerAccountId: true, onboardingStatus: true, payoutsEnabled: true },
    });
    if (!providerAccountVerified(s.provider, account)) return false;

    // An attempt whose outcome we do not know is answered by asking (step 4), never by resending.
    const unresolved = await this.prisma.settlementTransferAttempt.count({
      where: { settlementId: s.id, status: { in: ['UNKNOWN', 'REQUESTED'] } },
    });
    return unresolved === 0;
  }

  /** HELD/PENDING -> ELIGIBLE -> APPROVED, by the lifecycle guard, with no person as approver. */
  private async approveForRelease(id: string, status: SettlementStatus): Promise<void> {
    if (status === 'APPROVED' || status === 'FAILED') return;
    let from: SettlementStatus = status;
    for (const to of ['ELIGIBLE', 'APPROVED'] as SettlementStatus[]) {
      if (from === to) continue;
      if (!canTransitionSettlement(from, to)) {
        throw new Error(`settlement ${id} cannot move from ${from} to ${to}`);
      }
      const moved = await this.prisma.settlement.updateMany({
        where: { id, status: from },
        data: { status: to },
      });
      if (moved.count !== 1) throw new Error(`settlement ${id} changed while being approved`);
      from = to;
    }
  }

  /** Step 3: TRANSFERRED but not yet confirmed - ask the provider (the webhook may be lost). */
  private async confirmPending(limit: number): Promise<number> {
    const pending = await this.prisma.settlement.findMany({
      where: {
        payoutMode: 'AUTOMATIC',
        provider: 'stripe',
        status: { in: ['TRANSFERRED', 'PARTIALLY_REFUNDED'] },
        transferConfirmedAt: null,
        providerTransferId: { not: null },
      },
      select: {
        id: true,
        provider: true,
        providerTransferId: true,
        currency: true,
        connectedAccountId: true,
      },
      take: limit,
    });
    let confirmed = 0;
    for (const s of pending) {
      const reader = this.readers.for(s.provider);
      if (!reader) continue;
      const state = await reader.getTransferState({
        transferId: s.providerTransferId,
        idempotencyKey: '',
        amountMinor: 0,
        currency: s.currency,
        destinationAccountId: s.connectedAccountId,
      });
      if (state.disposition !== 'SENT') continue;
      const r = await this.settlements.confirmTransfer(s.providerTransferId!, {
        amountMinor: state.amountMinor,
        source: 'RECONCILIATION',
      });
      if (r === 'CONFIRMED') confirmed += 1;
    }
    return confirmed;
  }

  /** Step 4: an attempt we never heard back about. Applied ONLY on an exact SENT match. */
  private async recoverUnknown(now: Date, limit: number): Promise<number> {
    const attempts = await this.prisma.settlementTransferAttempt.findMany({
      where: {
        status: { in: ['UNKNOWN', 'REQUESTED'] },
        requestedAt: { lte: new Date(now.getTime() - RECOVERY_GRACE_MS) },
        settlement: { payoutMode: 'AUTOMATIC', status: 'FAILED', provider: 'stripe' },
      },
      include: { settlement: { select: { eventId: true, provider: true } } },
      take: limit,
    });
    let recovered = 0;
    for (const a of attempts) {
      const reader = this.readers.for(a.settlement.provider);
      if (!reader) continue;
      const state = await reader.getTransferState({
        transferId: a.providerTransferId,
        idempotencyKey: a.idempotencyKey,
        amountMinor: a.requestedMinor,
        currency: a.currency,
        destinationAccountId: a.destinationAccountId,
        transferGroup: `etg_event_${a.settlement.eventId}`,
        metadata: { settlementId: a.settlementId },
      });
      if (state.disposition !== 'SENT') continue;
      if (await this.settlements.applyRecoveredTransfer(a.id, state)) recovered += 1;
    }
    return recovered;
  }
}
