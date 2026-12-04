import { Injectable, Logger, Optional } from '@nestjs/common';
import { BookingStatus, PaymentStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OpsAlertService, type OpsAlert } from '../../ops/alerts/ops-alert.service';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import {
  lookUpOrderPayments,
  verdictFromOrderPayments,
  type CapturedPaymentVerdict,
} from './captured-payment-verdict';
import { IN_FLIGHT_GRACE_MS } from './pending-payment-recovery.service';

/**
 * What the daily check found about one payment that is still open when it should not be.
 *
 * Actionable (a person looks, and an alert is raised):
 * - CAPTURED_NOT_RECORDED: the provider holds the money and nothing here records it - no
 *   confirmed booking, no late-capture row. The 2026-10-06 incident, found the next day at worst.
 * - REFUNDED_NOT_RECORDED: a late capture was refunded in full, and the payment still reads open.
 * - ABANDONED_NOT_CLOSED: the provider shows no payment on the order and the booking is gone;
 *   the payment should read FAILED / CHECKOUT_ABANDONED.
 * - STILL_IN_PROGRESS: an attempt is still unfinished at the provider long after the hold.
 * - UNVERIFIABLE: the provider could not be asked.
 * Not actionable (counted only):
 * - LATE_CAPTURE_IN_HAND: the late-capture workflow already owns it and is not finished.
 */
export type StuckPaymentFinding =
  | 'CAPTURED_NOT_RECORDED'
  | 'REFUNDED_NOT_RECORDED'
  | 'ABANDONED_NOT_CLOSED'
  | 'STILL_IN_PROGRESS'
  | 'UNVERIFIABLE'
  | 'LATE_CAPTURE_IN_HAND';

export const ACTIONABLE_FINDINGS: readonly StuckPaymentFinding[] = [
  'CAPTURED_NOT_RECORDED',
  'REFUNDED_NOT_RECORDED',
  'ABANDONED_NOT_CLOSED',
  'STILL_IN_PROGRESS',
  'UNVERIFIABLE',
];

/** A payment is only looked at once its hold, the in-flight grace and this margin have passed. */
export const STUCK_AFTER_MS = IN_FLIGHT_GRACE_MS + 60 * 60_000;

export interface StuckPaymentRow {
  paymentId: string;
  bookingId: string;
  provider: string;
  providerOrderId: string | null;
  amountMinor: number;
  currency: string;
  bookingStatus: string;
  finding: StuckPaymentFinding;
  detail: string;
}

export interface StuckPaymentReport {
  checkedAt: string;
  examined: number;
  counts: Partial<Record<StuckPaymentFinding, number>>;
  actionable: number;
  rows: StuckPaymentRow[];
}

/** The late-capture facts the classification needs. */
export interface LateCaptureFact {
  kind: string;
  state: string;
}

/**
 * Classify one open payment. Pure: the facts in, the finding out.
 *
 * The late-capture record outranks the provider's order lookup: once a capture is in that
 * workflow, its row is the record of the money, whatever the order shows.
 */
