import { HttpStatus, Injectable } from '@nestjs/common';
import { OrganizationStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { FinanceOverviewService } from './finance-overview.service';
import { PayoutsService } from './payouts.service';
import { PayoutSettingsService } from './payout-settings.service';
import {
  ProviderFundsService,
  fundsWaitingMessage,
  type ProviderFundsReport,
} from './provider-funds.service';
import {
  organizerCostOf,
  organizerShareOfRefund,
  REFUND_ORGANIZER_COST_SELECT,
} from './currency-settlement.calculator';

/*
  ── THE PAYOUT DESK ──────────────────────────────────────────────────────────────────────
  One place where staff see every organizer who is owed money and pay them, without signing in
  as the organizer. Nothing here computes money of its own:
  - earned / paid / in a payout come from the finance overview (stored columns),
  - "available now" and "held, until when" come from the organizer's own settlement summary
    (`PayoutsService.summaryFor`, the same eligibility the payout is written with),
  - "why it cannot be paid" is the verdict an open payout already gets (`holdsFor`), plus
    disputes, the minimum, suspension and the holding period,
  - provider funds are asked of Razorpay/Stripe only when somebody presses refresh.
  Preparing a payout is `adminGenerate` (the same `raise` as the organizer's button and the
  automatic run). Nothing here, or anywhere, transfers money.
*/

export interface DeskBlocker {
  code: string;
  message: string;
  action?: { label: string; href: string };
}

export interface DeskRow {
  organizationId: string;
  name: string;
  currency: string;
  bookings: number;
  ticketSalesMinor: number;
  discountMinor: number;
  /** Booking (platform) fee buyers paid on top of the ticket price. Never the organizer's. */
  customerPlatformFeesMinor: number;
  /** Payment processing fee buyers paid on top of the ticket price. Never the organizer's. */
  customerProcessingFeesMinor: number;
  /** Fees the organizer bore plus their share of refunds and lost chargebacks. */
  organizerDeductionsMinor: number;
  netEarningsMinor: number;
  /** Past the holding period and not in a payout (provider funds aside). */
  availableMinor: number;
  /**
   * What may actually be prepared now: `availableMinor` once the provider has settled every
   * payment in it, else 0. "Available" is a holding-period fact; "ready" also needs the money.
   */
  readyMinor: number;
  /** The recorded provider evidence for `availableMinor`. Null when nothing is available. */
  availableFunds: {
    paymentCount: number;
    settledCount: number;
    requiredMinor: number;
    settledMinor: number;
    waitingMinor: number;
    unbackedBookingCount: number;
    proven: boolean;
    expectedBy: string | null;
  } | null;
  /** The last time somebody asked the provider (persisted), with its answer. */
  lastFundsCheck: {
    checkedAt: string;
    paymentCount: number;
    settledCount: number;
    settledMinor: number;
    pendingMinor: number;
    unknownMinor: number;
  } | null;
  /** Of `paidMinor`, paid outside the console and recorded afterwards. */
  paidExternallyMinor: number;
  heldMinor: number;
  inPayoutMinor: number;
  paidMinor: number;
  /** Earned and not yet paid (available + held + in a payout). */
  outstandingMinor: number;
  heldEvents: Array<{
    eventId: string;
    eventTitle: string;
    amountMinor: number;
    payableFrom: string;
    holdDays: number | null;
    holdSource: string | null;
  }>;
  openPayouts: Array<{ id: string; netMinor: number; status: string; createdAt: string }>;
  nextStep: 'RECORD_TRANSFER' | 'WAIT_FOR_FUNDS' | 'PREPARE' | 'WAIT' | 'RESOLVE' | 'NONE';
  blockers: DeskBlocker[];
}

const OPEN = ['PENDING', 'SCHEDULED'];
const MAX_ROWS = 200;

@Injectable()
export class PayoutDeskService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly overview: FinanceOverviewService,
    private readonly payouts: PayoutsService,
    private readonly settings: PayoutSettingsService,
    private readonly funds: ProviderFundsService,
  ) {}

  /** Every organizer/currency with money owed or a payout waiting, most owed first. */
  async list(viewer: Pick<RequestUser, 'id' | 'roles'>, organizationIds?: string[]) {
    const ov = await this.overview.overview(new Date(), organizationIds, {
      limit: MAX_ROWS,
      includeOpenPayouts: true,
    });
    const owed = ov.topUnpaid;
    if (owed.length === 0) return { asOf: ov.asOf, rows: [] as DeskRow[] };
    const orgIds = [...new Set(owed.map((o) => o.organizationId))];

    const [fees, refunds, orgs, disputes, openPayouts, checks] = await Promise.all([
      this.prisma.booking.groupBy({
        by: ['organizationId', 'currency', 'feeMode'],
        where: {
          organizationId: { in: orgIds },
          paymentMethod: 'ONLINE',
          confirmedAt: { not: null },
        },
        _count: { _all: true },
        _sum: {
          subtotalMinor: true,
          discountMinor: true,
          bookingFeeMinor: true,
          paymentFeeMinor: true,
          customerFeeMinor: true,
          organizerFeeMinor: true,
        },
      }),
      this.prisma.refund.findMany({
        where: {
          organizationId: { in: orgIds },
          status: 'COMPLETED',
          booking: { paymentMethod: 'ONLINE' },
        },
        select: {
          organizationId: true,
          amountMinor: true,
          taxAddedMinor: true,
          platformFeeRefundedMinor: true,
          ...REFUND_ORGANIZER_COST_SELECT,
          booking: { select: { currency: true } },
        },
      }),
      this.prisma.organization.findMany({
        where: { id: { in: orgIds } },
        select: { id: true, status: true },
      }),
      this.prisma.dispute.groupBy({
        by: ['organizationId', 'currency'],
        where: {
          organizationId: { in: orgIds },
          status: { in: ['NEEDS_RESPONSE', 'UNDER_REVIEW'] as never[] },
        },
        _count: { _all: true },
      }),
      this.prisma.payout.findMany({
        where: { organizationId: { in: orgIds }, status: { in: OPEN as never[] } },
        select: {
          id: true,
          organizationId: true,
          currency: true,
          netMinor: true,
          status: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.providerFundsCheck.findMany({ where: { organizationId: { in: orgIds } } }),
    ]);
    const key = (o: string, c: string) => `${o}|${c.toUpperCase()}`;
    const checkBy = new Map(checks.map((c) => [key(c.organizationId, c.currency), c]));
    const statusOf = new Map(orgs.map((o) => [o.id, o.status]));

    // The organizer's own settlement summary: what is payable now and what is held until when.
    /*
      One summary (a short transaction) per organizer, at most four at a time: all at once
      exhausted the connection pool on QA's few dozen organizers and failed the whole page.
    */
    const summaries = new Map(
      await mapLimit(orgIds, 4, async (id) => [id, await this.payouts.summaryFor(id)] as const),
    );
    const terms = new Map(
      await mapLimit(orgIds, 4, async (id) => [id, await this.settings.effectiveFor(id)] as const),
    );
    const holds = await this.payouts.holdsFor(
      owed.map((o) => ({
        id: key(o.organizationId, o.currency),
        organizationId: o.organizationId,
        currency: o.currency.toUpperCase(),
        netMinor: Math.max(1, o.earnedMinor - o.paidMinor),
      })),
      viewer,
    );
    const holdBy = new Map(holds.map((h) => [h.id, h.hold]));
    // Whether the provider has paid the platform for each prepared payout (recorded evidence).
    const fundsBy = await this.payouts.openPayoutFunds(openPayouts);

    const rows: DeskRow[] = owed.map((o) => {
      const cur = o.currency.toUpperCase();
      const k = key(o.organizationId, cur);
      let sales = 0;
      let discount = 0;
      let platform = 0;
      let processing = 0;
      let organizerFee = 0;
      let bookings = 0;
      for (const f of fees) {
        if (key(f.organizationId, f.currency) !== k) continue;
        const s = f._sum;
        bookings += f._count._all;
        sales += s.subtotalMinor ?? 0;
        discount += s.discountMinor ?? 0;
        organizerFee += s.organizerFeeMinor ?? 0;
        const bf = s.bookingFeeMinor ?? 0;
        const pf = s.paymentFeeMinor ?? 0;
        const cf = s.customerFeeMinor ?? 0;
        if (f.feeMode === 'CUSTOMER_PAYS') {
          platform += bf;
          processing += pf;
        } else if (f.feeMode === 'SHARED' && bf + pf > 0) {
          // The buyer's share split in proportion to the two fees.
          const p = Math.round((cf * bf) / (bf + pf));
          platform += p;
          processing += cf - p;
        }
      }
      const refundShare = refunds
        .filter((r) => key(r.organizationId, r.booking.currency) === k)
        .reduce(
          (t, r) =>
            t +
            organizerShareOfRefund({
              ...r,
              organizerCostMinor: organizerCostOf(r),
              currency: r.booking.currency,
            }),
          0,
        );
      const summary = summaries.get(o.organizationId);
      const sc = summary?.currencies.find((c) => c.currency.toUpperCase() === cur);
      const available = Math.max(0, sc?.net ?? 0);
      const held = (summary?.heldRevenue ?? []).filter((h) => h.currency.toUpperCase() === cur);
      const open = openPayouts.filter((p) => key(p.organizationId, p.currency) === k);
      const inPayout = open.reduce((t, p) => t + p.netMinor, 0);
      const heldMinor = held.reduce((t, h) => t + h.grossMinor, 0);

      const blockers: DeskBlocker[] = [];
      if (statusOf.get(o.organizationId) === OrganizationStatus.SUSPENDED) {
        blockers.push({
          code: 'ORGANIZATION_SUSPENDED',
          message: 'This organizer is suspended, so nothing can be prepared or paid.',
          action: { label: 'Open the organizer', href: '/admin/organizers' },
        });
      }
      const hold = holdBy.get(k);
      if (hold) {
        blockers.push({
          code: hold.code,
          // The verdict is worded for an open payout; here there may not be one yet.
          message: hold.message.replace(/^This payout is on hold:/, 'Payment is on hold:'),
          action: hold.code.startsWith('DESTINATION_')
            ? { label: 'Bank accounts', href: '/admin/payouts#bank-accounts' }
            : undefined,
        });
      }
      // Nothing prepared yet: the money past its hold is ready only once the provider has paid.
      const availableFunds = available > 0 ? (sc?.funds ?? null) : null;
      const awaitingFunds = open.length === 0 && availableFunds !== null && !availableFunds.proven;
      if (awaitingFunds) {
        blockers.push({
          code: 'PROVIDER_FUNDS_PENDING',
          message: fundsWaitingMessage(cur, availableFunds),
          action: {
            label: 'Check with the provider',
            href: `/admin/payouts/organizations/${o.organizationId}?currency=${cur}#provider-funds`,
          },
        });
      }
      const unfunded = open.filter((p) => fundsBy.get(p.id)?.proven === false);
      if (unfunded.length > 0) {
        const f = fundsBy.get(unfunded[0].id)!;
        blockers.push({
          code: 'PROVIDER_FUNDS_PENDING',
          message: fundsWaitingMessage(cur, f),
          action: {
            label: 'Check with the provider',
            href: `/admin/payouts/organizations/${o.organizationId}?currency=${cur}#provider-funds`,
          },
        });
      }
      const disputeCount =
        disputes.find((d) => key(d.organizationId ?? '', d.currency) === k)?._count._all ?? 0;
      if (disputeCount > 0) {
        blockers.push({
          code: 'OPEN_DISPUTE',
          message: `${disputeCount} open chargeback${disputeCount === 1 ? '' : 's'}: those bookings are left out until decided.`,
          action: { label: 'Disputes', href: '/admin/disputes' },
        });
      }
      const minimum = terms.get(o.organizationId)?.minPayoutMinor[cur] ?? 0;
      if (available > 0 && available < minimum) {
        blockers.push({
          code: 'BELOW_MINIMUM',
          message: `Available money is below this organizer's minimum payout; it waits for the next one.`,
        });
      }
      if (available <= 0 && heldMinor > 0 && open.length === 0) {
        const first = [...held].sort((a, b) => a.payableFrom.localeCompare(b.payableFrom))[0];
        blockers.push({
          code: 'HELD',
          message: `Nothing is payable yet. ${first.eventTitle} becomes payable on ${first.payableFrom.slice(0, 10)} (${first.holdDays ?? summary?.holdDays}-day holding period after the show).`,
          action: {
            label: 'Approve early payout',
            href: `/admin/payouts/organizations/${o.organizationId}?currency=${cur}#events`,
          },
        });
      }

      const hard = blockers.some(
        (b) =>
          b.code !== 'HELD' && b.code !== 'OPEN_DISPUTE' && b.code !== 'PROVIDER_FUNDS_PENDING',
      );
      const nextStep: DeskRow['nextStep'] =
        open.length > 0
          ? hard
            ? 'RESOLVE'
            : unfunded.length > 0
              ? 'WAIT_FOR_FUNDS'
              : 'RECORD_TRANSFER'
          : available > 0
            ? hard
              ? 'RESOLVE'
              : awaitingFunds
                ? 'WAIT_FOR_FUNDS'
                : 'PREPARE'
            : heldMinor > 0
              ? 'WAIT'
              : 'NONE';

      return {
        organizationId: o.organizationId,
        name: o.name,
        currency: cur,
        bookings,
        ticketSalesMinor: sales,
        discountMinor: discount,
        customerPlatformFeesMinor: platform,
        customerProcessingFeesMinor: processing,
        organizerDeductionsMinor: organizerFee + refundShare,
        netEarningsMinor: o.earnedMinor,
        availableMinor: available,
        readyMinor: open.length === 0 && !hard && !awaitingFunds ? available : 0,
        availableFunds,
        lastFundsCheck: (() => {
          const c = checkBy.get(k);
          return c
            ? {
                checkedAt: c.checkedAt.toISOString(),
                paymentCount: c.paymentCount,
                settledCount: c.settledCount,
                settledMinor: c.settledMinor,
                pendingMinor: c.pendingMinor,
                unknownMinor: c.unknownMinor,
              }
            : null;
        })(),
        paidExternallyMinor: sc?.paidExternally ?? 0,
        heldMinor,
        inPayoutMinor: inPayout,
        paidMinor: o.paidMinor,
        outstandingMinor: o.earnedMinor - o.paidMinor,
        heldEvents: held.map((h) => ({
          eventId: h.eventId,
          eventTitle: h.eventTitle,
          amountMinor: h.grossMinor,
          payableFrom: h.payableFrom,
          holdDays: h.holdDays ?? null,
          holdSource: h.holdSource ?? null,
        })),
        openPayouts: open.map((p) => ({
          id: p.id,
          netMinor: p.netMinor,
          status: p.status,
          createdAt: p.createdAt.toISOString(),
        })),
        nextStep,
        blockers,
      };
    });
    return { asOf: ov.asOf, rows };
  }

  /** One organizer's desk rows (one per currency), its payouts and its bank accounts (masked). */
  async organization(viewer: Pick<RequestUser, 'id' | 'roles'>, organizationId: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true, status: true, registeredCountry: true },
    });
    if (!org) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organizer not found.', HttpStatus.NOT_FOUND);
    }
    const [{ rows }, payouts, accounts, terms, eventHolds] = await Promise.all([
      this.list(viewer, [organizationId]),
      this.prisma.payout.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          currency: true,
          netMinor: true,
          status: true,
          createdAt: true,
          paidAt: true,
          paidReference: true,
          eventId: true,
          origin: true,
          external: {
            select: {
              method: true,
              methodDetail: true,
              fundingSource: true,
              paidAt: true,
              reimbursedAt: true,
            },
          },
        },
      }),
      this.prisma.organizerPayoutAccount.findMany({
        where: { organizationId },
        select: {
          id: true,
          currency: true,
          holderName: true,
          bankName: true,
          accountLast4: true,
          verifiedAt: true,
          rejectedAt: true,
          disputedAt: true,
          ownerConfirmedAt: true,
        },
      }),
      this.settings.effectiveFor(organizationId),
      // Every event with its own holding period, so the effective terms are on the page.
      this.prisma.event.findMany({
        where: { organizationId, payoutHoldDays: { not: null } },
        select: { id: true, title: true, payoutHoldDays: true, payoutHoldReason: true },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
    ]);
    return {
      organization: org,
      terms: { holdDays: terms.holdDays, autoGenerate: terms.autoGenerate },
      eventHolds: eventHolds.map((e) => ({
        eventId: e.id,
        eventTitle: e.title,
        holdDays: e.payoutHoldDays,
        reason: e.payoutHoldReason ?? null,
      })),
      rows,
      payouts,
      accounts,
    };
  }

  /**
   * Whether Razorpay/Stripe has paid the platform for an organizer's money that has not been paid
   * out yet (available, held, or prepared and waiting). Asked live, read only; unknown is never
   * "received".
   */
  async providerFunds(
    organizationId: string,
    currency: string,
    checkedById?: string,
  ): Promise<ProviderFundsReport> {
    const cur = currency.toUpperCase();
    const paid = await this.prisma.payoutAllocation.findMany({
      where: {
        // Only PAID payouts are behind us: money prepared but not yet sent is still outstanding.
        payout: { organizationId, status: 'PAID' },
        NOT: { subtotalMinor: 0, refundShareMinor: { gt: 0 } },
      },
      select: { bookingId: true },
    });
    const bookings = await this.prisma.booking.findMany({
      where: {
        organizationId,
        currency: { equals: cur, mode: 'insensitive' },
        paymentMethod: 'ONLINE',
        confirmedAt: { not: null },
        status: 'CONFIRMED',
        event: { status: { not: 'CANCELLED' } },
        id: { notIn: paid.map((p) => p.bookingId) },
      },
      select: { id: true },
    });
    const report = await this.funds.forBookings(
      bookings.map((b) => b.id),
      cur,
    );
    // Remembered, so the page shows the verified answer after a reload without asking again.
    const counts = {
      checkedAt: new Date(report.checkedAt),
      checkedById: checkedById ?? null,
      paymentCount: report.items.length,
      settledCount: report.items.filter((i) => i.state === 'SETTLED').length,
      settledMinor: report.settledMinor,
      pendingMinor: report.pendingMinor,
      unknownMinor: report.unknownMinor,
    };
    await this.prisma.providerFundsCheck
      .upsert({
        where: { organizationId_currency: { organizationId, currency: cur } },
        create: { organizationId, currency: cur, ...counts },
        update: counts,
      })
      .catch(() => undefined);
    return report;
  }
}

/** `Promise.all` over `items`, never more than `limit` in flight; results in input order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
