import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { holdsBooking } from '../refunds/cancellation-cost-rules';
import { processingFeeSplit, type ProcessingFeeSplit } from '../finance/processing-fee-split';
import {
  organizerCostOf,
  organizerShareOfRefund,
  REFUND_ORGANIZER_COST_SELECT,
} from './currency-settlement.calculator';

/*
  ── THE PLATFORM'S MONEY, PER CURRENCY, IN ONE PLACE ──────────────────────────────────────
  For the admin finance overview. Every figure is a plain sum of stored columns - bookings,
  payments, refunds, payouts - so it can be checked with one query each, and nothing is
  re-derived from today's fee settings: a booking's fees are the ones written when it was sold.

  Kept apart, because they are different money and adding them misleads:
  - what buyers paid (ticket sales, fees they paid on top, tax added),
  - what the platform keeps (fees, whoever bore them) and what the provider charged us,
  - what organizers are owed (their share of sales, less their fees and their share of refunds)
    and where that stands (paid, in a payout, not yet in one).

  Online bookings only: cash taken at the venue never reached the platform. Currencies are never
  combined. "Not yet in a payout" holds both money still in its holding period and money ready to
  settle; telling them apart needs each organizer's terms, which is the organizer's Finance page.
*/
export interface FinanceOverviewCurrency {
  currency: string;
  bookings: number;
  ticketSalesMinor: number;
  discountMinor: number;
  buyerFeesMinor: number;
  organizerFeesMinor: number;
  /** ETicketsGo's booking fees, whoever paid them. Platform income. */
  bookingFeesMinor: number;
  /** Payment processing, passed through to Razorpay / Stripe. Never platform income. */
  paymentFeesMinor: number;
  taxMinor: number;
  collectedMinor: number;
  capturedPayments: number;
  providerCostMinor: number;
  /** Captured payments whose provider cost was never recorded: the cost above is a floor. */
  providerCostUnknown: number;
  refundedToBuyersMinor: number;
  organizerRefundShareMinor: number;
  /**
   * Payment processing on cancelled bookings: the provider's actual fee on payments whose
   * cancellation the ORGANIZER bears, charged to the organizer. Already inside `organizerRefundShareMinor`
   * (one rule, `organizerShareOfRefund`); stated on its own so it can be named on screen.
   */
  cancellationProcessingMinor: number;
  /**
   * Cancelled bookings held out of payouts over their processing cost: the organizer bears it and
   * the provider's fee is not known yet, or nobody has decided who bears it (UNDECIDED).
   */
  cancellationProcessingPending: number;
  /** Of those, the ones waiting for an admin to decide who bears the cost. */
  cancellationProcessingUndecided: number;
  /**
   * Cancellation processing cost absorbed by ETicketsGo: the provider's actual fee on cancellations
   * an admin put on the platform (its fault, or chosen, or waived). Never charged to an organizer
   * and not inside any organizer figure: the platform's own cost.
   */
  cancellationProcessingAbsorbedMinor: number;
  /** Absorbed costs whose figure is not known (waived before the provider stated it). */
  cancellationProcessingAbsorbedUnknown: number;
  organizerEarningsMinor: number;
  paidMinor: number;
  inPayoutMinor: number;
  notYetInPayoutMinor: number;
  failedPayouts: number;
  openDisputes: number;
  /**
   * Payment processing split four ways (`processingFeeSplit`): processing fees collected, the
   * provider's recorded cost, how many payments have no recorded cost, and the difference over
   * the known ones only. Null when the currency has no captured online payment.
   */
  processingSplit: ProcessingFeeSplit | null;
}

export interface FinanceOverview {
  asOf: string;
  currencies: FinanceOverviewCurrency[];
  /** Organizers with the most earned and not yet in a payout, per currency. */
  topUnpaid: Array<{
    organizationId: string;
    name: string;
    currency: string;
    earnedMinor: number;
    paidMinor: number;
    inPayoutMinor: number;
    notYetInPayoutMinor: number;
  }>;
}

const CAPTURED = ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;
const OPEN_PAYOUT = ['PENDING', 'SCHEDULED'] as const;