export function classifyStuckPayment(input: {
  bookingStatus: string;
  lateCaptures: LateCaptureFact[];
  verdict: CapturedPaymentVerdict | null;
}): { finding: StuckPaymentFinding; detail: string } {
  const refunded = input.lateCaptures.find(
    (l) => l.kind === 'UNPAYABLE_BOOKING' && l.state === 'REFUND_PROCESSED',
  );
  if (refunded) {
    return {
      finding: 'REFUNDED_NOT_RECORDED',
      detail: 'A late capture on this booking was refunded in full; the payment still reads open.',
    };
  }
  const open = input.lateCaptures.find(
    (l) => l.state !== 'REFUND_PROCESSED' && l.state !== 'RESTORED',
  );
  if (open) {
    return {
      finding: 'LATE_CAPTURE_IN_HAND',
      detail: `The late-capture workflow has it (${open.state}).`,
    };
  }
  const v = input.verdict;
  /*
    A booking the buyer cancelled while its checkout was open. The minute sweep
    (`CancelledCheckoutResolverService`) settles these for a week with bounded retries; one that
    reaches this report is one it could not settle, and says so.
  */
  const cancelled = input.bookingStatus === 'CANCELLED';
  const lead = cancelled ? 'The buyer cancelled while the checkout was open. ' : '';
  if (!v) {
    return {
      finding: 'UNVERIFIABLE',
      detail: 'The payment has no provider order to ask about.',
    };
  }
  if (v.kind === 'captured') {
    return {
      finding: 'CAPTURED_NOT_RECORDED',
      detail:
        `The provider captured ${v.amountMinor} ${v.currency} as ${v.providerRef}; the booking is ` +
        `${input.bookingStatus} and no late-capture record exists.`,
    };
  }
  if (v.kind === 'in_progress') {
    return {
      finding: 'STILL_IN_PROGRESS',
      detail: `${lead}An attempt is still unfinished at the provider (${v.providerRef}: ${v.reason}).`,
    };
  }
  if (v.kind === 'unverifiable') {
    return {
      finding: 'UNVERIFIABLE',
      detail: `${lead}The provider could not be asked: ${v.reason}.`,
    };
  }
  return {
    finding: 'ABANDONED_NOT_CLOSED',
    detail: cancelled
      ? `${lead}The provider shows no payment on the order; the payment should read FAILED / CHECKOUT_CANCELLED.`
      : 'The provider shows no payment on the order; the checkout was abandoned.',
  };
}

/**
 * The daily check that no payment stays open when the provider says otherwise.
 *
 * -- WHY ----------------------------------------------------------------------------
 * In 2026-12 production held eight payments in PROCESSING on expired bookings: seven checkouts
 * nobody paid, and one capture that had been refunded in full weeks earlier. Nothing was owed,
 * but nothing said so either, and a capture we had not been told about would have looked the
 * same. This looks at every payment still open past its hold, asks the provider (Razorpay and
 * Stripe alike, through the same order lookup), and says what it found.
 *
 * -- WHAT IT NEVER DOES -------------------------------------------------------------
 * It changes nothing: no payment, booking, refund or provider object. It does not close a
 * checkout (that is a provider write). It only reports, by an audit entry and one alert a day,
 * and a person decides any correction. The automatic closing happens at expiry
 * (`expirePendingBooking` with the guard's evidence) and when a late refund completes
 * (`closePaymentAfterLateRefund`); this is the net under both.
 */
