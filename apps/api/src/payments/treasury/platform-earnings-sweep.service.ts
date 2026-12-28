import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OpsAlertService } from '../../ops/alerts/ops-alert.service';
import type { OpsAlert } from '../../ops/alerts/ops-alert-types';
import { StripeTreasuryClient, type StripePayoutSnapshot } from './stripe-treasury.client';
import {
  StripeMoneyPositionService,
  type StripeLiabilities,
} from './stripe-money-position.service';
import {
  companyAvailableMinor,
  platformPayoutStatusOf,
  reserveMinor,
  sweepDateOf,
  sweepDecision,
  sweepIdempotencyKey,
} from './platform-earnings-rules';

const PROVIDER = 'stripe';
/** An UNKNOWN or REQUESTED row is looked up only after this, so a slow live call is not raced. */
const LOOKUP_GRACE_MS = 5 * 60 * 1000;
/** A Stripe webhook event not yet handled after this many minutes holds the sweep (default). */
const WEBHOOK_STALE_MINUTES_DEFAULT = 30;

export interface SweepCurrencyResult {
  currency: string;
  availableMinor: number;
  organizerLiabilityMinor: number;
  refundLiabilityMinor: number;
  reserveMinor: number;
  companyAvailableMinor: number;
  outcome:
    'PAID_OUT' | 'ALREADY_SWEPT_TODAY' | 'NOTHING_TO_PAY' | 'BELOW_MINIMUM' | 'REFUSED' | 'UNKNOWN';
  amountMinor: number;
  payoutId?: string | null;
}

export interface SweepRun {
  enabled: boolean;
  skipped?: 'STRIPE_NOT_CONFIGURED' | 'SCHEDULE_NOT_MANUAL' | 'WEBHOOKS_BEHIND';
  /** Stripe webhook events failed, dead-lettered or waiting too long (why WEBHOOKS_BEHIND). */
  webhooksBehind?: { failed: number; deadLettered: number; waiting: number };
  scheduleInterval?: string;
  currencies: SweepCurrencyResult[];
  reconciled: number;
}

/** The reserve and minimum, from configuration. */
/** A Stripe webhook event the sweep is waiting on. */
export interface BlockingWebhook {
  id: string;
  providerEventId: string;
  eventType: string;
  processingStatus: string;
  attempts: number;
  errorMessage: string | null;
  createdAt: Date;
}

export interface SweepTerms {
  reserveBps: number;
  reserveFixedMinor: number;
  minPayoutMinor: number;
}

/** One currency's position: our records plus Stripe's balance plus the reserve. */
export interface CompanyPosition extends StripeLiabilities {
  availableMinor: number | null;
  pendingMinor: number | null;
  availableBySource: Record<string, number>;
  reserveMinor: number;
  /** Null when Stripe's balance could not be read. */
  companyAvailableMinor: number | null;
}

/**
 * The platform earnings sweep (worker job `platform-earnings-sweep`).
 *
 * With the platform payout schedule set to MANUAL in Stripe, nothing leaves the platform balance
 * unless something asks. This job asks once per currency per UTC day, for ONLY the company's own
 * money: Stripe available balance minus every organizer liability still in it minus open buyer
 * refunds minus the refund/dispute reserve (`companyAvailableMinor`). Organizer money is never
 * part of the amount, so organizer transfers always find their funds.
 *
 *   - Off unless PLATFORM_EARNINGS_SWEEP_ENABLED=true.
 *   - Refuses to run (and alerts) unless the Stripe platform payout schedule is manual: with an
 *     automatic schedule Stripe itself sweeps the whole balance, organizer money included.
 *   - A row is written BEFORE Stripe is called; the row is unique per currency and day and its key
 *     is Stripe's idempotency key, so a repeat run the same day cannot pay twice.
 *   - A lost answer (UNKNOWN) is looked up by the key in metadata, never re-sent.
 *   - payout.paid / payout.failed webhooks (and a read on the next run) confirm it; a failure alerts.
 */
