import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  RESERVE_WINDOW_DAYS,
  liabilityBucket,
  settlementOutstandingMinor,
} from './platform-earnings-rules';

const CAPTURED = ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;
/** Buyer refunds that are owed but have not left the Stripe balance yet. */
const OPEN_REFUND = ['REQUESTED', 'APPROVED', 'PROCESSING'] as const;
/**
 * A Stripe payment whose charge may have succeeded at Stripe while our row has not caught up
 * (the webhook is delayed, failed or dead-lettered). Its money can already be in the balance.
 */
const IN_FLIGHT = ['PROCESSING', 'AUTHORIZED'] as const;

/** Organizer money for Stripe-collected sales, per currency (lower case), in minor units. */
export interface StripeLiabilities {
  currency: string;
  /** AUTOMATIC settlements whose event has not finished its hold (PENDING / HELD / BLOCKED). */
  automaticHeldMinor: number;
  /** AUTOMATIC settlements due or being paid (ELIGIBLE / APPROVED / FAILED / ...), not yet transferred. */
  automaticDueMinor: number;
  /** MANUAL settlements not yet covered by a PAID manual payout. */
  manualUnpaidMinor: number;
  /** Captured Stripe payments not yet linked to any settlement (organizer net, in full). */
  unlinkedPaymentsMinor: number;
  /**
   * Stripe payments started at Stripe (a PaymentIntent exists) but not yet recorded as
   * succeeded: counted in full (what the buyer pays), as the charge may already be in the balance.
   */
  inFlightPaymentsMinor: number;
  /** Sum of the five lines above: organizer money still in the platform's Stripe balance. */
  totalMinor: number;
  /** Buyer refunds approved or in flight, not yet sent. */
  refundLiabilityMinor: number;
  /** What buyers paid in the last RESERVE_WINDOW_DAYS, net of refunds (reserve basis). */
  recentCapturedMinor: number;
  /** Display only (no longer in the platform balance): transferred, not yet seen paid to a bank. */
  inConnectedAccountsMinor: number;
  /** Display only: transferred and carried to the organizer's bank by a paid payout. */
  paidToBankMinor: number;
}

/**
 * Where the money collected through Stripe stands, from our own records. READ ONLY.
 *
 * The one place that says how much of the platform's Stripe balance belongs to organizers and
 * buyers. The platform earnings sweep pays out only what is left after these, and the admin
 * finance page shows the same figures, so what the page says and what the sweep does cannot
 * disagree.
 */