@Injectable()
export class StuckPaymentReconciliationService {
  private readonly logger = new Logger(StuckPaymentReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PaymentProviderResolver,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  /** Never throws: a failure is logged and reported as an empty run. */
  async run(now = new Date(), limit = 200): Promise<StuckPaymentReport> {
    try {
      return await this.runUnsafe(now, limit);
    } catch (err) {
      this.logger.error(
        `Payment reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { checkedAt: now.toISOString(), examined: 0, counts: {}, actionable: 0, rows: [] };
    }
  }

  private async runUnsafe(now: Date, limit: number): Promise<StuckPaymentReport> {
    const before = new Date(now.getTime() - STUCK_AFTER_MS);
    const payments = await this.prisma.payment.findMany({
      where: {
        // AUTHORIZED is a database status the shared type does not list.
        status: { in: [PaymentStatus.PROCESSING, 'AUTHORIZED'] as never },
        createdAt: { lt: before },
        OR: [
          { booking: { status: { not: BookingStatus.PENDING_PAYMENT } } },
          { booking: { holdExpiresAt: { lt: before } } },
        ],
      },
      select: {
        id: true,
        provider: true,
        providerOrderId: true,
        amountMinor: true,
        currency: true,
        bookingId: true,
        booking: { select: { status: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    const rows: StuckPaymentRow[] = [];
    for (const p of payments) {
      const lateCaptures = await this.prisma.lateCapture.findMany({
        where: { bookingId: p.bookingId },
        select: { kind: true, state: true },
      });
      const verdict =
        lateCaptures.length > 0 || !p.providerOrderId
          ? null
          : await this.askProvider(p.provider, p.providerOrderId);
      const bookingStatus = p.booking?.status ?? 'UNKNOWN';
      const { finding, detail } = classifyStuckPayment({ bookingStatus, lateCaptures, verdict });
      rows.push({
        paymentId: p.id,
        bookingId: p.bookingId,
        provider: p.provider,
        providerOrderId: p.providerOrderId,
        amountMinor: p.amountMinor,
        currency: p.currency,
        bookingStatus,
        finding,
        detail,
      });
    }

    const counts: Partial<Record<StuckPaymentFinding, number>> = {};
    for (const r of rows) counts[r.finding] = (counts[r.finding] ?? 0) + 1;
    const actionable = rows.filter((r) => ACTIONABLE_FINDINGS.includes(r.finding)).length;
    const report: StuckPaymentReport = {
      checkedAt: now.toISOString(),
      examined: payments.length,
      counts,
      actionable,
      rows,
    };

    if (rows.length > 0) {
      await this.audit?.record({
        action: 'PAYMENT_STUCK_CHECK_RUN',
        entityType: 'Payment',
        entityId: null,
        metadata: {
          checkedAt: report.checkedAt,
          examined: report.examined,
          counts,
          rows: rows.map((r) => ({
            paymentId: r.paymentId,
            bookingId: r.bookingId,
            provider: r.provider,
            providerOrderId: r.providerOrderId,
            finding: r.finding,
          })),
        } as never,
      });
    }
    if (actionable > 0) void this.alerts?.notify(stuckPaymentAlert(report));
    return report;
  }

  /** The provider's order, read only. Every failure becomes `unverifiable`. */
  private async askProvider(providerName: string, orderId: string) {
    let provider: { findOrderPayments?: (id: string) => Promise<unknown> };
    try {
      provider = this.resolver.get(providerName) as never;
    } catch {
      return verdictFromOrderPayments(null, `provider ${providerName} unavailable`);
    }
    if (!provider.findOrderPayments) {
      return verdictFromOrderPayments(null, `${providerName} cannot look up order payments`);
    }
    try {
      return verdictFromOrderPayments(
        (await lookUpOrderPayments(() => provider.findOrderPayments!(orderId))) as never,
      );
    } catch (err) {
      return verdictFromOrderPayments(null, (err as Error).message);
    }
  }
}

/** One email a day, with what was found and where to look. */
export function stuckPaymentAlert(report: StuckPaymentReport): OpsAlert {
  const actionable = report.rows.filter((r) => ACTIONABLE_FINDINGS.includes(r.finding));
  const captured = actionable.filter((r) => r.finding === 'CAPTURED_NOT_RECORDED').length;
  const facts: OpsAlert['facts'] = { checkedAt: report.checkedAt, examined: report.examined };
  for (const [k, n] of Object.entries(report.counts)) facts[k] = n as number;
  actionable.slice(0, 10).forEach((r, i) => {
    facts[`payment${i + 1}`] =
      `${r.finding} booking ${r.bookingId} ${r.provider} ${r.providerOrderId ?? '-'} ` +
      `${r.amountMinor} ${r.currency}`;
  });
  return {
    kind: 'PAYMENT_RECONCILIATION',
    key: report.checkedAt.slice(0, 10),
    summary:
      captured > 0
        ? `Payment reconciliation: ${captured} captured payment(s) with no booking or refund record`
        : `Payment reconciliation: ${actionable.length} payment record(s) disagree with the provider`,
    facts,
    where:
      'Nothing was changed. The audit log entry PAYMENT_STUCK_CHECK_RUN lists every payment. ' +
      'CAPTURED_NOT_RECORDED first: the buyer paid and has no ticket; check Admin console > ' +
      'Finance reconciliation and the provider dashboard. The others are record corrections a ' +
      'person approves.',
  };
}