@Injectable()
export class FinanceOverviewService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * @param organizationIds Only these organizations' money. The admin page reads everything; the
   *   integration test scopes to its own world so other suites writing in parallel cannot move it.
   */
  async overview(
    now = new Date(),
    organizationIds?: string[],
    /** The payout desk wants every organizer with money owed or a payout waiting, not a top 10. */
    opts: { limit?: number; includeOpenPayouts?: boolean } = {},
  ): Promise<FinanceOverview> {
    const orgs = organizationIds ? { organizationId: { in: organizationIds } } : {};
    const sold = { paymentMethod: 'ONLINE' as const, confirmedAt: { not: null }, ...orgs };
    const [bookings, payments, unknownCost, refunds, payouts, disputes, pendingCosts, split] =
      await Promise.all([
        this.prisma.booking.groupBy({
          by: ['organizationId', 'currency'],
          where: sold,
          _count: { _all: true },
          _sum: {
            subtotalMinor: true,
            discountMinor: true,
            customerFeeMinor: true,
            organizerFeeMinor: true,
            bookingFeeMinor: true,
            paymentFeeMinor: true,
            taxMinor: true,
          },
        }),
        this.prisma.payment.groupBy({
          by: ['currency'],
          where: {
            status: { in: [...CAPTURED] as never[] },
            ...(organizationIds ? { booking: orgs } : {}),
          },
          _count: { _all: true },
          _sum: { amountMinor: true, processingFeeMinor: true },
        }),
        this.prisma.payment.groupBy({
          by: ['currency'],
          where: {
            status: { in: [...CAPTURED] as never[] },
            processingFeeMinor: null,
            ...(organizationIds ? { booking: orgs } : {}),
          },
          _count: { _all: true },
        }),
        this.prisma.refund.findMany({
          where: { status: 'COMPLETED', booking: { paymentMethod: 'ONLINE' }, ...orgs },
          select: {
            organizationId: true,
            amountMinor: true,
            taxAddedMinor: true,
            platformFeeRefundedMinor: true,
            ...REFUND_ORGANIZER_COST_SELECT,
            booking: { select: { currency: true } },
          },
        }),
        this.prisma.payout.groupBy({
          by: ['organizationId', 'currency', 'status'],
          where: orgs,
          _count: { _all: true },
          _sum: { netMinor: true },
        }),
        this.prisma.dispute.groupBy({
          by: ['currency'],
          where: { status: { in: ['NEEDS_RESPONSE', 'UNDER_REVIEW'] as never[] }, ...orgs },
          _count: { _all: true },
        }),
        this.prisma.cancellationProcessingCost.groupBy({
          by: ['currency', 'status', 'costBearer'],
          where: { status: { in: ['PENDING', 'UNDECIDED', 'ABSORBED'] }, ...orgs },
          _count: { _all: true, amountMinor: true },
          _sum: { amountMinor: true },
        }),
        processingFeeSplit(this.prisma, { organizationIds }),
      ]);

    const up = (c: string | null | undefined) => (c ?? 'INR').toUpperCase();
    const blank = (currency: string): FinanceOverviewCurrency => ({
      currency,
      bookings: 0,
      ticketSalesMinor: 0,
      discountMinor: 0,
      buyerFeesMinor: 0,
      organizerFeesMinor: 0,
      bookingFeesMinor: 0,
      paymentFeesMinor: 0,
      taxMinor: 0,
      collectedMinor: 0,
      capturedPayments: 0,
      providerCostMinor: 0,
      providerCostUnknown: 0,
      refundedToBuyersMinor: 0,
      organizerRefundShareMinor: 0,
      cancellationProcessingMinor: 0,
      cancellationProcessingPending: 0,
      cancellationProcessingUndecided: 0,
      cancellationProcessingAbsorbedMinor: 0,
      cancellationProcessingAbsorbedUnknown: 0,
      organizerEarningsMinor: 0,
      paidMinor: 0,
      inPayoutMinor: 0,
      notYetInPayoutMinor: 0,
      failedPayouts: 0,
      openDisputes: 0,
      processingSplit: null,
    });
    const byCur = new Map<string, FinanceOverviewCurrency>();
    const cur = (c: string) => {
      const key = up(c);
      if (!byCur.has(key)) byCur.set(key, blank(key));
      return byCur.get(key)!;
    };
    // Per organizer and currency: earned, paid, in a payout.
    const org = new Map<string, { earned: number; paid: number; open: number }>();
    const orgRow = (o: string, c: string) => {
      const k = `${o}|${up(c)}`;
      if (!org.has(k)) org.set(k, { earned: 0, paid: 0, open: 0 });
      return org.get(k)!;
    };

    for (const b of bookings) {
      const c = cur(b.currency);
      const s = b._sum;
      c.bookings += b._count._all;
      c.ticketSalesMinor += s.subtotalMinor ?? 0;
      c.discountMinor += s.discountMinor ?? 0;
      c.buyerFeesMinor += s.customerFeeMinor ?? 0;
      c.organizerFeesMinor += s.organizerFeeMinor ?? 0;
      c.bookingFeesMinor += s.bookingFeeMinor ?? 0;
      c.paymentFeesMinor += s.paymentFeeMinor ?? 0;
      c.taxMinor += s.taxMinor ?? 0;
      orgRow(b.organizationId, b.currency).earned +=
        (s.subtotalMinor ?? 0) - (s.discountMinor ?? 0) - (s.organizerFeeMinor ?? 0);
    }
    for (const p of payments) {
      const c = cur(p.currency);
      c.collectedMinor += p._sum.amountMinor ?? 0;
      c.capturedPayments += p._count._all;
      c.providerCostMinor += p._sum.processingFeeMinor ?? 0;
    }
    for (const p of unknownCost) cur(p.currency).providerCostUnknown += p._count._all;
    for (const r of refunds) {
      const c = cur(r.booking.currency);
      const organizerCostMinor = organizerCostOf(r);
      const share = organizerShareOfRefund({
        ...r,
        organizerCostMinor,
        currency: r.booking.currency,
      });
      c.cancellationProcessingMinor += organizerCostMinor;
      c.refundedToBuyersMinor += r.amountMinor;
      c.organizerRefundShareMinor += share;
      orgRow(r.organizationId, r.booking.currency).earned -= share;
    }
    for (const p of payouts) {
      const c = cur(p.currency);
      const net = p._sum.netMinor ?? 0;
      if (p.status === 'PAID') {
        c.paidMinor += net;
        orgRow(p.organizationId, p.currency).paid += net;
      } else if ((OPEN_PAYOUT as readonly string[]).includes(p.status)) {
        c.inPayoutMinor += net;
        orgRow(p.organizationId, p.currency).open += net;
      } else if (p.status === 'FAILED') {
        c.failedPayouts += p._count._all;
      }
    }
    for (const d of disputes) cur(d.currency).openDisputes += d._count._all;
    for (const p of pendingCosts) {
      const c = cur(p.currency);
      if (p.status === 'ABSORBED') {
        // `_count.amountMinor` counts the rows WITH a figure; the rest were waived unknown.
        c.cancellationProcessingAbsorbedMinor += p._sum.amountMinor ?? 0;
        c.cancellationProcessingAbsorbedUnknown += p._count._all - p._count.amountMinor;
      } else if (holdsBooking({ status: p.status, costBearer: p.costBearer })) {
        c.cancellationProcessingPending += p._count._all;
        if (p.status === 'UNDECIDED') c.cancellationProcessingUndecided += p._count._all;
      }
    }
    for (const sp of split) cur(sp.currency).processingSplit = sp;
    for (const c of byCur.values()) {
      c.organizerEarningsMinor =
        c.ticketSalesMinor - c.discountMinor - c.organizerFeesMinor - c.organizerRefundShareMinor;
      c.notYetInPayoutMinor = c.organizerEarningsMinor - c.paidMinor - c.inPayoutMinor;
    }

    const unpaid = [...org.entries()]
      .map(([k, v]) => {
        const [organizationId, currency] = k.split('|');
        return {
          organizationId,
          currency,
          earnedMinor: v.earned,
          paidMinor: v.paid,
          inPayoutMinor: v.open,
          notYetInPayoutMinor: v.earned - v.paid - v.open,
        };
      })
      .filter(
        (r) =>
          r.notYetInPayoutMinor > 0 || (opts.includeOpenPayouts === true && r.inPayoutMinor > 0),
      )
      .sort((a, b) => b.notYetInPayoutMinor - a.notYetInPayoutMinor)
      .slice(0, opts.limit ?? 10);
    const names = await this.prisma.organization.findMany({
      where: { id: { in: unpaid.map((u) => u.organizationId) } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(names.map((n) => [n.id, n.name]));

    return {
      asOf: now.toISOString(),
      currencies: [...byCur.values()]
        .filter((c) => c.bookings > 0 || c.capturedPayments > 0 || c.paidMinor || c.inPayoutMinor)
        .sort((a, b) => a.currency.localeCompare(b.currency)),
      topUnpaid: unpaid.map((u) => ({
        ...u,
        name: nameOf.get(u.organizationId) ?? u.organizationId,
      })),
    };
  }
}