@Injectable()
export class StripeMoneyPositionService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * @param scope Only these organizations' money. Production reads everything; the integration
   *   test scopes to its own world so suites writing in parallel cannot move its figures.
   */
  async liabilities(
    now = new Date(),
    scope?: { organizationIds: string[] },
  ): Promise<Map<string, StripeLiabilities>> {
    const orgs = scope ? { organizationId: { in: scope.organizationIds } } : {};
    const out = new Map<string, StripeLiabilities>();
    const of = (currency: string): StripeLiabilities => {
      const c = currency.toLowerCase();
      let l = out.get(c);
      if (!l) {
        l = {
          currency: c,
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
        out.set(c, l);
      }
      return l;
    };

    const settlements = await this.prisma.settlement.findMany({
      where: { provider: 'stripe', ...orgs },
      select: {
        eventId: true,
        currency: true,
        payoutMode: true,
        status: true,
        grossSalesMinor: true,
        refundsMinor: true,
        disputesMinor: true,
        transferredMinor: true,
        providerTransferId: true,
        transferConfirmedAt: true,
      },
    });

    // Manual path: what PAID manual payouts allocated, per event and currency.
    const manualEvents = settlements
      .filter((s) => s.payoutMode !== 'AUTOMATIC' && !s.providerTransferId)
      .map((s) => s.eventId);
    const paidAlloc = new Map<string, number>();
    if (manualEvents.length) {
      const rows = await this.prisma.payoutAllocation.groupBy({
        by: ['eventId', 'currency'],
        where: { eventId: { in: manualEvents }, payout: { status: 'PAID' } },
        _sum: { allocatedNetMinor: true },
      });
      for (const r of rows) {
        const k = `${r.eventId}|${r.currency.toLowerCase()}`;
        paidAlloc.set(k, (paidAlloc.get(k) ?? 0) + (r._sum.allocatedNetMinor ?? 0));
      }
    }

    const transferred: Array<{ currency: string; transferId: string; amount: number }> = [];
    for (const s of settlements) {
      const l = of(s.currency);
      const outstanding = settlementOutstandingMinor({
        ...s,
        manualPaidMinor: paidAlloc.get(`${s.eventId}|${s.currency.toLowerCase()}`) ?? 0,
      });
      const bucket = liabilityBucket(s);
      if (bucket === 'AUTOMATIC_HELD') l.automaticHeldMinor += outstanding;
      else if (bucket === 'AUTOMATIC_DUE') l.automaticDueMinor += outstanding;
      else l.manualUnpaidMinor += outstanding;
      if (s.providerTransferId && s.transferConfirmedAt && s.transferredMinor > 0) {
        transferred.push({
          currency: s.currency,
          transferId: s.providerTransferId,
          amount: s.transferredMinor,
        });
      }
    }

    const unlinked = await this.prisma.payment.groupBy({
      by: ['currency'],
      where: {
        provider: 'stripe',
        status: { in: [...CAPTURED] },
        settlementId: null,
        ...(scope ? { booking: orgs } : {}),
      },
      _sum: { organizerNetMinor: true },
    });
    for (const u of unlinked) of(u.currency).unlinkedPaymentsMinor += u._sum.organizerNetMinor ?? 0;

    const inFlight = await this.prisma.payment.groupBy({
      by: ['currency'],
      where: {
        provider: 'stripe',
        status: { in: [...IN_FLIGHT] },
        providerPaymentIntentId: { not: null },
        ...(scope ? { booking: orgs } : {}),
      },
      _sum: { amountMinor: true },
    });
    for (const f of inFlight) of(f.currency).inFlightPaymentsMinor += f._sum.amountMinor ?? 0;

    const refunds = await this.prisma.refund.findMany({
      where: {
        status: { in: [...OPEN_REFUND] },
        booking: { payment: { provider: 'stripe' } },
        ...orgs,
      },
      select: { amountMinor: true, booking: { select: { currency: true } } },
    });
    for (const r of refunds) of(r.booking.currency).refundLiabilityMinor += r.amountMinor;

    const since = new Date(now.getTime() - RESERVE_WINDOW_DAYS * 24 * 3600 * 1000);
    const recent = await this.prisma.payment.groupBy({
      by: ['currency'],
      where: {
        provider: 'stripe',
        status: { in: [...CAPTURED] },
        paidAt: { gte: since },
        ...(scope ? { booking: orgs } : {}),
      },
      _sum: { amountMinor: true, refundedMinor: true },
    });
    for (const r of recent) {
      of(r.currency).recentCapturedMinor += Math.max(
        0,
        (r._sum.amountMinor ?? 0) - (r._sum.refundedMinor ?? 0),
      );
    }

    // Display only: the bank step of what was transferred.
    if (transferred.length) {
      const paid = await this.prisma.connectedAccountPayout.findMany({
        where: { status: 'paid', transferIds: { hasSome: transferred.map((t) => t.transferId) } },
        select: { transferIds: true },
      });
      const inBank = new Set(paid.flatMap((p) => p.transferIds));
      for (const t of transferred) {
        const l = of(t.currency);
        if (inBank.has(t.transferId)) l.paidToBankMinor += t.amount;
        else l.inConnectedAccountsMinor += t.amount;
      }
    }

    for (const l of out.values()) {
      l.totalMinor =
        l.automaticHeldMinor +
        l.automaticDueMinor +
        l.manualUnpaidMinor +
        l.unlinkedPaymentsMinor +
        l.inFlightPaymentsMinor;
    }
    return out;
  }
}
