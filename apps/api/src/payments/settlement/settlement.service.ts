import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, type Settlement } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import {
  NotificationType,
  PaymentStatus,
  SettlementStatus,
  canTransitionSettlement,
  computeSettlementPayable,
  confirmedTotalMinor,
  isReleasableSettlementStatus,
  reversibleMinor,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { NotificationService } from '../../notifications/notification.service';
import { staffHolding } from '../../notifications/admin-audience.service';
import { AppException, ErrorCodes } from '../../common/errors';
import type { ReversalOutcome, TransferOutcome } from '../provider/payment-provider.interface';
import { redactProviderError } from '../provider/reversal-outcome';
import {
  reconcileTransferEvidence,
  type TransferEvidence,
  type ReconciliationOutcome,
} from './transfer-evidence';
import type { RequestUser } from '../../common/decorators';
import type { PaymentProvider } from '../provider/payment-provider.interface';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import { groupScopeWhere, type GroupScope } from '../../admin/group-scope';
import { countryWhere } from '../../admin/country-filter';
import { allOf, dayRangeWhere } from '../../admin/list-filters';
import { independenceFailure } from '../../payouts/payout-account-safety';
import { isActiveSuperAdmin } from '../../admin/self-approval';
import { lockPayoutGeneration } from '../../payouts/payout-generate-lock';
import { optInVerifiedAccounts } from './automatic-opt-in';
import {
  automaticPayoutModeFor,
  nextAutomaticAttempt,
  OPEN_DISPUTE_STATUSES,
  providerAccountVerified,
  standingPayoutCover,
} from './automatic-payout-rules';

const DEFAULT_CURRENCY = 'usd';
/** How long a provider still matches a repeated transfer request to its key (Stripe: 24 h), with margin. */
const REPLAY_KEY_WINDOW_MS = 23 * 60 * 60 * 1000;

/** A refund share written to a settlement's ledger, with the settlement as it was before. */
export interface RecordedRefund {
  settlement: Settlement;
  organizerShareMinor: number;
}

/** Payments whose money was captured, whatever has been refunded from them since. */
const CAPTURED_PAYMENT_STATUSES = [
  PaymentStatus.SUCCEEDED,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
];

/**
 * Settlement lifecycle (Separate Charges & Transfers). Organizer proceeds are HELD until
 * the event completes and are only moved by an authorised, idempotent release that
 * recomputes the payable amount immediately before the Stripe transfer. Refund/dispute
 * deductions are applied by the refund/dispute flows (M6) which adjust refundsMinor/
 * disputesMinor and, when funds already moved, reverse the transfer.
 */
import { TRANSFER_FAILURE_AUDIENCE } from './settlement-audience';
import { RouteTransferService } from './route-transfer.service';
export { TRANSFER_FAILURE_AUDIENCE };

@Injectable()
export class SettlementService {
  private readonly logger = new Logger(SettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly config: ConfigService,
    private readonly resolver: PaymentProviderResolver,
    /** Optional so the many hand-built test instances need not supply it; Nest always does. */
    @Optional() private readonly route?: RouteTransferService,
  ) {}

  /** The transfer-capable adapter for a settlement's provider (Stripe or Razorpay). */
  private adapterFor(provider: string): PaymentProvider {
    return this.resolver.get(provider);
  }

  /** Reserve basis points, per provider (Stripe uses its own key; Razorpay reuses it). */
  private reserveBps(): number {
    return this.config.get<number>('STRIPE_SETTLEMENT_RESERVE_BPS') ?? 0;
  }

  /**
   * Ensure the event's settlement exists and its gross ledger reflects the current
   * successful payments. Called on payment success (ledger accrual) and on event
   * completion (HELD → ELIGIBLE). Links each successful payment to the settlement.
   */
  async syncForEvent(eventId: string): Promise<{ id: string } | null> {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, organizationId: true, status: true },
    });
    if (!event) return null;

    /*
      Aggregate the organizer's eligible proceeds + platform fees from every CAPTURED payment,
      including those since refunded in part or in full.

      Gross is what was sold; refunds are deducted separately through `refundsMinor`. Reading
      SUCCEEDED only dropped a refunded payment out of gross while its refund was still in
      `refundsMinor`, so the same refund was deducted twice.
    */
    const paid = await this.prisma.payment.findMany({
      where: { status: { in: CAPTURED_PAYMENT_STATUSES }, booking: { eventId } },
      select: {
        id: true,
        organizerNetMinor: true,
        platformFeeMinor: true,
        currency: true,
        provider: true,
      },
    });
    const grossSalesMinor = paid.reduce((s, p) => s + p.organizerNetMinor, 0);
    const platformFeesMinor = paid.reduce((s, p) => s + p.platformFeeMinor, 0);
    const currency = (paid[0]?.currency ?? DEFAULT_CURRENCY).toLowerCase();
    // Provider is derived from the actual payments (INR→razorpay, USD→stripe).
    const providerName = paid[0]?.provider ?? 'stripe';

    const account = await this.prisma.organizerPaymentAccount.findUnique({
      where: {
        organizationId_provider: { organizationId: event.organizationId, provider: providerName },
      },
      select: {
        id: true,
        providerAccountId: true,
        automaticPayoutsAt: true,
        onboardingStatus: true,
        payoutsEnabled: true,
      },
    });

    const existing = await this.prisma.settlement.findUnique({
      where: { eventId_currency: { eventId, currency } },
    });

    // Event completed → at least ELIGIBLE (unless already further along or blocked).
    const eventComplete = event.status === 'COMPLETED';
    const nextStatus: SettlementStatus =
      existing && !['PENDING', 'HELD'].includes(existing.status)
        ? (existing.status as SettlementStatus)
        : eventComplete
          ? 'ELIGIBLE'
          : 'HELD';

    const settlement = await this.prisma.settlement.upsert({
      where: { eventId_currency: { eventId, currency } },
      create: {
        organizationId: event.organizationId,
        eventId,
        provider: providerName,
        currency,
        accountId: account?.id ?? null,
        connectedAccountId: account?.providerAccountId ?? null,
        grossSalesMinor,
        platformFeesMinor,
        status: nextStatus,
        /*
          Decided ONCE, here, and never by an update: an event's money belongs to the automatic
          path only if its very first captured payment arrived after the organizer was switched
          to automatic payouts. Anything older stays on the manual ledger. See
          `automaticPayoutModeFor`.
        */
        payoutMode: automaticPayoutModeFor({
          enabled: this.automaticPayoutsEnabled,
          provider: providerName,
          routeEnabled: this.config.get<boolean>('RAZORPAY_ROUTE_ENABLED') ?? false,
          account,
        }),
      },
      update: {
        provider: providerName,
        grossSalesMinor,
        platformFeesMinor,
        accountId: account?.id ?? null,
        connectedAccountId: account?.providerAccountId ?? null,
        status: nextStatus,
      },
    });

    // Link the event's captured payments to this settlement batch (idempotent).
    await this.prisma.payment.updateMany({
      where: {
        status: { in: CAPTURED_PAYMENT_STATUSES },
        booking: { eventId },
        settlementId: null,
      },
      data: { settlementId: settlement.id },
    });
    return { id: settlement.id };
  }

  /** Called (best-effort) when a payment succeeds so the ledger accrues immediately. */
  async onPaymentSucceeded(eventId: string): Promise<void> {
    try {
      const synced = await this.syncForEvent(eventId);
      /*
        India, automatic: hold the organizer's share of every captured payment in a Route
        transfer now, while the payment is fresh. Idempotent per payment; the release job runs
        `ensureHeld` again before paying out, so a miss here is caught there.
      */
      if (synced && this.route) {
        const s = await this.prisma.settlement.findUnique({
          where: { id: synced.id },
          select: { provider: true, payoutMode: true },
        });
        if (s?.provider === 'razorpay' && s.payoutMode === 'AUTOMATIC') {
          await this.route.ensureHeld(synced.id);
        }
      }
    } catch (err) {
      // Never block ticket issuance on settlement bookkeeping; the event-completion
      // sweep and admin view both re-sync.
      this.logger.warn(
        `Settlement accrual failed for event ${eventId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** Sweep: mark settlements ELIGIBLE once their event has completed. */
  async promoteCompletedEvents(limit = 100): Promise<{ promoted: number }> {
    const held = await this.prisma.settlement.findMany({
      where: { status: { in: ['PENDING', 'HELD'] }, event: { status: 'COMPLETED' } },
      select: { eventId: true },
      take: limit,
    });
    for (const s of held) await this.syncForEvent(s.eventId);
    return { promoted: held.length };
  }

  // ─── Admin actions ───

  async list(
    filter: {
      status?: SettlementStatus;
      organizationId?: string;
      eventId?: string;
      page?: number;
      pageSize?: number;
      country?: string;
      from?: string;
      to?: string;
    } & GroupScope,
  ) {
    const page = filter.page ?? 1;
    const pageSize = Math.min(filter.pageSize ?? 25, 100);
    const created = dayRangeWhere(filter.from, filter.to);
    const where = {
      /*
        Spread first so an explicit `organizationId`/`eventId` filter, which this queue already
        had, WINS over a grouping that names the same column. The two are the same question asked
        twice and the narrower answer is the one already on screen.
      */
      ...groupScopeWhere('settlements', filter),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.organizationId ? { organizationId: filter.organizationId } : {}),
      ...(filter.eventId ? { eventId: filter.eventId } : {}),
      /*
        The console's market and day window, in `AND` because the group scope can also name
        `event` and a spread would erase it. A read filter only: it decides which rows are listed,
        never anything about a settlement's money or state.
      */
      AND: allOf(
        countryWhere('settlements', filter.country),
        created ? { createdAt: created } : null,
      ),
    };
    const [rows, total] = await Promise.all([
      this.prisma.settlement.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { event: { select: { title: true } }, organization: { select: { name: true } } },
      }),
      this.prisma.settlement.count({ where }),
    ]);
    // `totalPages` too: the console pages with it, and without it the pager had nothing to show.
    return {
      data: rows,
      meta: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
    };
  }

  /*
    ── ONE EVENT'S MONEY, AS A PERSON READS IT ───────────────────────────────────────────
    The detail used to be the row plus each payment's id, amount and organizer net. Staff read
    "Platform fees" beside "Gross sales" and "Payable 0" and could not tell that the fees were
    paid by buyers on top of the ticket (never deducted: `computeSettlementPayable` reads
    organizer net, refunds, disputes and reserve only), that "gross" is already the organizer's
    share, or that "payable" is written only when a provider transfer is released - and that
    organizers are in fact paid by bank transfer from the Payouts ledger.

    Read only, and nothing here is a new figure: each booking's own columns, summed. The
    settlement's stored totals stay exactly as they are; the page shows both, so a disagreement
    between them would be visible rather than hidden.
  */
  async get(id: string) {
    const settlement = await this.prisma.settlement.findUnique({
      where: { id },
      include: {
        event: {
          select: {
            title: true,
            status: true,
            sessions: { select: { endsAt: true }, orderBy: { endsAt: 'desc' }, take: 1 },
          },
        },
        organization: { select: { name: true } },
        payments: {
          orderBy: { paidAt: 'asc' },
          select: {
            id: true,
            amountMinor: true,
            organizerNetMinor: true,
            platformFeeMinor: true,
            refundedMinor: true,
            status: true,
            provider: true,
            providerRef: true,
            paidAt: true,
            booking: {
              select: {
                id: true,
                reference: true,
                status: true,
                confirmedAt: true,
                feeMode: true,
                subtotalMinor: true,
                discountMinor: true,
                customerFeeMinor: true,
                organizerFeeMinor: true,
                taxMinor: true,
                _count: { select: { tickets: true } },
              },
            },
          },
        },
      },
    });
    if (!settlement)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Settlement not found.', HttpStatus.NOT_FOUND);

    const currency = settlement.currency.toUpperCase();
    const payments = settlement.payments.map((p) => ({
      id: p.id,
      amountMinor: p.amountMinor,
      organizerNetMinor: p.organizerNetMinor,
      platformFeeMinor: p.platformFeeMinor,
      refundedMinor: p.refundedMinor,
      status: p.status,
      provider: p.provider,
      providerRef: p.providerRef,
      paidAt: p.paidAt,
      booking: p.booking
        ? {
            id: p.booking.id,
            reference: p.booking.reference,
            status: p.booking.status,
            confirmedAt: p.booking.confirmedAt,
            feeMode: p.booking.feeMode,
            ticketCount: p.booking._count.tickets,
            subtotalMinor: p.booking.subtotalMinor,
            discountMinor: p.booking.discountMinor,
            customerFeeMinor: p.booking.customerFeeMinor,
            organizerFeeMinor: p.booking.organizerFeeMinor,
            taxMinor: p.booking.taxMinor,
          }
        : null,
    }));
    const sum = (pick: (p: (typeof payments)[number]) => number) =>
      payments.reduce((total, p) => total + pick(p), 0);

    /*
      The bank-transfer ledger's view of the same event: every manual payout that settled any
      of its bookings (by allocation), or that was raised for it before allocations existed.
    */
    const allocated = await this.prisma.payoutAllocation.groupBy({
      by: ['payoutId'],
      where: { eventId: settlement.eventId, currency },
      _sum: { allocatedNetMinor: true },
    });
    const allocatedBy = new Map(allocated.map((a) => [a.payoutId, a._sum.allocatedNetMinor ?? 0]));
    const ledger = await this.prisma.payout.findMany({
      where: {
        organizationId: settlement.organizationId,
        currency,
        OR: [{ id: { in: [...allocatedBy.keys()] } }, { eventId: settlement.eventId }],
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        status: true,
        netMinor: true,
        currency: true,
        createdAt: true,
        paidAt: true,
        paidReference: true,
      },
    });

    const { event, ...rest } = settlement;
    return {
      ...rest,
      event: event ? { title: event.title, status: event.status } : undefined,
      eventEndsAt: event?.sessions[0]?.endsAt ?? null,
      payments,
      breakdown: {
        ticketSalesMinor: sum((p) => p.booking?.subtotalMinor ?? 0),
        discountMinor: sum((p) => p.booking?.discountMinor ?? 0),
        customerFeesMinor: sum((p) => p.booking?.customerFeeMinor ?? 0),
        organizerFeesMinor: sum((p) => p.booking?.organizerFeeMinor ?? 0),
        taxMinor: sum((p) => p.booking?.taxMinor ?? 0),
        collectedMinor: sum((p) => p.amountMinor),
        refundedToBuyersMinor: sum((p) => p.refundedMinor),
        organizerNetMinor: sum((p) => p.organizerNetMinor),
        ticketCount: sum((p) => p.booking?.ticketCount ?? 0),
      },
      automaticTransfers: this.automaticTransfers(settlement),
      ledgerPayouts: ledger.map((p) => ({
        ...p,
        allocatedToEventMinor: allocatedBy.get(p.id) ?? null,
      })),
    };
  }

  /**
   * Whether a release of this settlement could move money at all, and if not, why - in the
   * words `release` itself would refuse with. Advisory: `release` re-checks everything.
   */
  private automaticTransfers(settlement: { provider: string; connectedAccountId: string | null }): {
    enabled: boolean;
    reason: string | null;
  } {
    if (!this.payoutExecutionEnabled) {
      return {
        enabled: false,
        reason:
          'Automatic payouts are switched off on this platform. The organizer is paid by bank transfer from Payouts; releasing this settlement would be refused and change nothing.',
      };
    }
    if (settlement.provider === 'razorpay') {
      const routeEnabled = this.config.get<boolean>('RAZORPAY_ROUTE_ENABLED') ?? false;
      if (!routeEnabled) {
        return {
          enabled: false,
          reason:
            'Razorpay Route is switched off, so rupee settlements cannot be transferred automatically. The organizer is paid by bank transfer from Payouts.',
        };
      }
    }
    if (!settlement.connectedAccountId) {
      return {
        enabled: false,
        reason: 'The organizer has no connected provider account to transfer to.',
      };
    }
    return { enabled: true, reason: null };
  }

  private async transition(
    id: string,
    to: SettlementStatus,
    actor: RequestUser,
    extra: Record<string, unknown> = {},
  ) {
    const settlement = await this.prisma.settlement.findUnique({ where: { id } });
    if (!settlement)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Settlement not found.', HttpStatus.NOT_FOUND);
    if (!canTransitionSettlement(settlement.status as SettlementStatus, to)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Settlement cannot move from ${settlement.status} to ${to}.`,
        HttpStatus.CONFLICT,
      );
    }
    const updated = await this.prisma.settlement.update({
      where: { id },
      data: { status: to, ...extra },
    });
    await this.audit.record({
      actorUserId: actor.id,
      organizationId: settlement.organizationId,
      action: `SETTLEMENT_${to}`,
      entityType: 'Settlement',
      entityId: id,
      metadata: { from: settlement.status, to },
    });
    return updated;
  }

  /**
   * Revert a release that was claimed (TRANSFER_PROCESSING) but cannot proceed (e.g.
   * Razorpay Route disabled / no linked account) → BLOCKED with a clear reason. No fake
   * transfer, no FAILED (this is a policy hold, not a transfer failure).
   */
  /**
   * Whether this platform may send money to organizers at all.
   *
   * Default OFF, and deliberately separate from everything about selling tickets. A controlled
   * launch wants customers buying while payouts stay manual, and that separation has to be one
   * explicit switch rather than an emergent property of which provider happens to be configured.
   */
  private get payoutExecutionEnabled(): boolean {
    const raw = this.config.get<string | boolean>('PAYOUT_EXECUTION_ENABLED');
    return raw === true || raw === 'true';
  }

  /** Automatic release after the hold. Needs payout execution on as well. Default OFF. */
  /** Default-on automatic payouts: switch verified, approved, not-switched-off accounts on. */
  optInVerifiedAccounts(scope: { organizationId?: string; limit?: number } = {}): Promise<number> {
    return optInVerifiedAccounts(this.prisma, this.config, this.audit, scope);
  }

  get automaticPayoutsEnabled(): boolean {
    const raw = this.config.get<string | boolean>('AUTOMATIC_PAYOUTS_ENABLED');
    return this.payoutExecutionEnabled && (raw === true || raw === 'true');
  }

  private async blockClaimed(
    actor: RequestUser | null,
    settlement: { id: string; organizationId: string },
    reason: string,
  ): Promise<never> {
    await this.prisma.settlement.update({
      where: { id: settlement.id },
      data: { status: 'BLOCKED', blockedReason: reason },
    });
    await this.audit.record({
      actorUserId: actor?.id,
      organizationId: settlement.organizationId,
      action: 'SETTLEMENT_BLOCKED',
      entityType: 'Settlement',
      entityId: settlement.id,
      metadata: { reason },
    });
    if (!actor) {
      // Nobody is waiting on an automatic release: the operator must hear that it stopped.
      await this.notifyAdmins({
        type: NotificationType.TRANSFER_FAILED,
        settlementId: settlement.id,
        error: reason,
      });
    }
    throw new AppException(ErrorCodes.CONFLICT, reason, HttpStatus.CONFLICT);
  }

  /**
   * Maker-checker for a release. The releaser must not be the person who approved the
   * settlement, and must not hold any membership in the organization being paid. Same rule and
   * reason codes as bank-account verification (`independenceFailure`). Refusals are audited,
   * because an attempt to release your own approval is exactly what an investigation looks for.
   */
  private async assertIndependentReleaser(
    actor: RequestUser,
    settlement: { id: string; organizationId: string; approvedByUserId: string | null },
  ): Promise<void> {
    const membership = await this.prisma.organizationMember.count({
      where: { organizationId: settlement.organizationId, userId: actor.id },
    });
    const failure = independenceFailure({
      actorUserId: actor.id,
      savedByUserId: settlement.approvedByUserId,
      actorIsMember: membership > 0,
    });
    if (!failure) return;
    // Owner policy 2026-12-15: an ACTIVE Super Admin may release a settlement they approved
    // (one operator). The provider's own rules still decide the transfer; membership still
    // refuses everyone. The audit trail names both the approver and the releaser.
    if (
      failure === 'SAME_PERSON' &&
      membership === 0 &&
      (await isActiveSuperAdmin(this.prisma, actor.id))
    ) {
      return;
    }
    await this.audit.record({
      actorUserId: actor.id,
      organizationId: settlement.organizationId,
      action: 'SETTLEMENT_TRANSFERRED',
      entityType: 'Settlement',
      entityId: settlement.id,
      metadata: { outcome: 'REFUSED', reasonCode: failure },
    });
    throw new AppException(
      ErrorCodes.SEPARATION_OF_DUTIES,
      failure === 'SAME_PERSON'
        ? 'You approved this settlement, so someone else must release it.'
        : 'You belong to this organization, so someone else must release its settlement.',
      HttpStatus.FORBIDDEN,
      { hold: failure, rule: 'SETTLEMENT_RELEASER_INDEPENDENT', reason: failure },
    );
  }

  approve(actor: RequestUser, id: string) {
    return this.transition(id, 'APPROVED', actor, { approvedByUserId: actor.id });
  }

  block(actor: RequestUser, id: string, reason: string) {
    return this.transition(id, 'BLOCKED', actor, { blockedReason: reason });
  }

  /**
   * Release an approved settlement: recompute the payable amount immediately before the
   * transfer, then move funds to the connected account. Idempotent — an atomic
   * APPROVED/FAILED → TRANSFER_PROCESSING claim ensures a single release, and the Stripe
   * idempotency key prevents a duplicate transfer even under a double call.
   */
  async release(actor: RequestUser, id: string, note?: string) {
    return this.releaseSettlement(actor, id, { note });
  }

  /**
   * The automatic release: the same code path as a staff release, with no person behind it.
   *
   * Owner rule 2026-12-17: once an event has finished and its holding period has passed, an
   * AUTOMATIC settlement is paid by the provider with no approval step. Everything that protects
   * the money still applies - the kill switches, the legal-identity hold, the ledger gate, the
   * atomic claim, the attempt record and the recomputed amount. Only the person is absent, so the
   * maker-checker rule (which is about two PEOPLE) does not apply and the audit names no actor.
   */
  async releaseAutomatically(id: string) {
    return this.releaseSettlement(null, id, { automatic: true });
  }

  private async releaseSettlement(
    actor: RequestUser | null,
    id: string,
    opts: { note?: string; automatic?: boolean },
  ) {
    const note = opts.note;
    const automatic = opts.automatic === true;
    const settlement = await this.prisma.settlement.findUnique({
      where: { id },
      // The event's title is for the organizer's payout email only.
      include: { event: { select: { title: true } } },
    });
    if (!settlement)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Settlement not found.', HttpStatus.NOT_FOUND);
    if (settlement.status === 'TRANSFERRED') {
      return settlement; // already released — idempotent no-op
    }
    if (!isReleasableSettlementStatus(settlement.status as SettlementStatus)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Settlement must be APPROVED before release (is ${settlement.status}).`,
        HttpStatus.CONFLICT,
      );
    }

    /*
      PAYOUT EXECUTION KILL SWITCH
      ----------------------------
      One switch that stops money leaving for organizers, whatever the provider, and WITHOUT
      touching ticket sales. Customers can keep buying, entitlement keeps accruing, Finance keeps
      showing what is owed - only the outbound transfer is refused.

      The gate that existed before this was `RAZORPAY_ROUTE_ENABLED`, which is provider-specific:
      a Stripe settlement had no payout-level switch at all, so an admin with PAYOUT_MANAGE could
      move real money with nothing but their own judgement in the way. For a controlled launch
      that is the wrong default.

      Refused BEFORE the atomic claim, and without changing the settlement, because "payouts are
      switched off" is a fact about the platform rather than something wrong with this
      settlement. Marking the row BLOCKED would conflate the two and leave a trail of blocked
      payouts that are not actually in trouble.
    */
    if (!this.payoutExecutionEnabled) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Automatic payout execution is switched off on this platform, so no transfer was ' +
          'attempted. What the organizer is owed is unaffected and remains visible in Finance.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      ── TWO PEOPLE FOR EVERY TRANSFER (AR-55) ──────────────────────────────────────────
      Whoever approved this settlement may not also release it, and nobody who belongs to the
      organization being paid may release it at all. The same maker-checker rule bank-account
      verification uses (`independenceFailure`), judged on identity rather than on a
      capability, so it holds for a super admin too. A refusal is audited and leaves the
      settlement exactly as it was.
    */
    if (actor) await this.assertIndependentReleaser(actor, settlement);
    if (automatic && settlement.payoutMode !== 'AUTOMATIC') {
      // Never: a manual settlement is paid from the Payout ledger, not by this job.
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This settlement is paid manually from Payouts, not automatically.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      ── WHOSE MONEY IT IS ─────────────────────────────────────────────────────────────
      A changed legal identity waits for an independent review before any money moves to the
      organizer - by this provider transfer exactly as by the payout ledger (markPaid). The
      settlement is left as it was and the refusal is audited.
    */
    const owner = await this.prisma.organization.findUnique({
      where: { id: settlement.organizationId },
      select: { legalIdentityStatus: true },
    });
    if (
      owner &&
      (owner.legalIdentityStatus === 'PENDING_REVIEW' ||
        owner.legalIdentityStatus === 'CHANGES_REQUESTED')
    ) {
      await this.audit.record({
        actorUserId: actor?.id,
        organizationId: settlement.organizationId,
        action: 'SETTLEMENT_RELEASE_REFUSED',
        entityType: 'Settlement',
        entityId: id,
        metadata: {
          reasonCode: 'IDENTITY_NOT_APPROVED',
          legalIdentityStatus: owner.legalIdentityStatus,
        },
      });
      throw new AppException(
        ErrorCodes.CONFLICT,
        "This settlement cannot be released: the organizer's legal details changed and have not been approved yet.",
        HttpStatus.CONFLICT,
        { hold: 'IDENTITY_NOT_APPROVED' },
      );
    }

    /*
      ── THE OTHER WAY AN ORGANIZER CAN ALREADY HAVE BEEN PAID ──────────────────────────
      This platform pays two ways: a provider transfer (here) and the `Payout` ledger, which
      records what is owed and is settled by a bank transfer somebody makes by hand. Nothing
      connected them, so an event's revenue could be transferred here AND recorded as owed
      there - and the second payment looks exactly like the first.

      A standing payout is a claim on this event's money: PENDING means somebody is about to
      transfer it by hand, PAID means they already have. Either way it is not ours to move
      again, so the release is refused with the payout named rather than blocked silently or
      transferred on top. An org-wide payout (`eventId: null`) covers every event the
      organization has, so it blocks this one too.

      Checked BEFORE the atomic claim below: a refusal must leave the settlement exactly as
      it was, not parked in TRANSFER_PROCESSING for an operator to unpick.

      The check and the claim run in ONE transaction holding the organization's
      `payout-generate` lock (AR-55). Without it a payout could be generated between the check
      and the claim: the generate would not yet see this settlement as claimed, this release
      would not yet see the payout, and both would pay the event.
    */
    const ledgerGate = await this.prisma.$transaction(async (tx) => {
      // Suspended organizers are paid by nobody, by any path.
      const org = await tx.organization.findUnique({
        where: { id: settlement.organizationId },
        select: { status: true },
      });
      if (org?.status === 'SUSPENDED') return 'SUSPENDED' as const;
      await lockPayoutGeneration(tx, settlement.organizationId);
      const standing = await tx.payout.findMany({
        where: {
          organizationId: settlement.organizationId,
          /*
            Payouts store the currency in upper case ('INR'), settlements in lower case ('inr').
            This compared them exactly, so the gate never matched anything and a manual payout
            could not stop a transfer. Both spellings, so it holds whichever way a row was written.
          */
          currency: { in: [settlement.currency.toLowerCase(), settlement.currency.toUpperCase()] },
          status: { in: ['PENDING', 'SCHEDULED', 'PAID'] },
          OR: standingPayoutCover(settlement),
        },
        select: { id: true, status: true, eventId: true, netMinor: true },
      });
      if (standing.length > 0) return standing;
      // Atomic claim so concurrent releases cannot both transfer.
      const claim = await tx.settlement.updateMany({
        where: { id, status: { in: ['APPROVED', 'FAILED'] } },
        data: { status: 'TRANSFER_PROCESSING' },
      });
      return claim.count === 1 ? null : 'LOST_CLAIM';
    });
    if (ledgerGate === 'SUSPENDED') {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'This organizer is suspended, so nothing can be paid out to them.',
        HttpStatus.FORBIDDEN,
      );
    }
    if (ledgerGate === 'LOST_CLAIM') {
      const current = await this.prisma.settlement.findUnique({ where: { id } });
      return current!;
    }
    if (ledgerGate) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'A payout already covers this revenue on the ledger. Settle or cancel it before releasing a transfer, or the organizer is paid twice.',
        HttpStatus.CONFLICT,
        { payoutIds: ledgerGate.map((payout) => payout.id) },
      );
    }

    // Provider-specific pre-checks. For Razorpay, Route must be enabled AND a linked
    // account must exist — otherwise the settlement is BLOCKED with a clear reason
    // (never a fake transfer). Stripe has no such gate here.
    if (settlement.provider === 'razorpay') {
      const routeEnabled = this.config.get<boolean>('RAZORPAY_ROUTE_ENABLED') ?? false;
      if (!routeEnabled) {
        return this.blockClaimed(
          actor,
          settlement,
          'Razorpay Route is not enabled; organizer payout is on hold.',
        );
      }
      if (!settlement.connectedAccountId) {
        return this.blockClaimed(
          actor,
          settlement,
          'No active Razorpay linked account for this organizer.',
        );
      }
    }
    const adapter = this.adapterFor(settlement.provider);

    /*
      ── RETRYING A TRANSFER WHOSE OUTCOME WE DO NOT KNOW ──────────────────────────────
      `FAILED` is releasable so a lost write can be recovered. But `release()` writes FAILED for
      EVERY error - an authoritative refusal, a timeout, a connection reset - so a settlement in
      FAILED without a `providerTransferId` is not a settlement we know did not pay. It is one
      whose outcome we never learned, and the organizer may already have the money.

      Retrying that is safe only if a replayed request would be deduplicated by the provider.
      This codebase already decided how to express that: ADR-043 gates automatic void and refund
      execution on `supportsIdempotentVoid` / `supportsIdempotentRefund`. The same rule had never
      been applied to transfers - the operation that moves the largest amount.

      `supportsIdempotentTransfer` describes OUR adapter. The Razorpay adapter accepts
      `idempotencyKey` and sends `account`, `amount`, `currency` and `notes` - the identity is
      discarded, so a replay is a second transfer. It declares false for that reason, which is a
      fact about our code and not a claim about Razorpay's API.

      A first attempt is unaffected. Only a replay is gated, and the settlement is left BLOCKED
      with a reason rather than silently stuck, because resolving it needs a person to establish
      what the provider actually did. See docs/guides/PROVIDER-EXECUTION-AND-RECONCILIATION.md.
    */
    /*
      What makes a release a REPLAY is an earlier attempt whose outcome is still unknown - not
      merely a settlement sitting in FAILED. Those were the same thing until the adapter could
      report a refusal: every failure, authoritative or not, produced FAILED with no transfer id.

      Now a FAILED attempt means the provider declined WITHOUT acting, so the question is
      settled and a later release is an ordinary first attempt. Gating it would strand a payout
      the provider simply refused - a closed destination account, say - behind manual review
      forever, on every provider that cannot deduplicate.

      Settlements released before the attempt table existed have no rows at all. For those the
      old, coarser test is still the only evidence available, and it stays conservative.
    */
    const unresolved = await this.prisma.settlementTransferAttempt.findMany({
      where: { settlementId: settlement.id, status: { in: ['UNKNOWN', 'REQUESTED'] } },
      orderBy: { requestedAt: 'asc' },
      select: { idempotencyKey: true, requestedAt: true },
    });
    const anyAttempts = await this.prisma.settlementTransferAttempt.count({
      where: { settlementId: settlement.id },
    });
    const isReplay =
      unresolved.length > 0 ||
      (anyAttempts === 0 && settlement.status === 'FAILED' && !settlement.providerTransferId);

    // Route releases make no transfer (they lift holds), so a transfer replay cannot arise there.
    const routeRelease =
      settlement.provider === 'razorpay' && settlement.payoutMode === 'AUTOMATIC';
    if (
      !routeRelease &&
      isReplay &&
      (automatic || !adapter.capabilities.supportsIdempotentTransfer)
    ) {
      return this.blockClaimed(
        actor,
        settlement,
        'A previous transfer attempt did not complete and its outcome is unknown. This provider ' +
          'cannot prove a repeated request would not pay twice, so the payout needs a person to ' +
          'confirm with the provider what happened.',
      );
    }

    /*
      ── A REPLAY REUSES EXACTLY THE UNRESOLVED KEY ─────────────────────────────────────
      An attempt that may have sent money (UNKNOWN or REQUESTED) under ANY key is the only
      identity a new request may carry: the provider then answers with that transfer instead of
      making a second one. That holds only while the provider still remembers the key (Stripe:
      24 hours) and only for one such identity. Two unresolved keys, or one too old to be
      deduplicated, need a person to establish with the provider what was sent.
    */
    let replayKey: string | null = null;
    if (!routeRelease && unresolved.length > 0) {
      const keys = new Set(unresolved.map((a) => a.idempotencyKey));
      const oldest = unresolved[0].requestedAt.getTime();
      if (keys.size > 1 || Date.now() - oldest > REPLAY_KEY_WINDOW_MS) {
        return this.blockClaimed(
          actor,
          settlement,
          'An earlier transfer attempt may have sent this money and the provider can no longer ' +
            'match a repeated request to it. Confirm with the provider what was sent before ' +
            'paying again.',
        );
      }
      replayKey = unresolved[0].idempotencyKey;
    }

    // Recompute payable immediately before transfer (deduct refunds/disputes/prior/reserve).
    const payable = computeSettlementPayable({
      grossOrganizerNetMinor: settlement.grossSalesMinor,
      refundsMinor: settlement.refundsMinor,
      disputesMinor: settlement.disputesMinor,
      priorTransferredMinor: settlement.transferredMinor,
      reserveBps: this.reserveBps(),
    });

    // Nothing to move (fully refunded / already transferred): close it out cleanly.
    if (payable.payableMinor <= 0) {
      const done = await this.prisma.settlement.update({
        where: { id },
        data: {
          status: 'TRANSFERRED',
          reserveMinor: payable.reserveMinor,
          payableMinor: 0,
          releasedAt: new Date(),
          // Nothing had to move, so there is nothing for a provider to confirm.
          transferConfirmedAt: new Date(),
        },
      });
      await this.audit.record({
        actorUserId: actor?.id,
        organizationId: settlement.organizationId,
        action: 'SETTLEMENT_RELEASED_ZERO',
        entityType: 'Settlement',
        entityId: id,
        metadata: { note, reserveMinor: payable.reserveMinor },
      });
      return done;
    }

    /*
      ── INDIA, AUTOMATIC: RELEASE THE HELD ROUTE TRANSFERS ──────────────────────────────
      The organizer's share of each payment has been with Razorpay, on hold, since capture
      (RouteTransferService.holdForPayment). Paying out is releasing those holds - not a new
      transfer - and only when the held amounts equal what the ledger says is payable.
    */
    if (routeRelease) {
      const result = this.route
        ? await this.route.releaseHeld(settlement.id, payable.payableMinor)
        : ({ kind: 'NOT_READY', message: 'Razorpay Route is not available.' } as const);
      if (result.kind !== 'RELEASED') {
        return this.failClaimed(actor, settlement, id, result.message, {
          automatic,
          indeterminate: result.kind === 'FAILED' ? result.indeterminate : false,
        });
      }
      const released = await this.prisma.$transaction(async (tx) => {
        const row = await tx.settlement.update({
          where: { id },
          data: {
            status: 'TRANSFERRED',
            reserveMinor: payable.reserveMinor,
            payableMinor: payable.payableMinor,
            // Absolute, from the transfer rows and confirmed reversals: see RouteTransferService.
            transferredMinor: result.transferredMinor,
            releasedMinor: result.releasedMinor,
            releasedAt: new Date(),
            /*
              Released, not yet paid: Razorpay accepted on_hold=false, but the money is the
              organizer's only once Razorpay reports each transfer settled. Reconciliation
              (RouteTransferService.reconcile) sets this when the last one is.
            */
            transferConfirmedAt: null,
            failureMessage: null,
            autoAttempts: 0,
            nextAutoAttemptAt: null,
          },
        });
        await this.notifyOrganizerInTransaction(tx, settlement.organizationId, {
          type: NotificationType.SETTLEMENT_RELEASED,
          settlementId: id,
          amountMinor: payable.payableMinor,
          currency: settlement.currency.toUpperCase(),
          eventTitle: settlement.event?.title ?? '',
        });
        return row;
      });
      await this.audit.record({
        actorUserId: actor?.id,
        organizationId: settlement.organizationId,
        action: 'SETTLEMENT_TRANSFERRED',
        entityType: 'Settlement',
        entityId: id,
        metadata: { route: true, amountMinor: payable.payableMinor, note, automatic },
      });
      return released;
    }

    if (!settlement.connectedAccountId || !adapter.createTransfer) {
      // Cannot transfer without a destination — revert to FAILED for ops.
      await this.prisma.settlement.update({
        where: { id },
        data: {
          status: 'FAILED',
          failureMessage: 'No connected account / provider transfer support.',
        },
      });
      throw new AppException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'This settlement has no connected account to receive the transfer.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      ── A REFUSAL IS FINAL FOR ITS KEY ──────────────────────────────────────────────────
      Stripe stores the answer to a keyed request, refusals included, and replays it for 24
      hours: a retry under the same key after "insufficient funds" gets "insufficient funds"
      back even once the balance is there (seen on QA, 2026-12-17). A FAILED attempt is a
      definite refusal - nothing moved - so the next attempt asks again under a new key. Any
      attempt that is not FAILED (in flight, unknown, sent) keeps the original key, so a replay
      of an operation that may have succeeded still presents the same identity.
    */
    const baseKey = `settlement_${settlement.id}_${settlement.transferredMinor}`;
    const keyed = await this.prisma.settlementTransferAttempt.findMany({
      where: {
        settlementId: settlement.id,
        OR: [{ idempotencyKey: baseKey }, { idempotencyKey: { startsWith: `${baseKey}_retry` } }],
      },
      select: { idempotencyKey: true, status: true },
    });
    const refusedOnly = keyed.length > 0 && keyed.every((a) => a.status === 'FAILED');
    const idempotencyKey = replayKey ?? (refusedOnly ? `${baseKey}_retry${keyed.length}` : baseKey);

    /*
      ── THE SAME IDENTITY MUST MEAN THE SAME REQUEST ──────────────────────────────────
      The key is derived from the settlement and its prior transferred amount, so a replay
      presents the SAME identity - that is what makes recovery possible. But the AMOUNT is
      computed from `refundsMinor` and `disputesMinor` too, and those can move while a crashed
      attempt is being recovered. A refund landing in that window produces the same identity
      carrying a different amount.

      Nobody should have to know what a given provider does with that. Stripe rejects it;
      Razorpay's behaviour is unverified and is not guessed at here. So ETicketsGo refuses it
      itself: a changed amount is a DIFFERENT operation, and reusing the old identity for it
      would make the two indistinguishable to the provider and to us.
    */
    const priorAttempts = await this.prisma.settlementTransferAttempt.findMany({
      where: { settlementId: settlement.id, idempotencyKey },
      select: { id: true, requestedMinor: true, status: true },
    });
    const incompatible = priorAttempts.find((a) => a.requestedMinor !== payable.payableMinor);
    if (incompatible) {
      return this.blockClaimed(
        actor,
        settlement,
        `A previous attempt to pay out this settlement asked for a different amount ` +
          `(${incompatible.requestedMinor} vs ${payable.payableMinor}). Retrying would reuse one ` +
          `payment identity for two different requests, so this needs a person to confirm with ` +
          `the provider what was actually sent.`,
      );
    }

    /*
      Durable intent, COMMITTED before anything leaves this process - the same order the reversal
      path has used since it was built. If this process dies during the provider call, this row
      is the only thing that says ETicketsGo asked for money to move at all.
    */
    const attempt = await this.prisma.settlementTransferAttempt.create({
      data: {
        settlementId: settlement.id,
        requestedMinor: payable.payableMinor,
        currency: settlement.currency,
        provider: settlement.provider,
        destinationAccountId: settlement.connectedAccountId,
        idempotencyKey,
        status: 'REQUESTED',
      },
    });

    /*
      The provider call, with NO transaction open, in exactly the shape the reversal path uses.
      An adapter that throws rather than returning an outcome tells us nothing about whether it
      acted, so a throw becomes INDETERMINATE rather than a failure - a failure invites a retry
      of an operation that may have succeeded.
    */
    let outcome: TransferOutcome;
    try {
      outcome = await adapter.createTransfer!({
        amountMinor: payable.payableMinor,
        currency: settlement.currency,
        destinationAccountId: settlement.connectedAccountId,
        transferGroup: `etg_event_${settlement.eventId}`,
        // Deterministic key: a re-run of the same settlement release never double-pays.
        idempotencyKey,
        metadata: { settlementId: settlement.id, eventId: settlement.eventId },
      });
    } catch (err) {
      outcome = { kind: 'INDETERMINATE', raw: redactProviderError(err) };
    }

    /*
      WHAT THE ANSWER PROVED
      ----------------------
      A refusal the provider made BEFORE acting is now distinguishable from a timeout where it
      may have acted anyway. Those two must not share a record: one is safely retryable, the
      other is a question only the provider can answer.

      Exhausted deliberately. The compiler refuses a new outcome kind that nothing handles,
      which is what stops an answer being quietly discarded the way the old status field was.
    */
    if (outcome.kind === 'REFUSED' || outcome.kind === 'INDETERMINATE') {
      /*
        The discriminant has to be the condition itself, or TypeScript cannot narrow the union.

        An INDETERMINATE outcome still carries the cause in its redacted `raw`, and an operator
        reading this row needs it - "no usable answer" alone does not say whether to look at the
        network or at the provider. The redaction is what keeps keys and customer detail out.
      */
      const cause =
        outcome.kind === 'INDETERMINATE'
          ? ((outcome.raw as { message?: unknown } | null)?.message ?? '')
          : '';
      const message =
        outcome.kind === 'INDETERMINATE'
          ? `No usable answer from the provider; it may or may not have sent the money${
              typeof cause === 'string' && cause ? `: ${cause}` : '.'
            }`
          : `${outcome.code}: ${outcome.message}`;
      const indeterminate = outcome.kind === 'INDETERMINATE';

      if (outcome.kind === 'REFUSED' && replayKey) {
        // A refusal under the same key settles the earlier unknown attempts too: the provider
        // would have answered with their transfer had any of them gone through.
        await this.prisma.settlementTransferAttempt.updateMany({
          where: {
            settlementId: settlement.id,
            idempotencyKey,
            status: { in: ['UNKNOWN', 'REQUESTED'] },
            id: { not: attempt.id },
          },
          data: { status: 'FAILED', lastError: 'Resolved by a refused replay under the same key' },
        });
      }
      await this.prisma.settlementTransferAttempt.update({
        where: { id: attempt.id },
        data: {
          /*
            REFUSED is authoritative - the provider declined without acting - so the attempt is
            FAILED and there is nothing for a reconciliation worker to resolve. INDETERMINATE
            keeps UNKNOWN, because the money may already be with the organizer and only the
            provider can settle the question.
          */
          status: indeterminate ? 'UNKNOWN' : 'FAILED',
          lastError: message.slice(0, 500),
          syncResponse: outcome.raw as never,
          respondedAt: new Date(),
        },
      });
      return this.failClaimed(actor, settlement, id, message, {
        automatic,
        indeterminate,
      });
    }

    try {
      const transfer = outcome;
      /*
        The release and the organizer being told about it, in one transaction.

        This was a bare `settlement.update` followed by a notification, and a payout is the
        one message an organizer definitely goes looking for: the money has left this
        platform, and if the notice is lost in the window between the two statements, nothing
        records that it was owed and nothing retries it. Wrapping it is the smallest change
        that makes the two facts inseparable.

        The transfer itself is NOT in here and cannot be -- it already happened, at the
        provider, above. What this transaction covers is the platform's own record of it and
        the notice about it, which is exactly the pair that must not come apart.
      */
      const released = await this.prisma.$transaction(async (tx) => {
        const row = await tx.settlement.update({
          where: { id },
          data: {
            status: 'TRANSFERRED',
            providerTransferId: transfer.transferId,
            reserveMinor: payable.reserveMinor,
            payableMinor: payable.payableMinor,
            /*
              An INCREMENT, not `snapshot + payable`. The atomic claim stops a second release
              racing this one, but it does not stop a REVERSAL: `reverseIfTransferred` gates on
              `providerTransferId`, not on status, so a refund arriving during an incremental
              release decrements `transferredMinor` while this transaction is in flight. An
              absolute write computed from the pre-transfer snapshot silently undid that
              decrement - money that had been clawed back reappeared as still held, breaking the
              very invariant below.
            */
            transferredMinor: { increment: payable.payableMinor },
            /*
              The other half of the schema invariant
              `transferredMinor == releasedMinor - Sum(confirmed reversals)`. Only the decrement
              was ever implemented, so this field sat at 0 for every row ever written, and the
              two readers that consume it fell through `releasedMinor || transferredMinor` on
              every call - not just for the pre-ledger rows that fallback was written for.

              That is not only a reporting gap. `reversibleMinor` clamps a claw-back to
              `released - Sum(confirmed)`, so with the fallback supplying a `transferredMinor`
              that confirmed reversals have ALREADY decremented, the confirmed total was
              subtracted twice and the second reversal of any settlement was silently refused.
              See docs/guides/SETTLEMENT-RELEASE-LIFECYCLE.md.

              It increments rather than assigns because a settlement can be released more than
              once - step 6 computes an incremental payable from `priorTransferredMinor`, and
              what went out cumulatively is the question this field answers.
            */
            releasedMinor: { increment: payable.payableMinor },
            releasedAt: new Date(),
            failureMessage: null,
            /*
              Paid only on provider evidence. Stripe's transfer carries a balance transaction
              when the money has moved into the connected account; without it (or for a
              provider whose answer cannot prove it) the settlement waits for the webhook or the
              reconciliation pass to confirm.
            */
            transferConfirmedAt: transfer.confirmed ? new Date() : null,
            autoAttempts: 0,
            nextAutoAttemptAt: null,
          },
        });
        /*
          In the SAME transaction as the money. An attempt that says SUCCEEDED while the
          settlement does not, or the reverse, would be a disagreement invented by our own
          write ordering rather than by anything the provider did.
        */
        await tx.settlementTransferAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'SUCCEEDED',
            providerTransferId: transfer.transferId,
            respondedAt: new Date(),
          },
        });
        // A replay answered with the original transfer resolves the attempts it replayed.
        if (replayKey)
          await tx.settlementTransferAttempt.updateMany({
            where: {
              settlementId: id,
              idempotencyKey,
              status: { in: ['UNKNOWN', 'REQUESTED'] },
              id: { not: attempt.id },
            },
            data: {
              status: 'SUCCEEDED',
              providerTransferId: transfer.transferId,
              respondedAt: new Date(),
            },
          });
        await this.notifyOrganizerInTransaction(tx, settlement.organizationId, {
          type: NotificationType.SETTLEMENT_RELEASED,
          settlementId: id,
          amountMinor: payable.payableMinor,
          currency: settlement.currency.toUpperCase(),
          eventTitle: settlement.event?.title ?? '',
        });
        return row;
      });
      await this.audit.record({
        actorUserId: actor?.id,
        organizationId: settlement.organizationId,
        action: 'SETTLEMENT_TRANSFERRED',
        entityType: 'Settlement',
        entityId: id,
        metadata: {
          transferId: transfer.transferId,
          amountMinor: payable.payableMinor,
          note,
          automatic,
          confirmed: transfer.confirmed === true,
        },
      });
      return released;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Transfer failed.';
      /*
        THE PROVIDER ACCEPTED; OUR OWN PERSISTENCE DID NOT
        --------------------------------------------------
        Only reachable after an ACCEPTED outcome, so this is not the provider failing - it is us
        failing to record that it agreed. The money may well be moving.

        UNKNOWN therefore, and never FAILED. The SETTLEMENT keeps its coarse FAILED status,
        which is a true statement about this release not completing and whose meaning other code
        depends on; the attempt row is where the uncertainty lives.
      */
      await this.prisma.settlementTransferAttempt.update({
        where: { id: attempt.id },
        data: {
          status: 'UNKNOWN',
          lastError: message.slice(0, 500),
          respondedAt: new Date(),
        },
      });
      return this.failClaimed(actor, settlement, id, message, {
        automatic,
        indeterminate: true,
      });
    }
  }

  /**
   * Record that a release did not complete, and say so loudly.
   *
   * Shared by both ways that can happen - the provider declining or not answering, and our own
   * persistence failing after it agreed - so the audit trail and the admin notice cannot drift
   * apart between them. The ATTEMPT row is written by the caller, because only the caller knows
   * what the answer actually proved.
   */
  private async failClaimed(
    actor: RequestUser | null,
    settlement: { organizationId: string; autoAttempts?: number },
    id: string,
    message: string,
    opts: { automatic?: boolean; indeterminate?: boolean } = {},
  ): Promise<never> {
    /*
      An automatic release retries on its own, with backoff, so the operator is told once - when
      the retries run out, or at once when the outcome is unknown (that one is never retried; a
      person has to establish what the provider did). A staff release reports every failure, as
      it always has: the person who pressed the button is waiting for the answer.
    */
    const attempts = (settlement.autoAttempts ?? 0) + 1;
    const retry = opts.automatic ? nextAutomaticAttempt(attempts, new Date()) : null;
    const alert = !opts.automatic || opts.indeterminate === true || retry === null;
    await this.prisma.settlement.update({
      where: { id },
      data: {
        status: 'FAILED',
        failureMessage: message.slice(0, 500),
        ...(opts.automatic
          ? {
              autoAttempts: attempts,
              nextAutoAttemptAt: opts.indeterminate ? null : retry,
              ...(alert ? { autoAlertedAt: new Date() } : {}),
            }
          : {}),
      },
    });
    await this.audit.record({
      actorUserId: actor?.id,
      organizationId: settlement.organizationId,
      action: 'SETTLEMENT_TRANSFER_FAILED',
      entityType: 'Settlement',
      entityId: id,
      metadata: {
        error: message,
        ...(opts.automatic ? { automatic: true, attempts, nextAttemptAt: retry } : {}),
      },
    });
    if (alert) {
      await this.notifyAdmins({
        type: NotificationType.TRANSFER_FAILED,
        settlementId: id,
        error: message,
      });
    }
    throw new AppException(
      ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
      `Settlement transfer failed: ${message}`,
      HttpStatus.BAD_GATEWAY,
    );
  }

  // ─── Automatic payouts: operator actions and provider confirmation ───

  /**
   * Lift a hold. A settlement an operator (or an open dispute) BLOCKED goes back to waiting:
   * HELD, or ELIGIBLE if its event has completed. For an AUTOMATIC settlement the job then pays
   * it once the event and holding period allow; nothing is sent by this call.
   */
  async releaseHold(actor: RequestUser, id: string, note?: string) {
    await this.assertSuperAdmin(actor);
    const settlement = await this.prisma.settlement.findUnique({
      where: { id },
      include: { event: { select: { status: true } } },
    });
    if (!settlement)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Settlement not found.', HttpStatus.NOT_FOUND);
    if (settlement.status !== 'BLOCKED') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Only a settlement on hold can be released from hold (is ${settlement.status}).`,
        HttpStatus.CONFLICT,
      );
    }
    await this.refuseWhileDisputed(settlement.eventId);
    const to: SettlementStatus = settlement.event?.status === 'COMPLETED' ? 'ELIGIBLE' : 'HELD';
    return this.transition(id, to, actor, {
      blockedReason: null,
      autoAttempts: 0,
      nextAutoAttemptAt: null,
      ...(note ? { failureMessage: null } : {}),
    });
  }

  /**
   * Hold release, Pay now and the automatic-payout switch are Super Admin decisions: one person,
   * no second approver, so the role is read from the database (active, still Super Admin) rather
   * than trusted from the session.
   */
  private async assertSuperAdmin(actor: RequestUser) {
    if (!(await isActiveSuperAdmin(this.prisma, actor.id))) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'Only an active Super Admin can do this.',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  /**
   * A payment of this event is disputed and the dispute is still open: what it will cost is not
   * known yet, so nobody lifts the hold or pays early. It lifts itself once the dispute closes.
   */
  private async refuseWhileDisputed(eventId: string | null) {
    if (!eventId) return;
    const open = await this.prisma.dispute.count({
      where: { eventId, status: { in: [...OPEN_DISPUTE_STATUSES] } },
    });
    if (open > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'A payment for this event is disputed and the dispute is still open. It is paid once the ' +
          'dispute is resolved.',
        HttpStatus.CONFLICT,
      );
    }
  }

  /**
   * Super Admin "pay now" for an AUTOMATIC settlement: release it immediately instead of waiting
   * for the job, without waiting out the holding period (an early payout). The show must still
   * be over and not cancelled - paying for a show that has not happened is the exact risk the
   * hold exists for. Every release safeguard applies; the operator is recorded as approver and
   * releaser.
   */
  async payNow(actor: RequestUser, id: string, note?: string) {
    await this.assertSuperAdmin(actor);
    const settlement = await this.prisma.settlement.findUnique({
      where: { id },
      include: {
        event: {
          select: {
            status: true,
            cancelledAt: true,
            sessions: { select: { endsAt: true }, orderBy: { endsAt: 'desc' }, take: 1 },
          },
        },
      },
    });
    if (!settlement)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Settlement not found.', HttpStatus.NOT_FOUND);
    if (settlement.payoutMode !== 'AUTOMATIC') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This settlement is paid manually from Payouts. Pay it there.',
        HttpStatus.CONFLICT,
      );
    }
    const ev = settlement.event;
    const lastEnd = ev?.sessions[0]?.endsAt ?? null;
    const finished =
      !!ev &&
      ['COMPLETED', 'ARCHIVED'].includes(ev.status) &&
      !ev.cancelledAt &&
      (!lastEnd || lastEnd.getTime() <= Date.now());
    if (!finished) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'The event has not finished (or was cancelled), so it cannot be paid out yet.',
        HttpStatus.CONFLICT,
      );
    }
    await this.refuseWhileDisputed(settlement.eventId);
    if (settlement.status === 'HELD' || settlement.status === 'PENDING') {
      await this.transition(id, 'ELIGIBLE', actor);
    }
    const current = await this.prisma.settlement.findUnique({ where: { id } });
    if (current && (current.status === 'ELIGIBLE' || current.status === 'FAILED')) {
      if (current.status === 'ELIGIBLE') {
        await this.transition(id, 'APPROVED', actor, { approvedByUserId: actor.id });
      } else {
        await this.prisma.settlement.update({
          where: { id },
          data: { approvedByUserId: actor.id },
        });
      }
    }
    return this.releaseSettlement(actor, id, { note });
  }

  /**
   * Switch automatic payouts on or off for one organizer's provider account (Super Admin).
   *
   * ON needs a provider-verified account. It applies to settlements created FROM NOW ON only:
   * nothing already sold, owed or paid moves to the automatic path. OFF stops new events being
   * automatic; events already automatic stay automatic (their money is already claimed by that
   * path and switching them back could pay them twice) - hold them individually instead.
   */
  async setAutomaticPayouts(
    actor: RequestUser,
    organizationId: string,
    provider: string,
    enabled: boolean,
  ) {
    await this.assertSuperAdmin(actor);
    const account = await this.prisma.organizerPaymentAccount.findUnique({
      where: { organizationId_provider: { organizationId, provider } },
    });
    if (!account) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'This organizer has no account with that provider yet.',
        HttpStatus.NOT_FOUND,
      );
    }
    if (enabled && !providerAccountVerified(provider, account)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'The provider has not verified this account yet, so automatic payouts cannot be switched on.',
        HttpStatus.CONFLICT,
      );
    }
    const updated = await this.prisma.organizerPaymentAccount.update({
      where: { id: account.id },
      /*
        OFF is remembered (automaticPayoutsOffAt) so the default-on opt-in never switches the
        organizer back on by itself; ON clears it.
      */
      data: enabled
        ? {
            automaticPayoutsAt: account.automaticPayoutsAt ?? new Date(),
            automaticPayoutsById: actor.id,
            automaticPayoutsOffAt: null,
            automaticPayoutsOffById: null,
          }
        : {
            automaticPayoutsAt: null,
            automaticPayoutsById: actor.id,
            automaticPayoutsOffAt: new Date(),
            automaticPayoutsOffById: actor.id,
          },
    });
    await this.audit.record({
      actorUserId: actor.id,
      organizationId,
      action: enabled ? 'AUTOMATIC_PAYOUTS_ENABLED' : 'AUTOMATIC_PAYOUTS_DISABLED',
      entityType: 'OrganizerPaymentAccount',
      entityId: account.id,
      metadata: { provider },
    });
    return {
      organizationId,
      provider,
      automaticPayoutsAt: updated.automaticPayoutsAt,
      platformEnabled: this.automaticPayoutsEnabled,
    };
  }

  /** Admin read: automatic payout state per provider account of one organizer. */
  async automaticPayoutsFor(organizationId: string) {
    const accounts = await this.prisma.organizerPaymentAccount.findMany({
      where: { organizationId, provider: { in: ['stripe', 'razorpay'] } },
      select: {
        provider: true,
        providerAccountId: true,
        onboardingStatus: true,
        payoutsEnabled: true,
        automaticPayoutsAt: true,
        automaticPayoutsOffAt: true,
        accountSource: true,
      },
    });
    const counts = await this.prisma.settlement.groupBy({
      by: ['payoutMode'],
      where: { organizationId },
      _count: { _all: true },
    });
    return {
      organizationId,
      platformEnabled: this.automaticPayoutsEnabled,
      routeEnabled: this.config.get<boolean>('RAZORPAY_ROUTE_ENABLED') ?? false,
      settlements: Object.fromEntries(counts.map((c) => [c.payoutMode, c._count._all])),
      providers: accounts.map((a) => ({
        provider: a.provider,
        verified: providerAccountVerified(a.provider, a),
        onboardingStatus: a.onboardingStatus,
        automaticPayoutsAt: a.automaticPayoutsAt,
        switchedOffAt: a.automaticPayoutsOffAt,
        accountId: a.providerAccountId,
        accountSource: a.accountSource,
      })),
    };
  }

  /**
   * The provider confirmed a transfer we recorded as sent (Stripe `transfer.created` webhook or a
   * provider read). Writes only the confirmation time; amounts were written at release. Idempotent.
   */
  async confirmTransfer(
    providerTransferId: string,
    evidence: { amountMinor: number | null; source: 'WEBHOOK' | 'RECONCILIATION' },
  ): Promise<'CONFIRMED' | 'ALREADY' | 'UNKNOWN_TRANSFER' | 'AMOUNT_DISAGREES'> {
    const attempt = await this.prisma.settlementTransferAttempt.findFirst({
      where: { providerTransferId, status: 'SUCCEEDED' },
      select: { settlementId: true, requestedMinor: true },
    });
    if (!attempt) return 'UNKNOWN_TRANSFER';
    if (evidence.amountMinor != null && evidence.amountMinor !== attempt.requestedMinor) {
      this.logger.error(`transfer ${providerTransferId} amount disagrees with our record`);
      return 'AMOUNT_DISAGREES';
    }
    const updated = await this.prisma.settlement.updateMany({
      // Automatic settlements only: a manual one's paid state is the bank payout, not this field.
      where: {
        id: attempt.settlementId,
        providerTransferId,
        payoutMode: 'AUTOMATIC',
        transferConfirmedAt: null,
      },
      data: { transferConfirmedAt: new Date() },
    });
    if (updated.count === 0) return 'ALREADY';
    const settlement = await this.prisma.settlement.findUnique({
      where: { id: attempt.settlementId },
      select: { organizationId: true },
    });
    await this.audit.record({
      organizationId: settlement?.organizationId,
      action: 'SETTLEMENT_TRANSFER_CONFIRMED',
      entityType: 'Settlement',
      entityId: attempt.settlementId,
      metadata: { providerTransferId, source: evidence.source },
    });
    return 'CONFIRMED';
  }

  /**
   * A transfer whose answer we never got, and which the provider now says it SENT, for exactly
   * the amount and currency we asked. Applies it the way a successful release would have - once:
   * the attempt must still be UNKNOWN/REQUESTED and the settlement FAILED, both checked inside the
   * transaction. Anything else (a different amount, a settlement that moved on) is left for a
   * person through the reconciliation findings.
   */
  async applyRecoveredTransfer(
    attemptId: string,
    state: { transferId: string | null; amountMinor: number | null; currency: string | null },
  ): Promise<boolean> {
    if (!state.transferId) return false;
    return this.prisma.$transaction(async (tx) => {
      const attempt = await tx.settlementTransferAttempt.findUnique({ where: { id: attemptId } });
      if (!attempt || !['UNKNOWN', 'REQUESTED'].includes(attempt.status)) return false;
      if (
        state.amountMinor !== attempt.requestedMinor ||
        (state.currency ?? '').toLowerCase() !== attempt.currency.toLowerCase()
      ) {
        return false;
      }
      const claimed = await tx.settlement.updateMany({
        where: { id: attempt.settlementId, status: 'FAILED' },
        data: {
          status: 'TRANSFERRED',
          providerTransferId: state.transferId,
          payableMinor: attempt.requestedMinor,
          transferredMinor: { increment: attempt.requestedMinor },
          releasedMinor: { increment: attempt.requestedMinor },
          releasedAt: new Date(),
          transferConfirmedAt: new Date(),
          failureMessage: null,
          autoAttempts: 0,
          nextAutoAttemptAt: null,
        },
      });
      if (claimed.count === 0) return false;
      await tx.settlementTransferAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'SUCCEEDED',
          providerTransferId: state.transferId,
          respondedAt: new Date(),
        },
      });
      return true;
    });
  }

  // ─── Refund / dispute deductions (driven by webhooks, M6) ───

  /**
   * Deduct an organizer's share of a refund from their settlement. If the settlement
   * has already been transferred, claw the amount back with a transfer reversal.
   * Not idempotent by itself: the refund webhooks call `recordRefund` in the same transaction as
   * a compare-and-set on `Payment.refundedMinor`, which is what makes a refund count once.
   */
  async applyRefund(eventId: string, currency: string, organizerShareMinor: number): Promise<void> {
    const recorded = await this.recordRefund(this.prisma, eventId, currency, organizerShareMinor);
    await this.reverseRecordedRefund(recorded);
  }

  /**
   * The ledger half of `applyRefund`: add the organizer's share to `refundsMinor`, using the
   * client it is given. A refund webhook passes its own transaction here so the share is debited
   * in the SAME commit as `Payment.refundedMinor` (AR-54): a crash can no longer leave one written
   * without the other. Does no provider I/O, so it is safe inside a transaction.
   *
   * Returns what `reverseRecordedRefund` needs once that transaction has committed, or null when
   * nothing was recorded (no share, or no settlement for this event and currency).
   */
  async recordRefund(
    db: Prisma.TransactionClient,
    eventId: string,
    currency: string,
    organizerShareMinor: number,
  ): Promise<RecordedRefund | null> {
    if (organizerShareMinor <= 0) return null;
    const settlement = await db.settlement.findUnique({
      where: { eventId_currency: { eventId, currency: currency.toLowerCase() } },
    });
    if (!settlement) return null;

    await db.settlement.update({
      where: { id: settlement.id },
      data: { refundsMinor: { increment: organizerShareMinor } },
    });
    return { settlement, organizerShareMinor };
  }

  /**
   * The money half of `applyRefund`: claw the recorded share back if the settlement was already
   * transferred. Calls the provider, so it runs AFTER the transaction that recorded the refund
   * has committed, never inside it.
   */
  async reverseRecordedRefund(
    recorded: RecordedRefund | null,
    route?: { paymentId: string; causeId: string },
  ): Promise<void> {
    if (!recorded) return;
    const { settlement, organizerShareMinor } = recorded;
    /*
      India, automatic: the share sits in that payment's own Route transfer (held or released),
      so it comes back out of that transfer, not out of a settlement-wide one.
    */
    if (settlement.provider === 'razorpay' && settlement.payoutMode === 'AUTOMATIC') {
      if (route && this.route) {
        await this.route.reverseForRefund(
          route.paymentId,
          organizerShareMinor,
          route.causeId,
          settlement.id,
        );
      }
      return;
    }
    await this.reverseIfTransferred(
      settlement,
      organizerShareMinor,
      'refund',
      `reverse_${settlement.id}_${settlement.refundsMinor}`,
    );
  }

  /**
   * Funds already with the organizer → reverse the amount via the settlement's own provider
   * (Stripe or Razorpay Route). Moves money only; the caller has already recorded WHY in
   * `refundsMinor` or `disputesMinor`, and recording it in both would deduct it twice.
   */
  /**
   * Claw money back, recording what we asked for and what the provider proved.
   *
   * ── THE ORDER, AND WHY IT CANNOT BE ONE TRANSACTION ─────────────────────────
   * A database write and a provider HTTP call cannot be made atomic, and any design claiming
   * otherwise is wrong. What IS achievable is that every outcome - including a crash - leaves a
   * row somebody can find:
   *
   *   1. write the attempt as REQUESTED and COMMIT, before the provider is called
   *   2. call the provider, with no transaction open
   *   3. record what the answer proves
   *   4. move money ONLY on confirmed evidence
   *
   * This replaced a method that called the provider inside a try and, on failure, logged a line,
   * notified admins and returned normally - while `refundsMinor` had already been incremented.
   * The ledger said the money was deducted, the money was still with the organizer, and nothing
   * in the database recorded that an attempt had been made.
   *
   * ── CRASH WINDOWS ───────────────────────────────────────────────────
   *   before (1) commits  - nothing written; the refund webhook is not marked processed, so it
   *                         is redelivered.
   *   after (1), before (2) - a REQUESTED row the sweeper finds.
   *   DURING (2)          - a REQUESTED row, and the provider MAY have acted. The dangerous one,
   *                         and the reason such a row is never blindly retried: reconciliation
   *                         asks the provider what it did first.
   *   after (2), before (3) - the same, and why UNKNOWN has to exist as a state.
   *   after (3), before (4) - the attempt is COMPLETED and the settlement has not moved yet. The
   *                         money mutation is guarded on the attempt status, so completing it
   *                         later cannot double-count.
   */
  private async reverseIfTransferred(
    settlement: Settlement,
    amountMinor: number,
    reason: 'refund' | 'dispute',
    idempotencyKey: string,
    causeId?: string,
  ): Promise<void> {
    const adapter = this.adapterFor(settlement.provider);
    if (!adapter.reverseTransfer || !settlement.providerTransferId) return;

    /*
      Only money the organizer still holds may be asked for. `reversibleMinor` clamps against
      released minus what reversals have already CONFIRMED, so an attempt cannot be created for
      more than is outstanding - the invariant is enforced where the number is produced rather
      than checked afterwards.

      `releasedMinor` needs a fallback for settlements released before anything wrote it. The
      old one was a bare `|| transferredMinor`, and it was WRONG rather than merely approximate:
      `transferredMinor` is already net of confirmed reversals, so the clamp subtracted the
      confirmed total a second time and silently refused the second reversal of any settlement.

      Reconstructing it is exact arithmetic, not a guess from status. `transferredMinor` is
      whatever went out minus what has come back, so what went out is `transferredMinor` plus
      the confirmed total - both durable, both read right here.
      See docs/guides/SETTLEMENT-RELEASE-LIFECYCLE.md.
    */
    const prior = await this.prisma.settlementReversalAttempt.findMany({
      where: { settlementId: settlement.id },
      select: { status: true, requestedMinor: true, confirmedMinor: true },
    });
    const released =
      settlement.releasedMinor || settlement.transferredMinor + confirmedTotalMinor(prior as never);
    const reverseMinor = reversibleMinor(amountMinor, released, prior as never);
    if (reverseMinor <= 0) return;

    // 1. durable intent, committed before anything leaves this process.
    const attempt = await this.prisma.settlementReversalAttempt.create({
      data: {
        settlementId: settlement.id,
        reason: reason === 'refund' ? 'REFUND' : 'DISPUTE',
        refundId: reason === 'refund' ? (causeId ?? null) : null,
        disputeId: reason === 'dispute' ? (causeId ?? null) : null,
        requestedMinor: reverseMinor,
        currency: settlement.currency,
        provider: settlement.provider,
        idempotencyKey,
        status: 'REQUESTED',
      },
    });

    // 2. the provider call, with NO transaction open.
    let outcome: ReversalOutcome;
    try {
      outcome = await adapter.reverseTransfer({
        transferId: settlement.providerTransferId,
        amountMinor: reverseMinor,
        idempotencyKey,
      });
    } catch (err) {
      /*
        An adapter that throws rather than returning an outcome tells us nothing about whether
        the provider acted. INDETERMINATE, never FAILED: a failure invites a retry of an
        operation that may have succeeded.
      */
      outcome = { kind: 'INDETERMINATE', raw: redactProviderError(err) };
    }

    // 3 and 4.
    await this.recordReversalOutcome(settlement, attempt.id, outcome, reason);
  }

  /**
   * Write what the provider proved, and move money only when that is "it came back".
   *
   * The union is exhausted deliberately. The compiler refuses a new outcome kind that nothing
   * handles, which is what stops a result being quietly discarded the way the old `status` field
   * was - it was never read at all.
   */
  private async recordReversalOutcome(
    settlement: Settlement,
    attemptId: string,
    outcome: ReversalOutcome,
    reason: 'refund' | 'dispute',
  ): Promise<void> {
    const now = new Date();
    switch (outcome.kind) {
      case 'CONFIRMED': {
        /*
          The only path that moves money, and it moves it in the SAME transaction that marks the
          attempt COMPLETED, guarded on the attempt still being REQUESTED. So evidence arriving
          twice cannot decrement twice.
        */
        await this.prisma.$transaction(async (tx) => {
          const claimed = await tx.settlementReversalAttempt.updateMany({
            where: { id: attemptId, status: 'REQUESTED' },
            data: {
              status: 'COMPLETED',
              confirmedMinor: outcome.confirmedMinor,
              providerReversalId: outcome.reversalId,
              syncResponse: outcome.raw as never,
              respondedAt: now,
              settledAt: now,
            },
          });
          if (claimed.count === 0) return;
          await tx.settlement.update({
            where: { id: settlement.id },
            data: { transferredMinor: { decrement: outcome.confirmedMinor } },
          });
        });
        await this.audit.record({
          organizationId: settlement.organizationId,
          action: 'SETTLEMENT_TRANSFER_REVERSED',
          entityType: 'Settlement',
          entityId: settlement.id,
          metadata: { attemptId, confirmedMinor: outcome.confirmedMinor, reason },
        });
        return;
      }
      case 'ACCEPTED': {
        // The provider has it and gave us a reference. Completion is not proven; no money moves.
        await this.prisma.settlementReversalAttempt.update({
          where: { id: attemptId },
          data: {
            status: 'PROCESSING',
            providerReversalId: outcome.reversalId,
            syncResponse: outcome.raw as never,
            respondedAt: now,
          },
        });
        return;
      }
      case 'REFUSED': {
        // Authoritative: the provider did not act. Queryable, and no money moves.
        await this.prisma.settlementReversalAttempt.update({
          where: { id: attemptId },
          data: {
            status: 'FAILED',
            providerStatusRaw: outcome.code,
            lastError: outcome.message,
            syncResponse: outcome.raw as never,
            respondedAt: now,
            settledAt: now,
          },
        });
        await this.notifyAdmins({
          type: NotificationType.TRANSFER_FAILED,
          settlementId: settlement.id,
          error: 'reversal-refused',
        });
        return;
      }
      case 'INDETERMINATE': {
        /*
          We cannot say what happened. The row stays UNKNOWN and NON-terminal so reconciliation
          asks the provider what it did. It is not a failure, and it must not invite a retry.
        */
        await this.prisma.settlementReversalAttempt.update({
          where: { id: attemptId },
          data: { status: 'UNKNOWN', syncResponse: outcome.raw as never, respondedAt: now },
        });
        await this.notifyAdmins({
          type: NotificationType.TRANSFER_FAILED,
          settlementId: settlement.id,
          error: 'reversal-outcome-unknown',
        });
        return;
      }
    }
  }

  /** Block a settlement while a dispute is open (funds not yet moved), or record the loss. */
  async applyDispute(
    eventId: string,
    currency: string,
    opts: {
      amountMinor: number;
      open: boolean;
      lost: boolean;
      /** The disputed payment and the dispute, so an India Route loss comes out of ITS transfer. */
      paymentId?: string | null;
      disputeId?: string | null;
    },
  ): Promise<void> {
    const settlement = await this.prisma.settlement.findUnique({
      where: { eventId_currency: { eventId, currency: currency.toLowerCase() } },
    });
    if (!settlement) return;

    if (opts.open && canTransitionSettlement(settlement.status as SettlementStatus, 'BLOCKED')) {
      await this.prisma.settlement.update({
        where: { id: settlement.id },
        data: { status: 'BLOCKED', blockedReason: 'Open payment dispute' },
      });
      await this.audit.record({
        organizationId: settlement.organizationId,
        action: 'SETTLEMENT_BLOCKED',
        entityType: 'Settlement',
        entityId: settlement.id,
        metadata: { reason: 'dispute' },
      });
    }
    /*
      A lost dispute is a real loss: record it once, and reverse if already transferred.

      It used to be recorded in `disputesMinor` and then, through `applyRefund`, in
      `refundsMinor` as well — the payable subtracts both, so the loss came off twice. The
      reversal is the only thing the refund path added that a dispute also needs. `opts.lost`
      is set only on the dispute's first transition to LOST (see DisputeService), so a
      redelivered "lost" webhook does not deduct again either.
    */
    if (opts.lost) {
      await this.prisma.settlement.update({
        where: { id: settlement.id },
        data: { disputesMinor: { increment: opts.amountMinor } },
      });
      /*
        India, automatic: there is no settlement-wide transfer to reverse - the share sits in the
        disputed payment's own Route transfer. Without the payment it cannot be found, and that
        is said out loud rather than skipped.
      */
      if (settlement.provider === 'razorpay' && settlement.payoutMode === 'AUTOMATIC') {
        if (opts.paymentId && this.route) {
          await this.route.reverseForRefund(
            opts.paymentId,
            opts.amountMinor,
            `dispute_${opts.disputeId ?? settlement.disputesMinor}`,
            settlement.id,
          );
        } else {
          await this.notifyAdmins({
            type: NotificationType.TRANSFER_FAILED,
            settlementId: settlement.id,
            error: 'route-dispute-payment-unknown',
          });
        }
        return;
      }
      await this.reverseIfTransferred(
        settlement,
        opts.amountMinor,
        'dispute',
        `reverse_dispute_${settlement.id}_${settlement.disputesMinor}`,
      );
    }
  }

  /** Backstop: a transfer.failed webhook marks the settlement FAILED for ops retry. */
  async onTransferFailed(providerTransferId: string): Promise<void> {
    if (this.route && providerTransferId) {
      const routeRow = await this.prisma.routeTransfer.findUnique({
        where: { providerTransferId },
        select: { id: true, settlementId: true },
      });
      if (routeRow) {
        await this.prisma.routeTransfer.update({
          where: { id: routeRow.id },
          data: { status: 'FAILED', lastError: 'Razorpay reported transfer.failed' },
        });
        await this.notifyAdmins({
          type: NotificationType.TRANSFER_FAILED,
          settlementId: routeRow.settlementId,
          error: 'route-transfer-failed',
        });
        return;
      }
    }
    const settlement = await this.prisma.settlement.findFirst({ where: { providerTransferId } });
    if (!settlement || settlement.status === 'FAILED') return;
    await this.prisma.settlement.update({
      where: { id: settlement.id },
      data: { status: 'FAILED', failureMessage: 'Stripe reported transfer.failed' },
    });
    await this.audit.record({
      organizationId: settlement.organizationId,
      action: 'SETTLEMENT_TRANSFER_FAILED',
      entityType: 'Settlement',
      entityId: settlement.id,
      metadata: { source: 'webhook' },
    });
    await this.notifyAdmins({
      type: NotificationType.TRANSFER_FAILED,
      settlementId: settlement.id,
      error: 'provider-transfer-failed',
    });
  }

  /**
   * Apply authoritative provider evidence about a transfer, from whatever saw it.
   *
   * ── WHAT THIS REPLACED (R4) ───────────────────────────────────────────
   * `onTransferReversed(providerTransferId)` took a transfer id and NOTHING ELSE. It set the
   * settlement to REVERSED whatever amount had come back, never touched the money, and threw
   * away the cumulative figure the webhook payload was already carrying. So the webhook path and
   * the orchestration path described the same provider movement two different ways.
   *
   * Now every path - synchronous response, webhook, provider lookup - normalizes to
   * `TransferEvidence` and runs through `reconcileTransferEvidence`. There is one place where a
   * provider fact becomes an internal money fact, and the source cannot change the arithmetic.
   */
  /** Route transfers keep their own reversal ledger. True when the transfer was one of them. */
  async applyRouteReversalEvidence(
    providerTransferId: string,
    cumulativeReversedMinor: number,
  ): Promise<boolean> {
    if (!this.route) return false;
    return this.route.applyReversalEvidence(providerTransferId, cumulativeReversedMinor);
  }

  async applyTransferEvidence(evidence: TransferEvidence): Promise<ReconciliationOutcome> {
    const settlement = await this.prisma.settlement.findFirst({
      where: { providerTransferId: evidence.providerTransferId },
    });
    if (!settlement) {
      /*
        Evidence about a transfer we do not hold. Recorded as a mismatch rather than ignored: a
        reversal raised in a provider dashboard against an unknown transfer is exactly the kind
        of thing somebody needs to see.
      */
      return {
        kind: 'MISMATCH',
        reason: 'no settlement holds this provider transfer',
        detail: { providerTransferId: evidence.providerTransferId },
      };
    }

    const attempts = await this.prisma.settlementReversalAttempt.findMany({
      where: { settlementId: settlement.id },
      select: { id: true, status: true, requestedMinor: true, confirmedMinor: true },
    });
    const confirmedReversedMinor = attempts
      .filter((a) => a.status === 'COMPLETED')
      .reduce((total, a) => total + a.confirmedMinor, 0);
    const unresolvedAttempts = attempts.filter(
      (a) => a.status === 'REQUESTED' || a.status === 'PROCESSING' || a.status === 'UNKNOWN',
    ).length;

    const outcome = reconcileTransferEvidence(
      {
        settlementId: settlement.id,
        providerTransferId: settlement.providerTransferId,
        currency: settlement.currency,
        /*
          Settlements released before anything wrote `releasedMinor` have no stored figure, so it
          is reconstructed the same exact way as the reversal clamp: what went out is what is
          still held plus what has been confirmed back. The old `|| transferredMinor` understated
          it by the confirmed total, which is the figure this reconciliation compares against the
          provider's own ORIGINAL transfer amount - so a correctly reversed settlement reported a
          mismatch against the provider.
        */
        releasedMinor:
          settlement.releasedMinor || settlement.transferredMinor + confirmedReversedMinor,
        confirmedReversedMinor,
        unresolvedAttempts,
      },
      evidence,
    );

    await this.recordEvidenceOutcome(settlement, attempts, evidence, outcome);
    return outcome;
  }

  /**
   * Persist what the evidence proved.
   *
   * Only NEWLY_CONFIRMED moves money, and it moves exactly the delta - never the provider's
   * cumulative figure, which already includes what we hold.
   */
  private async recordEvidenceOutcome(
    settlement: Settlement,
    attempts: Array<{ id: string; status: string; requestedMinor: number; confirmedMinor: number }>,
    evidence: TransferEvidence,
    outcome: ReconciliationOutcome,
  ): Promise<void> {
    const now = evidence.observedAt;

    if (outcome.kind === 'MISMATCH') {
      this.logger.error(
        `transfer evidence mismatch for ${evidence.providerTransferId}: ${outcome.reason}`,
      );
      await this.audit.record({
        organizationId: settlement.organizationId,
        action: 'SETTLEMENT_EVIDENCE_MISMATCH',
        entityType: 'Settlement',
        entityId: settlement.id,
        metadata: { reason: outcome.reason, ...outcome.detail, source: evidence.source },
      });
      await this.notifyAdmins({
        type: NotificationType.TRANSFER_FAILED,
        settlementId: settlement.id,
        error: 'reversal-evidence-mismatch',
      });
      return;
    }

    if (outcome.kind === 'STALE' || outcome.kind === 'AGREES') {
      // Nothing to change. Recorded only so a duplicate delivery is visibly a no-op.
      return;
    }

    /*
      Money came back that we had not confirmed. Attribute it to the oldest unresolved attempt
      when one is waiting - that is the attempt this evidence is almost certainly about - and
      otherwise record an ADJUSTMENT: a reversal somebody raised outside this system, which
      previously had no representation at all.
    */
    const waiting = attempts.find(
      (a) => a.status === 'REQUESTED' || a.status === 'PROCESSING' || a.status === 'UNKNOWN',
    );

    await this.prisma.$transaction(async (tx) => {
      if (waiting && outcome.deltaMinor <= waiting.requestedMinor) {
        const claimed = await tx.settlementReversalAttempt.updateMany({
          where: { id: waiting.id, status: { in: ['REQUESTED', 'PROCESSING', 'UNKNOWN'] } },
          data: {
            status: 'COMPLETED',
            confirmedMinor: outcome.deltaMinor,
            providerStatusRaw: evidence.providerStatusRaw,
            evidence: {
              source: evidence.source,
              cumulative: outcome.cumulativeReversedMinor,
            } as never,
            respondedAt: now,
            settledAt: now,
            lastReconciledAt: now,
          },
        });
        if (claimed.count === 0) return;
      } else {
        await tx.settlementReversalAttempt.create({
          data: {
            settlementId: settlement.id,
            reason: 'ADJUSTMENT',
            requestedMinor: outcome.deltaMinor,
            currency: settlement.currency,
            provider: settlement.provider,
            status: 'COMPLETED',
            confirmedMinor: outcome.deltaMinor,
            providerStatusRaw: evidence.providerStatusRaw,
            evidence: {
              source: evidence.source,
              cumulative: outcome.cumulativeReversedMinor,
            } as never,
            // Not ours, so it carries no idempotency key of ours - the cumulative figure is the
            // dedupe, because re-observing it yields AGREES rather than a second delta.
            idempotencyKey: `evidence:${settlement.id}:${outcome.cumulativeReversedMinor}`,
            respondedAt: now,
            settledAt: now,
            lastReconciledAt: now,
          },
        });
      }

      await tx.settlement.update({
        where: { id: settlement.id },
        data: { transferredMinor: { decrement: outcome.deltaMinor } },
      });
    });

    await this.audit.record({
      organizationId: settlement.organizationId,
      action: 'SETTLEMENT_TRANSFER_REVERSED',
      entityType: 'Settlement',
      entityId: settlement.id,
      metadata: {
        deltaMinor: outcome.deltaMinor,
        cumulativeReversedMinor: outcome.cumulativeReversedMinor,
        source: evidence.source,
      },
    });
  }

  // ─── Notifications (best-effort) ───

  /**
   * The transactional variant, for a payout release.
   *
   * The owners are read and written in the caller's transaction, so the notice cannot
   * survive a rollback or be lost by a crash after one. It is a fan-out over the
   * organization's owners -- a handful of people, not an audience -- so it stays a loop
   * rather than reaching for the bulk path, and it does no provider I/O either way.
   */
  private async notifyOrganizerInTransaction(
    tx: Prisma.TransactionClient,
    organizationId: string,
    payload: Record<string, unknown> & { type: NotificationType },
  ) {
    const owners = await tx.organizationMember.findMany({
      where: { organizationId, role: 'ORGANIZER_OWNER', status: 'ACTIVE' },
      select: { userId: true, user: { select: { email: true } } },
    });
    for (const o of owners) {
      await this.notifications.sendCritical(tx, {
        type: payload.type,
        userId: o.userId,
        // The address travels with the notice: without it the email leg has nobody to go to,
        // and before 2026-12 this notice reached the inbox and never the mailbox (EMAIL-1).
        toEmail: o.user.email,
        payload,
      });
    }
  }

  /**
   * A failed transfer is told to the staff who can work it: those who may open the settlement
   * pages and act on a payout (PAYOUT_MANAGE, as the settlement controller requires), not every
   * admin. Before 2026-12 it went to every ADMIN with no address, so the email leg was never
   * delivered and a CRM-only account would have been paged once it was (EMAIL-1, EMAIL-2).
   */
  private async notifyAdmins(payload: Record<string, unknown> & { type: NotificationType }) {
    const staff = await staffHolding(this.prisma, TRANSFER_FAILURE_AUDIENCE).catch(() => []);
    const facts = await this.settlementFacts(payload.settlementId);
    for (const a of staff) {
      await this.notifications
        .send({
          type: payload.type,
          userId: a.id,
          toEmail: a.email,
          payload: { ...facts, ...payload },
          channels: ['in_app', 'email'],
        })
        .catch(() => undefined);
    }
  }

  /**
   * What the staff email names about a settlement: whose money, for which event, how much and in
   * what currency. Read only to fill the notice; a failed read sends the notice without them,
   * because the alert about a failed transfer must not itself fail.
   */
  private async settlementFacts(settlementId: unknown): Promise<Record<string, unknown>> {
    if (typeof settlementId !== 'string') return {};
    try {
      const row = await this.prisma.settlement.findUnique({
        where: { id: settlementId },
        select: {
          currency: true,
          payableMinor: true,
          event: { select: { title: true } },
          organization: { select: { name: true } },
        },
      });
      if (!row) return {};
      return {
        currency: row.currency.toUpperCase(),
        amountMinor: row.payableMinor,
        eventTitle: row.event?.title ?? '',
        organizationName: row.organization?.name ?? '',
      };
    } catch {
      return {};
    }
  }
}