@Injectable()
export class PlatformEarningsSweepService {
  private readonly logger = new Logger(PlatformEarningsSweepService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly stripe: StripeTreasuryClient,
    private readonly position: StripeMoneyPositionService,
    private readonly audit: AuditService,
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  get enabled(): boolean {
    const raw = this.config.get<string | boolean>('PLATFORM_EARNINGS_SWEEP_ENABLED');
    return raw === true || raw === 'true';
  }

  terms(): SweepTerms {
    const n = (k: string, d: number) => {
      const v = Number(this.config.get<string | number>(k));
      return Number.isFinite(v) && v >= 0 ? v : d;
    };
    return {
      reserveBps: Math.min(10_000, n('PLATFORM_SWEEP_RESERVE_BPS', 500)),
      reserveFixedMinor: n('PLATFORM_SWEEP_RESERVE_FIXED_MINOR', 0),
      minPayoutMinor: Math.max(1, n('PLATFORM_SWEEP_MIN_PAYOUT_MINOR', 100)),
    };
  }

  /** Stripe webhook events that are not handled yet: FAILED, DEAD_LETTER, or waiting too long. */
  async webhooksBehind(
    now = new Date(),
  ): Promise<{ failed: number; deadLettered: number; waiting: number }> {
    const v = Number(this.config.get<string | number>('PLATFORM_SWEEP_WEBHOOK_STALE_MINUTES'));
    const minutes = Number.isFinite(v) && v > 0 ? v : WEBHOOK_STALE_MINUTES_DEFAULT;
    const before = new Date(now.getTime() - minutes * 60 * 1000);
    const [failed, deadLettered, waiting] = await Promise.all([
      this.prisma.webhookEvent.count({ where: { provider: PROVIDER, processingStatus: 'FAILED' } }),
      this.prisma.webhookEvent.count({
        where: { provider: PROVIDER, processingStatus: 'DEAD_LETTER' },
      }),
      this.prisma.webhookEvent.count({
        where: {
          provider: PROVIDER,
          processingStatus: { in: ['RECEIVED', 'PROCESSING'] },
          createdAt: { lt: before },
        },
      }),
    ]);
    return { failed, deadLettered, waiting };
  }

  /**
   * The Stripe webhook events holding the sweep (the rows `webhooksBehind` counts), oldest first,
   * for the alert and the admin page. Each is cleared by a retry that processes it, or by a
   * Super Admin marking it reviewed (StripeWebhookReviewService).
   */
  async blockingWebhooks(now = new Date(), limit = 20): Promise<BlockingWebhook[]> {
    const v = Number(this.config.get<string | number>('PLATFORM_SWEEP_WEBHOOK_STALE_MINUTES'));
    const minutes = Number.isFinite(v) && v > 0 ? v : WEBHOOK_STALE_MINUTES_DEFAULT;
    const before = new Date(now.getTime() - minutes * 60 * 1000);
    return this.prisma.webhookEvent.findMany({
      where: {
        provider: PROVIDER,
        OR: [
          { processingStatus: { in: ['FAILED', 'DEAD_LETTER'] } },
          { processingStatus: { in: ['RECEIVED', 'PROCESSING'] }, createdAt: { lt: before } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        providerEventId: true,
        eventType: true,
        processingStatus: true,
        attempts: true,
        errorMessage: true,
        createdAt: true,
      },
    });
  }

  /** The company's position per currency (read only). Stripe's balance is best effort. */
  async companyPosition(
    now = new Date(),
    scope?: { organizationIds: string[] },
  ): Promise<{
    balanceRead: boolean;
    positions: CompanyPosition[];
  }> {
    const terms = this.terms();
    const liabilities = await this.position.liabilities(now, scope);
    let balance: Awaited<ReturnType<StripeTreasuryClient['balance']>> | null = null;
    if (this.stripe.configured) {
      try {
        balance = await this.stripe.balance();
      } catch (err) {
        this.logger.warn(`Stripe balance could not be read: ${(err as Error).message}`);
      }
    }
    const currencies = new Set<string>([
      ...liabilities.keys(),
      ...(balance ?? []).map((b) => b.currency),
    ]);
    const positions: CompanyPosition[] = [];
    for (const c of [...currencies].sort()) {
      const l = liabilities.get(c) ?? emptyLiabilities(c);
      const b = balance?.find((x) => x.currency === c) ?? null;
      const reserve = reserveMinor({
        recentCapturedMinor: l.recentCapturedMinor,
        bps: terms.reserveBps,
        fixedMinor: terms.reserveFixedMinor,
      });
      positions.push({
        ...l,
        availableMinor: balance ? (b?.availableMinor ?? 0) : null,
        pendingMinor: balance ? (b?.pendingMinor ?? 0) : null,
        availableBySource: b?.availableBySource ?? {},
        reserveMinor: reserve,
        companyAvailableMinor: balance
          ? companyAvailableMinor({
              availableMinor: b?.availableMinor ?? 0,
              organizerLiabilityMinor: l.totalMinor,
              refundLiabilityMinor: l.refundLiabilityMinor,
              reserveMinor: reserve,
            })
          : null,
      });
    }
    return { balanceRead: !!balance, positions };
  }

  /** @param scope Test only: liabilities of these organizations (see StripeMoneyPositionService). */
  async run(now = new Date(), scope?: { organizationIds: string[] }): Promise<SweepRun> {
    const report: SweepRun = { enabled: this.enabled, currencies: [], reconciled: 0 };
    if (!report.enabled) return report;
    if (!this.stripe.configured) {
      report.skipped = 'STRIPE_NOT_CONFIGURED';
      return report;
    }

    report.reconciled = await this.reconcileOpen(now);

    const interval = await this.stripe.platformPayoutInterval();
    report.scheduleInterval = interval;
    if (interval !== 'manual') {
      report.skipped = 'SCHEDULE_NOT_MANUAL';
      await this.alert({
        kind: 'PLATFORM_PAYOUT_ATTENTION',
        key: `schedule_${sweepDateOf(now)}`,
        summary: `Stripe platform payouts are ${interval}, not manual: earnings sweep did not run`,
        facts: { provider: PROVIDER, scheduleInterval: interval },
        where:
          'Stripe Dashboard > Settings > Payouts (platform account): set the schedule to Manual. ' +
          'With an automatic schedule Stripe pays out the whole balance, organizer money included, ' +
          'and organizer transfers fail. See docs/finance/AUTOMATED-PAYOUTS.md section 8.',
      });
      return report;
    }

    /*
      Our records are only as current as the Stripe webhooks behind them. A charge that
      succeeded at Stripe whose payment_intent.succeeded has not been handled (failed,
      dead-lettered, or still waiting) is in the balance but in no liability, so it would read as
      company money. Until every Stripe event is handled, nothing is paid out.
    */
    const behind = await this.webhooksBehind(now);
    if (behind.failed + behind.deadLettered + behind.waiting > 0) {
      report.skipped = 'WEBHOOKS_BEHIND';
      report.webhooksBehind = behind;
      const blocking = await this.blockingWebhooks(now, 5);
      await this.alert({
        kind: 'PLATFORM_PAYOUT_ATTENTION',
        key: `webhooks_${sweepDateOf(now)}`,
        summary: 'Stripe webhook events are not all handled: earnings sweep did not run',
        facts: {
          provider: PROVIDER,
          ...behind,
          blockingEvents: blocking
            .map((b) => `${b.providerEventId} (${b.eventType}, ${b.processingStatus})`)
            .join('; '),
        },
        where:
          'Admin > Finance reconciliation > "Stripe events holding the earnings sweep": Retry ' +
          'each event (it clears once processed), or, after checking it in Stripe, Mark reviewed ' +
          'with a reason (Super Admin). The sweep runs again on its next schedule once none are ' +
          'left. Organizer money is not affected.',
      });
      return report;
    }

    const { positions } = await this.companyPosition(now, scope);
    for (const p of positions) {
      if (p.availableMinor === null || p.availableMinor <= 0) continue;
      report.currencies.push(await this.sweepCurrency(p, now));
    }
    return report;
  }

  private async sweepCurrency(p: CompanyPosition, now: Date): Promise<SweepCurrencyResult> {
    const sweepDate = sweepDateOf(now);
    const base = {
      currency: p.currency,
      availableMinor: p.availableMinor ?? 0,
      organizerLiabilityMinor: p.totalMinor,
      refundLiabilityMinor: p.refundLiabilityMinor,
      reserveMinor: p.reserveMinor,
      companyAvailableMinor: p.companyAvailableMinor ?? 0,
    };
    const existing = await this.prisma.platformPayout.findUnique({
      where: {
        provider_currency_sweepDate: { provider: PROVIDER, currency: p.currency, sweepDate },
      },
    });
    if (existing) {
      return {
        ...base,
        outcome: 'ALREADY_SWEPT_TODAY',
        amountMinor: existing.amountMinor,
        payoutId: existing.providerPayoutId,
      };
    }

    const decision = sweepDecision({
      companyAvailableMinor: p.companyAvailableMinor ?? 0,
      availableBySource: p.availableBySource,
      minPayoutMinor: this.terms().minPayoutMinor,
    });
    if (!decision.pay) {
      return { ...base, outcome: decision.reason, amountMinor: decision.amountMinor };
    }

    const key = sweepIdempotencyKey(PROVIDER, p.currency, sweepDate);
    let row;
    try {
      row = await this.prisma.platformPayout.create({
        data: {
          provider: PROVIDER,
          currency: p.currency,
          sweepDate,
          amountMinor: decision.amountMinor,
          availableMinor: base.availableMinor,
          organizerLiabilityMinor: base.organizerLiabilityMinor,
          refundLiabilityMinor: base.refundLiabilityMinor,
          reserveMinor: base.reserveMinor,
          idempotencyKey: key,
          status: 'REQUESTED',
        },
      });
    } catch (err) {
      // Another run won the day's row: it is that run's payout, never a second one.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { ...base, outcome: 'ALREADY_SWEPT_TODAY', amountMinor: 0 };
      }
      throw err;
    }

    const outcome = await this.stripe.createPlatformPayout({
      amountMinor: decision.amountMinor,
      currency: p.currency,
      idempotencyKey: key,
      sourceType: decision.sourceType,
      metadata: {
        etg_sweep_key: key,
        etg_platform_payout_id: row.id,
        organizer_liability_minor: String(base.organizerLiabilityMinor),
        reserve_minor: String(base.reserveMinor),
      },
    });

    if (outcome.kind === 'ACCEPTED') {
      await this.applySnapshot(row.id, outcome.payout);
      await this.audit.record({
        action: 'PLATFORM_PAYOUT_CREATED',
        entityType: 'PlatformPayout',
        entityId: row.id,
        metadata: {
          ...base,
          amountMinor: decision.amountMinor,
          providerPayoutId: outcome.payout.id,
        },
      });
      return {
        ...base,
        outcome: 'PAID_OUT',
        amountMinor: decision.amountMinor,
        payoutId: outcome.payout.id,
      };
    }
    if (outcome.kind === 'REFUSED') {
      await this.prisma.platformPayout.update({
        where: { id: row.id },
        data: {
          status: 'FAILED',
          failureCode: outcome.code.slice(0, 120),
          failureMessage: outcome.message.slice(0, 500),
          failedAt: new Date(),
        },
      });
      await this.alertFailed(row.id, p.currency, decision.amountMinor, outcome.code);
      return { ...base, outcome: 'REFUSED', amountMinor: decision.amountMinor };
    }
    await this.prisma.platformPayout.update({ where: { id: row.id }, data: { status: 'UNKNOWN' } });
    return { ...base, outcome: 'UNKNOWN', amountMinor: decision.amountMinor };
  }

  /** Read every platform payout not final yet; find lost answers by their key (never resend). */
  async reconcileOpen(now = new Date()): Promise<number> {
    const open = await this.prisma.platformPayout.findMany({
      where: {
        provider: PROVIDER,
        status: { in: ['REQUESTED', 'UNKNOWN', 'PENDING', 'IN_TRANSIT'] },
      },
      take: 50,
    });
    let changed = 0;
    for (const r of open) {
      try {
        let snap: StripePayoutSnapshot | null = null;
        if (r.providerPayoutId) {
          snap = await this.stripe.getPlatformPayout(r.providerPayoutId);
        } else if (now.getTime() - r.createdAt.getTime() > LOOKUP_GRACE_MS) {
          snap = await this.stripe.findPlatformPayoutByKey(r.idempotencyKey, r.createdAt);
          if (!snap && r.status === 'REQUESTED') {
            await this.prisma.platformPayout.update({
              where: { id: r.id },
              data: { status: 'UNKNOWN' },
            });
          }
        }
        if (snap && (await this.applySnapshot(r.id, snap))) changed += 1;
      } catch (err) {
        this.logger.warn(`platform payout ${r.id} could not be read: ${(err as Error).message}`);
      }
    }
    return changed;
  }

  /** payout.* webhook for the PLATFORM account (event.account empty). */
  async onPlatformPayoutEvent(payout: {
    id: string;
    status?: string | null;
    arrival_date?: number | null;
    failure_code?: string | null;
    failure_message?: string | null;
    amount?: number;
    currency?: string;
    automatic?: boolean;
    created?: number;
    metadata?: Record<string, string> | null;
  }): Promise<'processed' | 'ignored'> {
    let row = await this.prisma.platformPayout.findUnique({
      where: { providerPayoutId: payout.id },
    });
    if (!row && payout.metadata?.etg_sweep_key) {
      row = await this.prisma.platformPayout.findUnique({
        where: { idempotencyKey: payout.metadata.etg_sweep_key },
      });
    }
    if (!row) return 'ignored'; // a payout we did not make (Dashboard or automatic schedule)
    await this.applySnapshot(row.id, {
      id: payout.id,
      amountMinor: payout.amount ?? row.amountMinor,
      currency: payout.currency ?? row.currency,
      status: payout.status ?? 'pending',
      automatic: payout.automatic ?? false,
      arrivalDate: payout.arrival_date ? new Date(payout.arrival_date * 1000) : null,
      createdAt: payout.created ? new Date(payout.created * 1000) : row.createdAt,
      failureCode: payout.failure_code ?? null,
      failureMessage: payout.failure_message ?? null,
      metadata: payout.metadata ?? {},
    });
    return 'processed';
  }

  /** Writes Stripe's view onto our row. Returns true when the status changed. Alerts on failure. */
  private async applySnapshot(id: string, p: StripePayoutSnapshot): Promise<boolean> {
    const row = await this.prisma.platformPayout.findUnique({ where: { id } });
    if (!row) return false;
    const status = platformPayoutStatusOf(p.status);
    // A final state is never walked back by an older or repeated event.
    if (['PAID', 'FAILED', 'CANCELED'].includes(row.status) && row.status !== status) {
      if (!(row.status === 'PAID' && status === 'FAILED')) return false; // a paid payout can still bounce
    }
    if (row.status === status && row.providerPayoutId === p.id) return false;
    await this.prisma.platformPayout.update({
      where: { id },
      data: {
        providerPayoutId: p.id,
        status,
        arrivalDate: p.arrivalDate,
        ...(status === 'PAID' ? { paidAt: row.paidAt ?? p.arrivalDate ?? new Date() } : {}),
        ...(status === 'FAILED' || status === 'CANCELED'
          ? {
              failedAt: new Date(),
              failureCode: p.failureCode?.slice(0, 120) ?? row.failureCode,
              failureMessage: p.failureMessage?.slice(0, 500) ?? row.failureMessage,
            }
          : {}),
      },
    });
    if (status === 'PAID' || status === 'FAILED' || status === 'CANCELED') {
      await this.audit.record({
        action: status === 'PAID' ? 'PLATFORM_PAYOUT_PAID' : 'PLATFORM_PAYOUT_FAILED',
        entityType: 'PlatformPayout',
        entityId: id,
        metadata: { providerPayoutId: p.id, amountMinor: row.amountMinor, currency: row.currency },
      });
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      await this.alertFailed(id, row.currency, row.amountMinor, p.failureCode ?? status);
    }
    return true;
  }

  private async alertFailed(id: string, currency: string, amountMinor: number, code: string) {
    await this.alert({
      kind: 'PLATFORM_PAYOUT_ATTENTION',
      key: id,
      summary: `ETicketsGo earnings payout failed (${currency.toUpperCase()} ${(amountMinor / 100).toFixed(2)})`,
      facts: { platformPayoutId: id, currency, amountMinor, failureCode: code },
      where:
        'Admin > Finance reconciliation > Money position (recent earnings payouts), and Stripe ' +
        'Dashboard > Balance > Payouts. Organizer money is not affected. The next daily run pays ' +
        'the company funds again once the cause (usually the bank account) is fixed.',
    });
  }

  private async alert(a: OpsAlert) {
    try {
      await this.alerts?.notify(a);
    } catch (err) {
      this.logger.warn(`alert not sent: ${(err as Error).message}`);
    }
  }

  /** Recent platform payouts, newest first, for the admin page. */
  recent(limit = 10) {
    return this.prisma.platformPayout.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        currency: true,
        sweepDate: true,
        amountMinor: true,
        availableMinor: true,
        organizerLiabilityMinor: true,
        refundLiabilityMinor: true,
        reserveMinor: true,
        status: true,
        providerPayoutId: true,
        arrivalDate: true,
        paidAt: true,
        failureMessage: true,
        createdAt: true,
      },
    });
  }
}

function emptyLiabilities(currency: string): StripeLiabilities {
  return {
    currency,
    automaticHeldMinor: 0,
    automaticDueMinor: 0,
    manualUnpaidMinor: 0,
    unlinkedPaymentsMinor: 0,
    inFlightPaymentsMinor: 0,
    totalMinor: 0,
    refundLiabilityMinor: 0,
    recentCapturedMinor: 0,
    inConnectedAccountsMinor: 0,
    paidToBankMinor: 0,
  };
}
