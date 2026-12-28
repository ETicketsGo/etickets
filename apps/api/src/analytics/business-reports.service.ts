import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ExperienceType,
  MARKETS,
  PayoutStatus,
  emptyOutcomeCounts,
  marketFor,
  type PaymentOutcome,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import {
  PAYMENT_OUTCOME_FACTS,
  PAYMENT_OUTCOME_FACTS_GROUP,
  tallyPaymentOutcomes,
  type PaymentOutcomeFactRow,
} from '../payments/reporting/payment-outcome.query';
import { PayoutsService } from '../payouts/payouts.service';
import {
  calculateCurrencySettlement,
  organizerCostOf,
  organizerShareOfLostDispute,
  organizerShareOfRefund,
  REFUND_ORGANIZER_COST_SELECT,
} from '../payouts/currency-settlement.calculator';
import { AnalyticsService } from './analytics.service';
import {
  addRefund,
  emptyRefundSplit,
  toSettlementRefundRow,
  type RefundSplit,
  type ReportRefundRow,
} from './report-refunds';

// ─────────────────────────── Date-range helpers ───────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

function parseFrom(s?: string): Date | null {
  if (!s) return null;
  return new Date(s.length <= 10 ? `${s}T00:00:00.000Z` : s);
}
function parseTo(s?: string): Date | null {
  if (!s) return null;
  return new Date(s.length <= 10 ? `${s}T23:59:59.999Z` : s);
}

/**
 * Resolve an optional `from`/`to` query pair into a concrete range. Defaults to
 * the last 30 days (inclusive). Date-only strings are widened to cover the whole
 * day so a single-day range still captures that day's activity.
 */
export function resolveRange(from?: string, to?: string): { from: Date; to: Date } {
  const toDate = parseTo(to) ?? new Date();
  const fromDate = parseFrom(from) ?? new Date(toDate.getTime() - 30 * DAY_MS);
  return { from: fromDate, to: toDate };
}

/** Normalise a Postgres `date_trunc` value (Date | string) to a YYYY-MM-DD key. */
function dayKey(d: Date | string): string {
  return new Date(d).toISOString().slice(0, 10);
}

// CSV serialization is shared, injection-safe, and lives in one place.
import { toCsv } from '../common/csv';
import { processingFeeSplit } from '../finance/processing-fee-split';
export { toCsv };

// ─────────────────────────── Report shapes ───────────────────────────

/**
 * The sales figures every sales report leads with, for one currency.
 *
 * ── WHY THE FEES AND THE REFUNDS ARE EACH TWO FIGURES ──────────────────────────────
 * `grossMinor` is ticket face value. Booking and payment fees are paid by the buyer ON TOP of it,
 * so they were never in gross. These reports used to subtract every completed refund from gross,
 * and a cancellation refund gives the buyer the fees back too - so net went below zero by exactly
 * the fees returned (PROD: Rs 99 sold, Rs 100.98 refunded, net -Rs 1.98). A refund is now split
 * by whose money it was (`RefundSplit`), and net takes off only the ticket part.
 *
 * The two fees are also two figures. The booking fee is ETicketsGo's; payment processing is what
 * Razorpay or Stripe charge, passed through. Shown together under "Platform fees" they read as
 * platform income, which processing never is.
 *
 * Online sales only, like a payout. Cash taken at the counter or at the venue never reached the
 * platform and is never paid out, so it is reported beside the online figures
 * (`cashCollectedMinor`), never inside them. A cash booking cancelled with its cash handed back
 * (`cashReturnedAt`) is not counted at all: no `Refund` row is written for it.
 *
 *   netMinor = grossMinor - discountMinor - ticketRefundsMinor - organizerFeeReturnedMinor
 *              - lostChargebacksMinor
 *
 * Gross is the ticket price before a coupon; a refund returns what was paid after it. Leaving
 * the discount in net made a fully refunded Rs 1,000 ticket with a Rs 100 coupon show +Rs 100.
 */
export interface SalesFigures extends RefundSplit {
  /** Online ticket face value, before coupons. Fees not included. */
  grossMinor: number;
  /** Coupon discounts on those sales. */
  discountMinor: number;
  /** ETicketsGo's booking fee, whoever paid it (see `organizerFeeMinor`). */
  bookingFeesMinor: number;
  /** Payment processing (Razorpay / Stripe), passed through. Never platform income. */
  paymentFeesMinor: number;
  /**
   * The part of the two fees above the ORGANIZER paid (fee mode ORGANIZER_PAYS or SHARED). The
   * fee columns hold the whole fee whatever the mode, so "paid by buyers" would not be true.
   */
  organizerFeeMinor: number;
  /**
   * Lost chargebacks: what the provider took back on disputes the platform lost, as the payout
   * ledger takes it (`organizerShareOfLostDispute`), on the bookings sold in the range.
   */
  lostChargebacksMinor: number;
  netMinor: number;
  /** Online bookings. */
  bookings: number;
  /** Cash collected at the counter or venue: never paid out by the platform. */
  cashCollectedMinor: number;
  cashBookings: number;
}

export interface DailyRevenuePoint extends SalesFigures {
  day: string;
}

const emptySales = (): SalesFigures => ({
  grossMinor: 0,
  discountMinor: 0,
  bookingFeesMinor: 0,
  paymentFeesMinor: 0,
  organizerFeeMinor: 0,
  ...emptyRefundSplit(),
  lostChargebacksMinor: 0,
  netMinor: 0,
  bookings: 0,
  cashCollectedMinor: 0,
  cashBookings: 0,
});

/** The keys of `SalesFigures` that are summed; `netMinor` is derived (`withNet`). */
const SUMMED_SALES_KEYS = [
  'grossMinor',
  'discountMinor',
  'bookingFeesMinor',
  'paymentFeesMinor',
  'organizerFeeMinor',
  'ticketRefundsMinor',
  'cancellationProcessingMinor',
  'organizerFeeReturnedMinor',
  'feesGivenBackMinor',
  'taxGivenBackMinor',
  'refundedToBuyersMinor',
  'lostChargebacksMinor',
  'bookings',
  'cashCollectedMinor',
  'cashBookings',
] as const;

function addSales(into: SalesFigures, from: SalesFigures): void {
  for (const k of SUMMED_SALES_KEYS) into[k] += from[k];
}

/**
 * One grouped booking row from the report SQL: online sums and cash sums side by side (FILTER
 * clauses), with cancelled-and-returned cash bookings already left out by `SALES_BOOKINGS`.
 */
interface SalesSqlRow {
  gross: bigint | null;
  discount: bigint | null;
  bookingfee: bigint | null;
  paymentfee: bigint | null;
  organizerfee: bigint | null;
  bookings: bigint | null;
  cash: bigint | null;
  cashbookings: bigint | null;
}

function addSalesRow(into: SalesFigures, r: SalesSqlRow): void {
  into.grossMinor += Number(r.gross ?? 0);
  into.discountMinor += Number(r.discount ?? 0);
  into.bookingFeesMinor += Number(r.bookingfee ?? 0);
  into.paymentFeesMinor += Number(r.paymentfee ?? 0);
  into.organizerFeeMinor += Number(r.organizerfee ?? 0);
  into.bookings += Number(r.bookings ?? 0);
  into.cashCollectedMinor += Number(r.cash ?? 0);
  into.cashBookings += Number(r.cashbookings ?? 0);
}

/*
  The booking columns every sales query selects, written once. Online money in the FILTERed sums,
  cash beside it. Postgres compares the enum column to a text literal, as `organizerDeductions`
  in AnalyticsService does.
*/
const SALES_COLUMNS = Prisma.sql`
  COALESCE(SUM(b."subtotalMinor") FILTER (WHERE b."paymentMethod" = 'ONLINE'), 0)::bigint AS gross,
  COALESCE(SUM(b."discountMinor") FILTER (WHERE b."paymentMethod" = 'ONLINE'), 0)::bigint AS discount,
  COALESCE(SUM(b."bookingFeeMinor") FILTER (WHERE b."paymentMethod" = 'ONLINE'), 0)::bigint AS bookingfee,
  COALESCE(SUM(b."paymentFeeMinor") FILTER (WHERE b."paymentMethod" = 'ONLINE'), 0)::bigint AS paymentfee,
  COALESCE(SUM(b."organizerFeeMinor") FILTER (WHERE b."paymentMethod" = 'ONLINE'), 0)::bigint AS organizerfee,
  COUNT(*) FILTER (WHERE b."paymentMethod" = 'ONLINE')::bigint AS bookings,
  COALESCE(SUM(b."totalMinor") FILTER (WHERE b."paymentMethod" = 'CASH'), 0)::bigint AS cash,
  COUNT(*) FILTER (WHERE b."paymentMethod" = 'CASH')::bigint AS cashbookings
`;

/** Confirmed in the range, less cash bookings cancelled with the cash handed back. */
function salesBookings(from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    b."confirmedAt" IS NOT NULL AND b."confirmedAt" >= ${from} AND b."confirmedAt" <= ${to}
    AND NOT (b."paymentMethod" = 'CASH' AND b."status" = 'CANCELLED' AND b."cashReturnedAt" IS NOT NULL)
  `;
}

/**
 * "Leave out test events": an option of the business performance reports only (sales, top
 * experiences, growth, payments). An event an admin flagged as a platform test
 * (`Event.testMarkedAt`) sold real bookings through real providers, so finance, payouts,
 * settlement, refunds, fees, tax and reconciliation always count them. This option only takes
 * them out of "how is the business doing", and only when an operator asks: off by default.
 */
export interface PerformanceReportOptions {
  excludeTestEvents?: boolean;
}

/** The SQL condition for `PerformanceReportOptions`, on a query that has the booking as `b`. */
export function testEventCondition(opts: PerformanceReportOptions = {}): Prisma.Sql {
  return opts.excludeTestEvents
    ? Prisma.sql`AND NOT EXISTS (
        SELECT 1 FROM "Event" te WHERE te."id" = b."eventId" AND te."testMarkedAt" IS NOT NULL
      )`
    : Prisma.empty;
}

/** The same condition for a Prisma `Booking` where. */
function testEventWhere(opts: PerformanceReportOptions = {}): Prisma.BookingWhereInput {
  return opts.excludeTestEvents ? { event: { testMarkedAt: null } } : {};
}

/**
 * The refunds a sales report counts: COMPLETED refunds of ONLINE bookings, dated by `updatedAt`.
 *
 * The same population and date basis as the payout ledger's refund windows. `Refund` has no
 * completed-at column; the ledger reads `updatedAt` (the last change, which for a completed refund
 * is its completion). `createdAt` is when the refund was asked for, which can be another month.
 */
function reportRefunds(from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    r."status" = 'COMPLETED' AND b."paymentMethod" = 'ONLINE'
    AND r."updatedAt" >= ${from} AND r."updatedAt" <= ${to}
  `;
}

const REFUND_COLUMNS = Prisma.sql`
  r."amountMinor"::bigint AS amount,
  r."taxAddedMinor"::bigint AS taxadded,
  r."platformFeeRefundedMinor"::bigint AS feesreturned,
  r."organizerFeeReturnedMinor"::bigint AS feereturned,
  GREATEST(0, COALESCE(c."amountMinor", 0))::bigint AS processing,
  COUNT(*)::bigint AS refunds
`;

/**
 * The organizer's processing cost on a cancellation rides on its refund, like the payout ledger
 * (`organizerShareOfRefund` adds a CHARGED cost). Every query using `REFUND_COLUMNS` joins this,
 * so report net and payout net take the same cost off.
 */
const REFUND_COST_JOIN = Prisma.sql`
  LEFT JOIN "CancellationProcessingCost" c ON c."refundId" = r."id" AND c."status" = 'CHARGED'
`;

/**
 * The money columns every sales CSV carries, in the page's order. Fees and refunds are separate
 * columns for the reason they are separate figures on screen (`SalesFigures`).
 */
const SALES_CSV_HEADERS = [
  'grossMinor',
  'discountMinor',
  'bookingFeesMinor',
  'paymentProcessingMinor',
  'organizerPaidFeesMinor',
  'ticketRefundsMinor',
  'feesGivenBackMinor',
  'taxGivenBackMinor',
  'refundedToBuyersMinor',
  'lostChargebacksMinor',
  'netMinor',
  'bookings',
  'cashCollectedNotPaidOutMinor',
  'cashBookings',
] as const;
function salesCsvCells(f: SalesFigures): number[] {
  return [
    f.grossMinor,
    f.discountMinor,
    f.bookingFeesMinor,
    f.paymentFeesMinor,
    f.organizerFeeMinor,
    f.ticketRefundsMinor,
    f.feesGivenBackMinor,
    f.taxGivenBackMinor,
    f.refundedToBuyersMinor,
    f.lostChargebacksMinor,
    f.netMinor,
    f.bookings,
    f.cashCollectedMinor,
    f.cashBookings,
  ];
}

/** Net is computed in one place so no report can drift to a different rule. */
function withNet<T extends SalesFigures>(figures: T): T {
  return {
    ...figures,
    /*
      These rows do not take the organizer fee off gross, so the part of it a cancellation handed
      back (already off `ticketRefundsMinor`) is taken off here too: a fully cancelled sale nets to
      minus its processing cost in every fee mode, as the By organizer row and the payout do.
    */
    netMinor:
      figures.grossMinor -
      figures.discountMinor -
      figures.ticketRefundsMinor -
      figures.organizerFeeReturnedMinor -
      figures.lostChargebacksMinor,
  };
}

/**
 * A whole report, for one currency.
 *
 * ── WHY THE REPORT IS A LIST NOW ───────────────────────────────────────────────────
 * These figures were `SUM("subtotalMinor")` across every booking on the platform. That is a
 * valid number only while every seller is in one country. The moment a second currency
 * appears it is rupees plus dollars, printed with one symbol, in a report an operator uses to
 * decide things.
 *
 * There is no correct combined total to offer instead: converting needs an exchange-rate
 * source this platform does not have and a rate valid at the time of each sale. So the report
 * is per currency, and an operator reading a single-currency platform sees exactly what they
 * saw before.
 */
export interface CurrencyRevenueReport {
  currency: string;
  totals: SalesFigures;
  series: DailyRevenuePoint[];
}

export interface DailyRevenueReport {
  from: Date;
  to: Date;
  /** One entry per currency traded in the window, largest gross first. */
  byCurrency: CurrencyRevenueReport[];
  /** True when events flagged as platform tests were left out at the reader's request. */
  testEventsLeftOut: boolean;
}

/**
 * One country the platform sells in, and what it did in the range.
 *
 * ── WHY A COUNTRY REPORT EXISTS WHEN THE MONEY IS PER CURRENCY ──────────────────────
 * Every money figure on this page is grouped by currency, because a rupee and a dollar cannot
 * be added. That is correct, and it is also not what an operator asks: they ask how India did,
 * or whether the United States has started. A currency block answers that only by accident -
 * it happens to be true that INR means India, and it is NOT true that USD means the United
 * States once a second dollar market exists.
 *
 * So the country is read from where the sale happened: the venue of the event. That is the same
 * fact the platform already prices, taxes and routes payment on, so a country report and a tax
 * return cannot disagree about which market a booking belonged to.
 *
 * ── WHY MARKETS WITH NO SALES ARE STILL LISTED ─────────────────────────────────────
 * A report that omits a market with nothing in it cannot be told apart from a report that is
 * broken. "Business reports show only INR" was exactly that question, and the answer - there
 * are no sales outside India yet - was not on the screen. Every configured market appears,
 * with its zeros, so the absence is a stated fact rather than a gap.
 */
export interface MarketRevenueRow extends SalesFigures {
  /** ISO-3166 alpha-2 where the country is a configured market, else null. */
  code: string | null;
  /** The country, as the platform names it, or as the venue row spells it. */
  country: string;
  /** ISO-4217 for the sales counted here. One row per country AND currency. */
  currency: string;
  /**
   * Whether this country is one of the platform's configured markets.
   *
   * False means a venue holds a country the platform has no currency, payment routing or fee
   * configuration for - which is a data problem worth seeing, not a row to hide.
   */
  configured: boolean;
  organizers: number;
  events: number;
}

export interface MarketRevenueReport {
  from: Date;
  to: Date;
  /** Markets with sales first, largest gross first; then the configured markets with none. */
  markets: MarketRevenueRow[];
  /** True when events flagged as platform tests were left out at the reader's request. */
  testEventsLeftOut: boolean;
}

/**
 * One organization's sales in one currency, with net stated as a payout would settle it.
 *
 * The money is `calculateCurrencySettlement` - the payout ledger's own arithmetic - run over the
 * organization's ONLINE bookings confirmed in the range and its completed refunds dated in the
 * range (by `updatedAt`, the ledger's basis):
 *
 *   netMinor = grossMinor - discountMinor - organizerFeeMinor - ticketRefundsMinor
 *
 * This is settlement arithmetic over the range, not a payout forecast: which bookings a payout
 * takes (hold period, events a provider transfer claimed, events not yet completed, revenue
 * already paid) is not modelled. `ticketRefundsMinor` is `organizerShareOfRefund`; fees and added
 * tax a cancellation returned are reported apart and never come off the organizer. Cash is
 * beside it in `cashCollectedMinor` and never in net.
 */
export interface OrganizerRevenueRow extends SalesFigures {
  organizationId: string;
  organizationName: string;
  /**
   * The organization's public contact email, so two organizations with the same name can be
   * told apart. Names are not unique.
   */
  organizationContactEmail: string | null;
  /** An organization selling in two currencies appears once per currency. */
  currency: string;
}

export interface SettlementOrgRow {
  organizationId: string;
  organizationName: string;
  currency: string;
  outstandingMinor: number;
  paidMinor: number;
  outstandingCount: number;
  paidCount: number;
}

/** One currency's payouts — an organizer paid in two currencies appears in both. */
export interface CurrencySettlementReport {
  currency: string;
  totals: { outstandingMinor: number; paidMinor: number; payoutCount: number };
  byOrg: SettlementOrgRow[];
}

export interface SettlementReport {
  byCurrency: CurrencySettlementReport[];
  payouts: Awaited<ReturnType<PayoutsService['adminList']>>;
}

/**
 * Tax on the documents issued in a period: charged on sale documents, given back on credit
 * notes, and the difference. `reversedMinor` is a positive amount (credit notes store their
 * tax negative), so `netMinor = chargedMinor - reversedMinor`.
 */
export interface TaxAmounts {
  chargedMinor: number;
  reversedMinor: number;
  netMinor: number;
}

/** GST components, read from the tax line's label. Null for any other tax. */
export type GstComponent = 'CGST' | 'SGST' | 'UTGST' | 'IGST';

export interface TaxBreakdownRow extends TaxAmounts {
  label: string;
  rateBasisPoints: number;
  component: GstComponent | null;
  /** The value this rate was levied on, net of the value credit notes gave back. */
  netBaseMinor: number;
}

export interface TaxPlaceRow extends TaxAmounts {
  /** The venue's country and state: the place of supply for admission. */
  country: string | null;
  region: string | null;
}

export interface TaxMonthRow extends TaxAmounts {
  /** YYYY-MM, in UTC like every other date on the reports page. */
  month: string;
}

export interface CurrencyTaxReport {
  currency: string;
  /** Tax on the sale documents (tax invoices and receipts) issued in the range. */
  taxChargedMinor: number;
  /** Tax given back by the credit notes issued in the range (refunds and cash cancellations). */
  taxReversedMinor: number;
  /** Charged minus reversed. Negative when a period gave back more than it charged. */
  netTaxMinor: number;
  /** How many sale documents and credit notes the figures come from. */
  invoices: number;
  creditNotes: number;
  /** One row per label + rate: the granularity a filing needs. */
  breakdown: TaxBreakdownRow[];
  byPlace: TaxPlaceRow[];
  byMonth: TaxMonthRow[];
  /**
   * Ticket sales confirmed in the range, before refunds: online and cash, less cash bookings
   * cancelled with the cash handed back.
   */
  grossMinor: number;
  /** The part of `grossMinor` taken in cash at the counter or venue. */
  cashSalesMinor: number;
  /** ETicketsGo's booking fees on those bookings. */
  bookingFeesMinor: number;
  /** Payment processing on those bookings, passed through to Razorpay / Stripe. */
  paymentFeesMinor: number;
  /**
   * Ticket sales plus both fees charged, before refunds. NOT what buyers paid: where the
   * organizer absorbed fees, part of the fees was paid by the organizer.
   */
  taxableBaseMinor: number;
}

export interface TaxReport {
  from: Date;
  to: Date;
  /** Whether any tax rule is configured at all, not whether this period collected any. */
  taxModelled: boolean;
  byCurrency: CurrencyTaxReport[];
  note: string;
}

const GST_COMPONENTS: readonly GstComponent[] = ['CGST', 'SGST', 'UTGST', 'IGST'];

function gstComponent(label: string): GstComponent | null {
  const word = label.trim().toUpperCase();
  return GST_COMPONENTS.find((c) => word === c) ?? null;
}

const emptyAmounts = (): TaxAmounts => ({ chargedMinor: 0, reversedMinor: 0, netMinor: 0 });

/** Add one document group's tax to a running row. `amount` is signed as stored. */
function addTax(row: TaxAmounts, credit: boolean, amount: number): void {
  if (credit) row.reversedMinor -= amount;
  else row.chargedMinor += amount;
  row.netMinor += amount;
}

/** Every report below that carries money is folded per currency by this. */
function blockFor<T>(blocks: Map<string, T>, currency: string, create: () => T): T {
  const existing = blocks.get(currency);
  if (existing) return existing;
  const created = create();
  blocks.set(currency, created);
  return created;
}

/**
 * Business-operations reports (admin-only, read-only). Every figure is composed
 * from the existing analytics/payout aggregate helpers — the only *new* queries
 * are the date-truncated groupings that give a time dimension no helper provides.
 * Nothing here mutates booking / payment / payout state.
 */
@Injectable()
export class BusinessReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly analytics: AnalyticsService,
    private readonly payouts: PayoutsService,
  ) {}

  // ─────────────────────── 1. Daily revenue (time series) ───────────────────────

  /**
   * Lost chargebacks, counted in the period the dispute was LOST, one row per booking.
   *
   * The same disputes and the same amount the payout ledger deducts (`PayoutsService` with
   * `disputesByBooking`): LOST disputes on ONLINE bookings, attached to their booking directly or
   * through the payment, capped per booking by `organizerShareOfLostDispute` against the sale
   * less the organizer share of its completed refunds. The ledger takes a lost dispute once,
   * whenever it is lost, so a period report dates it by when it was lost (`resolvedAt`, or
   * `updatedAt` for a row without one) - not by the sale, which would rewrite a closed period.
   *
   * The cap is per booking across all its disputes, so a range gets the capped total lost by its
   * end less the capped total lost before its start. Consecutive ranges therefore add up to
   * exactly what the ledger deducts.
   */
  private async lostChargebacks(from: Date, to: Date, opts: PerformanceReportOptions = {}) {
    const disputes = await this.prisma.dispute.findMany({
      where: { status: 'LOST' },
      select: {
        amountMinor: true,
        bookingId: true,
        resolvedAt: true,
        updatedAt: true,
        payment: { select: { bookingId: true } },
      },
    });
    type Lost = { before: number; through: number; lastLostAt: Date | null };
    const lostBy = new Map<string, Lost>();
    for (const d of disputes) {
      const id = d.bookingId ?? d.payment?.bookingId;
      if (!id) continue;
      const lostAt = d.resolvedAt ?? d.updatedAt;
      if (lostAt > to) continue;
      const row = lostBy.get(id) ?? { before: 0, through: 0, lastLostAt: null };
      row.through += d.amountMinor;
      if (lostAt < from) row.before += d.amountMinor;
      else if (!row.lastLostAt || lostAt > row.lastLostAt) row.lastLostAt = lostAt;
      lostBy.set(id, row);
    }
    // Only bookings with a dispute lost inside the range can contribute to it.
    const inRange = [...lostBy.entries()].filter(([, l]) => l.lastLostAt);
    if (inRange.length === 0) return [];
    const bookings = await this.prisma.booking.findMany({
      where: {
        id: { in: inRange.map(([id]) => id) },
        paymentMethod: 'ONLINE',
        ...testEventWhere(opts),
      },
      select: {
        id: true,
        organizationId: true,
        currency: true,
        subtotalMinor: true,
        discountMinor: true,
        organizerFeeMinor: true,
        event: { select: { venue: { select: { country: true } } } },
        refunds: {
          where: { status: 'COMPLETED' },
          select: {
            amountMinor: true,
            taxAddedMinor: true,
            platformFeeRefundedMinor: true,
            ...REFUND_ORGANIZER_COST_SELECT,
          },
        },
      },
    });
    return bookings
      .map((b) => {
        const lost = lostBy.get(b.id)!;
        // The same refund share the payout ledger caps a lost dispute with: the returned
        // organizer fee and a CHARGED cancellation cost included.
        const refundShare = b.refunds.reduce(
          (t, r) =>
            t +
            organizerShareOfRefund({
              currency: b.currency,
              amountMinor: r.amountMinor,
              taxAddedMinor: r.taxAddedMinor,
              platformFeeRefundedMinor: r.platformFeeRefundedMinor,
              organizerFeeReturnedMinor: r.organizerFeeReturnedMinor,
              organizerCostMinor: organizerCostOf(r),
            }),
          0,
        );
        const saleNet = b.subtotalMinor - b.discountMinor - b.organizerFeeMinor;
        return {
          organizationId: b.organizationId,
          currency: b.currency,
          day: dayKey(lost.lastLostAt!),
          country: b.event?.venue?.country ?? null,
          lostMinor:
            organizerShareOfLostDispute(saleNet, refundShare, lost.through) -
            organizerShareOfLostDispute(saleNet, refundShare, lost.before),
        };
      })
      .filter((r) => r.lostMinor > 0);
  }

  async dailyRevenue(
    from: Date,
    to: Date,
    opts: PerformanceReportOptions = {},
  ): Promise<DailyRevenueReport> {
    /*
      Every query here carries `currency` in its GROUP BY: a rupee and a dollar are never added.

      Totals are the sum of the day series rather than a second aggregate, so the headline and
      the days cannot disagree. Refunds are read with the three amounts that decide whose money
      they returned (see `ReportRefundRow`) and split by `organizerShareOfRefund`.
    */
    const [salesByDay, refundByDay, lost] = await Promise.all([
      this.prisma.$queryRaw<({ day: Date; currency: string } & SalesSqlRow)[]>`
        SELECT date_trunc('day', b."confirmedAt") AS day,
               b."currency" AS currency,
               ${SALES_COLUMNS}
        FROM "Booking" b
        WHERE ${salesBookings(from, to)} ${testEventCondition(opts)}
        GROUP BY 1, 2 ORDER BY 1 ASC
      `,
      this.prisma.$queryRaw<({ day: Date; currency: string } & ReportRefundRow)[]>`
        SELECT date_trunc('day', r."updatedAt") AS day,
               b."currency" AS currency,
               ${REFUND_COLUMNS}
        FROM "Refund" r
        JOIN "Booking" b ON b."id" = r."bookingId"
        ${REFUND_COST_JOIN}
        WHERE ${reportRefunds(from, to)} ${testEventCondition(opts)}
        GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY 1 ASC
      `,
      this.lostChargebacks(from, to, opts),
    ]);

    /** currency → day → point. */
    const byCurrency = new Map<string, Map<string, DailyRevenuePoint>>();
    const point = (currency: string, key: string): DailyRevenuePoint => {
      const days = blockFor(byCurrency, currency, () => new Map<string, DailyRevenuePoint>());
      return blockFor(days, key, () => ({ day: key, ...emptySales() }));
    };

    for (const r of salesByDay) addSalesRow(point(r.currency, dayKey(r.day)), r);
    // A currency with refunds but no sales in the window still gets a block: money moved.
    for (const r of refundByDay) addRefund(point(r.currency, dayKey(r.day)), r);
    for (const l of lost) point(l.currency, l.day).lostChargebacksMinor += l.lostMinor;

    const reports: CurrencyRevenueReport[] = [...byCurrency.entries()].map(([currency, days]) => {
      const series = [...days.values()].sort((a, b) => a.day.localeCompare(b.day)).map(withNet);
      const totals = emptySales();
      for (const p of series) addSales(totals, p);
      return { currency, totals: withNet(totals), series };
    });

    return {
      from,
      to,
      byCurrency: reports.sort(
        (a, b) => b.totals.grossMinor - a.totals.grossMinor || a.currency.localeCompare(b.currency),
      ),
      testEventsLeftOut: Boolean(opts.excludeTestEvents),
    };
  }

  // ─────────────────────── 2. Organizer revenue (Top Organizers) ───────────────────────

  async organizerRevenue(
    from: Date,
    to: Date,
    limit?: number,
    opts: PerformanceReportOptions = {},
  ) {
    const [salesRows, refundGroups, lost] = await Promise.all([
      /*
        Grouped by organization AND currency.

        An organization selling in two countries appears twice — once per currency — rather
        than once with the two added together. That is not a presentation choice: the sum of a
        rupee and a dollar is not a quantity, and a "Top Organizers" table ordered on it ranks
        by an accident of exchange rates nobody applied.
      */
      this.prisma.$queryRaw<({ organizationid: string; currency: string } & SalesSqlRow)[]>`
        SELECT b."organizationId" AS organizationid,
               b."currency" AS currency,
               ${SALES_COLUMNS}
        FROM "Booking" b
        WHERE ${salesBookings(from, to)} ${testEventCondition(opts)}
        GROUP BY 1, 2
      `,
      // Refunds carry no currency of their own; the booking they returned money from does.
      this.prisma.$queryRaw<({ organizationid: string; currency: string } & ReportRefundRow)[]>`
        SELECT r."organizationId" AS organizationid,
               b."currency" AS currency,
               ${REFUND_COLUMNS}
        FROM "Refund" r
        JOIN "Booking" b ON b."id" = r."bookingId"
        ${REFUND_COST_JOIN}
        WHERE ${reportRefunds(from, to)} ${testEventCondition(opts)}
        GROUP BY 1, 2, 3, 4, 5, 6, 7
      `,
      this.lostChargebacks(from, to, opts),
    ]);

    const key = (organizationId: string, currency: string) => `${organizationId}|${currency}`;
    /*
      Sales and refunds folded per organization and currency. An organization whose only activity
      in the range is a refund (the sale was earlier) still gets a row: money moved, and a payout
      over the same rows would claw it back.
    */
    const groups = new Map<
      string,
      { organizationId: string; currency: string; sales: SalesFigures; refunds: ReportRefundRow[] }
    >();
    const group = (organizationId: string, currency: string) =>
      blockFor(groups, key(organizationId, currency), () => ({
        organizationId,
        currency,
        sales: emptySales(),
        refunds: [],
      }));
    for (const r of salesRows) addSalesRow(group(r.organizationid, r.currency).sales, r);
    for (const r of refundGroups) {
      const g = group(r.organizationid, r.currency);
      g.refunds.push(r);
      addRefund(g.sales, r);
    }
    for (const l of lost) {
      group(l.organizationId, l.currency).sales.lostChargebacksMinor += l.lostMinor;
    }

    const orgs = await this.prisma.organization.findMany({
      where: { id: { in: [...new Set([...groups.values()].map((g) => g.organizationId))] } },
      select: { id: true, name: true, contactEmail: true },
    });
    const orgById = new Map(orgs.map((o) => [o.id, o]));

    let organizers: OrganizerRevenueRow[] = [...groups.values()].map((g) => {
      const f = g.sales;
      /*
        The payout ledger's own arithmetic over this organization's online rows in the range. Not
        a copy of it: a report that re-derives settlement math is how the report and the payout
        came to disagree by the fees a cancellation returned. WHICH rows a payout takes (hold
        period, events a provider transfer claimed, events not yet completed) is not modelled.
      */
      const [settled] = calculateCurrencySettlement({
        revenue: [
          {
            currency: g.currency,
            subtotalMinor: f.grossMinor,
            discountMinor: f.discountMinor,
            bookingFeeMinor: f.bookingFeesMinor,
            paymentFeeMinor: f.paymentFeesMinor,
            organizerFeeMinor: f.organizerFeeMinor,
          },
        ],
        refunds: g.refunds.map((r) => toSettlementRefundRow(g.currency, r)),
      });
      const org = orgById.get(g.organizationId);
      return {
        ...f,
        organizationId: g.organizationId,
        organizationName: org?.name ?? g.organizationId,
        organizationContactEmail: org?.contactEmail ?? null,
        currency: g.currency,
        // The calculator's refund IS the organizer share (`organizerShareOfRefund`).
        ticketRefundsMinor: settled.refund,
        // Then the lost chargebacks, as the payout ledger deducts them after refunds.
        netMinor: settled.net - f.lostChargebacksMinor,
      };
    });
    /*
      Sorted within a currency, then by currency, so the ordering never compares two units.
      A single-currency platform reads exactly as it did.
    */
    organizers.sort((a, b) => a.currency.localeCompare(b.currency) || b.grossMinor - a.grossMinor);
    if (limit && limit > 0) {
      const seen = new Map<string, number>();
      organizers = organizers.filter((row) => {
        const n = (seen.get(row.currency) ?? 0) + 1;
        seen.set(row.currency, n);
        return n <= limit;
      });
    }
    return { from, to, organizers, testEventsLeftOut: Boolean(opts.excludeTestEvents) };
  }

  // ─────────────────────── 3. Settlement / outstanding payouts ───────────────────────

  async settlement(): Promise<SettlementReport> {
    // Reuse PayoutsService.adminList — the payout figures are already computed
    // and snapshotted on each row; we only fold them per org / status here.
    const payouts = await this.payouts.adminList();

    /*
      Folded per currency before per organization.

      Payouts have been one per currency since the payout fix, but this report added every
      payout's `netMinor` into one outstanding figure and the page printed it in rupees — a
      dollar payout was owed as that many paise. Each currency is its own block, as in the
      revenue and platform-fee reports.
    */
    const blocks = new Map<
      string,
      { totals: CurrencySettlementReport['totals']; byOrg: Map<string, SettlementOrgRow> }
    >();
    for (const p of payouts) {
      const currency = p.currency.toUpperCase();
      const block = blockFor(blocks, currency, () => ({
        totals: { outstandingMinor: 0, paidMinor: 0, payoutCount: 0 },
        byOrg: new Map<string, SettlementOrgRow>(),
      }));
      block.totals.payoutCount += 1;
      const entry = blockFor(block.byOrg, p.organizationId, () => ({
        organizationId: p.organizationId,
        organizationName: p.organization?.name ?? p.organizationId,
        currency,
        outstandingMinor: 0,
        paidMinor: 0,
        outstandingCount: 0,
        paidCount: 0,
      }));
      if (p.status === PayoutStatus.PAID) {
        entry.paidMinor += p.netMinor;
        entry.paidCount += 1;
        block.totals.paidMinor += p.netMinor;
      } else if (p.status === PayoutStatus.PENDING || p.status === PayoutStatus.SCHEDULED) {
        entry.outstandingMinor += p.netMinor;
        entry.outstandingCount += 1;
        block.totals.outstandingMinor += p.netMinor;
      }
    }

    return {
      byCurrency: [...blocks.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, block]) => ({
          currency,
          totals: block.totals,
          byOrg: [...block.byOrg.values()].sort((a, b) => b.outstandingMinor - a.outstandingMinor),
        })),
      payouts,
    };
  }

  // ─────────────────────── 3b. By market (country) ───────────────────────

  /**
   * What each country did in the range, and which countries did nothing.
   *
   * Country comes from the venue of the event, joined through the booking. Not from the
   * organizer's registered country: an Indian company running a show in Dubai sold that ticket
   * in the Emirates, and it is the Emirates that decides the currency, the tax and the provider
   * that took the money.
   */
  async marketRevenue(
    from: Date,
    to: Date,
    opts: PerformanceReportOptions = {},
  ): Promise<MarketRevenueReport> {
    const [sales, refunds, lost] = await Promise.all([
      this.prisma.$queryRaw<
        ({
          country: string | null;
          currency: string;
          organizers: bigint;
          events: bigint;
        } & SalesSqlRow)[]
      >`
        SELECT v."country" AS country,
               b."currency" AS currency,
               ${SALES_COLUMNS},
               COUNT(DISTINCT b."organizationId")::bigint AS organizers,
               COUNT(DISTINCT b."eventId")::bigint AS events
        FROM "Booking" b
        JOIN "Event" e ON e."id" = b."eventId"
        JOIN "Venue" v ON v."id" = e."venueId"
        WHERE ${salesBookings(from, to)} ${testEventCondition(opts)}
        GROUP BY 1, 2
      `,
      this.prisma.$queryRaw<({ country: string | null; currency: string } & ReportRefundRow)[]>`
        SELECT v."country" AS country,
               b."currency" AS currency,
               ${REFUND_COLUMNS}
        FROM "Refund" r
        JOIN "Booking" b ON b."id" = r."bookingId"
        JOIN "Event" e ON e."id" = b."eventId"
        JOIN "Venue" v ON v."id" = e."venueId"
        ${REFUND_COST_JOIN}
        WHERE ${reportRefunds(from, to)} ${testEventCondition(opts)}
        GROUP BY 1, 2, 3, 4, 5, 6, 7
      `,
      this.lostChargebacks(from, to, opts),
    ]);

    const rows = new Map<string, MarketRevenueRow>();
    const rowFor = (country: string | null, currency: string): MarketRevenueRow => {
      const market = marketFor(country);
      // A venue with no country at all is still a sale somebody made. It is named as such.
      const name = market?.name ?? country?.trim() ?? 'Country not recorded';
      const key = `${name}|${currency}`;
      const found = rows.get(key);
      if (found) return found;
      const created: MarketRevenueRow = {
        code: market?.code ?? null,
        country: name,
        currency,
        configured: market !== null,
        ...emptySales(),
        organizers: 0,
        events: 0,
      };
      rows.set(key, created);
      return created;
    };

    for (const r of sales) {
      const row = rowFor(r.country, r.currency);
      addSalesRow(row, r);
      /*
        Summed, not assigned. Two spellings of the same country - "India" and "IN" - fold into
        one row here, and each brought its own organizer and event counts. The counts are an
        upper bound where that happens: an organizer selling under both spellings is counted
        twice. A DISTINCT per folded name would need a second query per row, and an operator
        reading "3 organizers" against a market with 2 is a smaller lie than a report that
        splits India in half.
      */
      row.organizers += Number(r.organizers);
      row.events += Number(r.events);
    }
    for (const r of refunds) addRefund(rowFor(r.country, r.currency), r);
    for (const l of lost) rowFor(l.country, l.currency).lostChargebacksMinor += l.lostMinor;
    for (const [k, row] of rows) rows.set(k, withNet(row));

    /*
      Then every configured market that did not appear, with its zeros. This is the half that
      answers "why do I only see India" without anybody having to ask.
    */
    const traded = new Set([...rows.values()].map((r) => r.country));
    const idle: MarketRevenueRow[] = MARKETS.filter((m) => !traded.has(m.name)).map((m) => ({
      code: m.code,
      country: m.name,
      currency: m.currency,
      configured: true,
      ...emptySales(),
      organizers: 0,
      events: 0,
    }));

    return {
      from,
      to,
      markets: [
        ...[...rows.values()].sort((a, b) => b.grossMinor - a.grossMinor),
        ...idle.sort((a, b) => a.country.localeCompare(b.country)),
      ],
      testEventsLeftOut: Boolean(opts.excludeTestEvents),
    };
  }

  /** The same rows as a spreadsheet, for somebody who has to add a column of their own. */
  async marketRevenueCsv(
    from: Date,
    to: Date,
    opts: PerformanceReportOptions = {},
  ): Promise<string> {
    const report = await this.marketRevenue(from, to, opts);
    return toCsv(
      [
        'country',
        'countryCode',
        'currency',
        'configuredMarket',
        ...SALES_CSV_HEADERS,
        'organizers',
        'events',
      ],
      report.markets.map((m) => [
        m.country,
        m.code ?? '',
        m.currency,
        m.configured ? 'yes' : 'no',
        ...salesCsvCells(m),
        m.organizers,
        m.events,
      ]),
    );
  }

  // ─────────────────────── 4. Refund report ───────────────────────

  async refunds(from: Date, to: Date) {
    /*
      Per currency, like every other money figure here. A refund has no currency column; it is
      returned in its booking's, so each grouping joins the booking for it — the same join the
      daily revenue report already makes.
    */
    const [byStatusRaw, byDayRaw] = await Promise.all([
      // Every refund asked for in the range, whatever became of it: the request view.
      this.prisma.$queryRaw<{ currency: string; status: string; count: bigint; amount: bigint }[]>`
        SELECT b."currency" AS currency,
               r."status"::text AS status,
               COUNT(*)::bigint AS count,
               COALESCE(SUM(r."amountMinor"), 0)::bigint AS amount
        FROM "Refund" r
        JOIN "Booking" b ON b."id" = r."bookingId"
        WHERE r."createdAt" >= ${from} AND r."createdAt" <= ${to}
        GROUP BY 1, 2
      `,
      /*
        Completed refunds on the same basis as every other report and the payout ledger
        (`reportRefunds`: COMPLETED, ONLINE bookings, dated by updatedAt), so "Returned to buyers"
        here equals "Total refunded to buyers" on Day by day for the same range. The totals are
        this series summed.
      */
      this.prisma.$queryRaw<
        { day: Date; currency: string; count: bigint; amount: bigint; processing: bigint }[]
      >`
        SELECT date_trunc('day', r."updatedAt") AS day,
               b."currency" AS currency,
               COUNT(*)::bigint AS count,
               SUM(r."amountMinor")::bigint AS amount,
               COALESCE(SUM(GREATEST(0, COALESCE(c."amountMinor", 0))), 0)::bigint AS processing
        FROM "Refund" r
        JOIN "Booking" b ON b."id" = r."bookingId"
        ${REFUND_COST_JOIN}
        WHERE ${reportRefunds(from, to)}
        GROUP BY 1, 2 ORDER BY 1 ASC
      `,
    ]);

    type Block = {
      currency: string;
      /**
       * `cancellationProcessingMinor`: of what the period's completed refunds settle, the payment
       * processing cost organizers bear on their own cancellations. Not returned to buyers, so
       * not in `amountMinor`; it comes off the organizers' payouts.
       */
      totals: { count: number; amountMinor: number; cancellationProcessingMinor: number };
      byStatus: { status: string; count: number; amountMinor: number }[];
      byDay: { day: string; count: number; amountMinor: number }[];
    };
    const blocks = new Map<string, Block>();
    const block = (currency: string) =>
      blockFor(blocks, currency, () => ({
        currency,
        totals: { count: 0, amountMinor: 0, cancellationProcessingMinor: 0 },
        byStatus: [],
        byDay: [],
      }));
    for (const r of byStatusRaw) {
      block(r.currency).byStatus.push({
        status: r.status,
        count: Number(r.count),
        amountMinor: Number(r.amount),
      });
    }
    for (const r of byDayRaw) {
      const b = block(r.currency);
      b.totals.count += Number(r.count);
      b.totals.amountMinor += Number(r.amount);
      b.totals.cancellationProcessingMinor += Number(r.processing ?? 0);
      b.byDay.push({
        day: dayKey(r.day),
        count: Number(r.count),
        amountMinor: Number(r.amount),
      });
    }

    return {
      from,
      to,
      byCurrency: [...blocks.values()].sort(
        (a, b) =>
          b.totals.amountMinor - a.totals.amountMinor || a.currency.localeCompare(b.currency),
      ),
    };
  }

  // ─────────────────────── 5. Platform fees ───────────────────────

  async platformFees(from: Date, to: Date) {
    // Reuse dailyRevenue (which reuses the revenue aggregate), plus the processing split.
    const daily = await this.dailyRevenue(from, to);
    const split = await processingFeeSplit(this.prisma, { from, to });
    return {
      from,
      to,
      /*
        Per currency, for the same reason as everything else here: the platform's fee income in
        rupees and in dollars are two figures, and one of them is not the sum.

        The booking fee is the platform's. Payment processing is reported beside it, never inside
        it: it is what Razorpay or Stripe charge, passed through, and adding it to the booking fee
        overstated platform income by every processing charge.
      */
      byCurrency: daily.byCurrency.map((c) => ({
        currency: c.currency,
        totals: {
          bookingFeesMinor: c.totals.bookingFeesMinor,
          paymentFeesMinor: c.totals.paymentFeesMinor,
          // The part of the two fees above organizers paid (fee mode), not buyers.
          organizerFeeMinor: c.totals.organizerFeeMinor,
          // Booking fees and processing a cancellation gave back to buyers.
          feesGivenBackMinor: c.totals.feesGivenBackMinor,
        },
        /*
          Processing split four ways for bookings confirmed in the range with a captured payment:
          processing fees collected, the provider's recorded cost (never estimated), payments
          with no recorded cost, and the difference over the known ones only.
        */
        processing: split.find((s) => s.currency === c.currency) ?? null,
        series: c.series.map((s) => ({
          day: s.day,
          bookingFeesMinor: s.bookingFeesMinor,
          paymentFeesMinor: s.paymentFeesMinor,
        })),
      })),
    };
  }

  // ─────────────────────── 6. Tax charged, reversed and net ───────────────────────

  /**
   * Tax in the period, read from the issued DOCUMENTS: what the sale documents charged, minus
   * what the credit notes gave back.
   *
   * ── WHY IT READS THE DOCUMENTS ─────────────────────────────────────────────────────
   * This report summed `BookingTaxLine` by the booking's confirmation date. That is the tax on
   * every sale confirmed in the range and nothing else: a refund gives part of it back on a
   * credit note, a counter cash sale whose show was cancelled gives all of it back on one
   * (#415), and the report saw neither. It overstated tax by every reversal, and a refund in a
   * later month never reached that month at all.
   *
   * The sale documents and credit notes are what the organizer's receipts list, the GST lines
   * on each invoice and the cash-cancellation reversal all read. Each one froze its tax lines
   * (label, rate, base, amount) when it was issued, so this still never restates history at
   * today's rates. Credit notes store their tax negative, so the period's net is the plain
   * sum, and the report reconciles to the documents to the paisa by construction.
   *
   * ── WHICH PERIOD ───────────────────────────────────────────────────────────────────
   * A document's period is its issue date: a sale in March refunded in April is charged in
   * March and reversed in April, as a credit note is filed. Months are UTC, like every other
   * date on this page.
   *
   * ── WHAT IT STILL IS NOT ───────────────────────────────────────────────────────────
   * Not a return, not GSTR-anything, not an e-invoice. `taxModelled` says whether any tax was
   * configured at all, so a zero here is distinguishable from a platform that never asked.
   * The state is the venue's (the place of supply for admission), read from the venue as it
   * is now; the GST component and rate come from the document itself.
   */
  async tax(from: Date, to: Date): Promise<TaxReport> {
    /*
      The range sits in an AND clause so it co-exists with the helper's forced
      `confirmedAt: { not: null }`.

      The sales context beside the tax: bookings confirmed in the range, online AND cash - a cash
      sale carries tax too - but not a cash booking cancelled with the cash handed back, which
      is no longer a sale (its receipt is reversed on a credit note). Cash is also reported on its
      own so the page can say how much of the figure was taken at the venue.
    */
    const kept: Prisma.BookingWhereInput[] = [
      { confirmedAt: { gte: from, lte: to } },
      { NOT: { paymentMethod: 'CASH', status: 'CANCELLED', cashReturnedAt: { not: null } } },
    ];
    const [revenue, cashRevenue, lineRows, documentRows, activeRules] = await Promise.all([
      this.analytics.revenueByCurrency({ AND: kept }),
      this.analytics.revenueByCurrency({ AND: [...kept, { paymentMethod: 'CASH' }] }),
      this.prisma.$queryRaw<
        {
          currency: string;
          credit: boolean;
          month: Date;
          country: string | null;
          region: string | null;
          label: string;
          rate: number;
          base: bigint | null;
          amount: bigint | null;
        }[]
      >`
        SELECT r."currency" AS currency,
               (r."kind" = 'CREDIT_NOTE') AS credit,
               date_trunc('month', r."issuedAt") AS month,
               v."country" AS country,
               v."region" AS region,
               line->>'label' AS label,
               (line->>'rateBasisPoints')::int AS rate,
               SUM((line->>'baseMinor')::bigint)::bigint AS base,
               SUM((line->>'amountMinor')::bigint)::bigint AS amount
        FROM "Receipt" r
        JOIN "Booking" b ON b."id" = r."bookingId"
        JOIN "Event" e ON e."id" = b."eventId"
        JOIN "Venue" v ON v."id" = e."venueId"
        CROSS JOIN LATERAL jsonb_array_elements(
          COALESCE(r."documentJson"->'taxLines', '[]'::jsonb)
        ) AS line
        WHERE r."issuedAt" >= ${from} AND r."issuedAt" <= ${to}
        GROUP BY 1, 2, 3, 4, 5, 6, 7
      `,
      this.prisma.$queryRaw<{ currency: string; credit: boolean; documents: bigint }[]>`
        SELECT r."currency" AS currency,
               (r."kind" = 'CREDIT_NOTE') AS credit,
               COUNT(*)::bigint AS documents
        FROM "Receipt" r
        WHERE r."issuedAt" >= ${from} AND r."issuedAt" <= ${to}
        GROUP BY 1, 2
      `,
      this.prisma.taxRule.count({ where: { active: true } }),
    ]);

    type Block = {
      totals: TaxAmounts;
      invoices: number;
      creditNotes: number;
      byRate: Map<string, TaxBreakdownRow>;
      byPlace: Map<string, TaxPlaceRow>;
      byMonth: Map<string, TaxMonthRow>;
      grossMinor: number;
      bookingFeesMinor: number;
      paymentFeesMinor: number;
      cashSalesMinor: number;
    };
    const blocks = new Map<string, Block>();
    const block = (currency: string) =>
      blockFor<Block>(blocks, currency, () => ({
        totals: emptyAmounts(),
        invoices: 0,
        creditNotes: 0,
        byRate: new Map(),
        byPlace: new Map(),
        byMonth: new Map(),
        grossMinor: 0,
        bookingFeesMinor: 0,
        paymentFeesMinor: 0,
        cashSalesMinor: 0,
      }));
    for (const rev of revenue) {
      const b = block(rev.currency);
      b.grossMinor = rev.grossMinor;
      b.bookingFeesMinor = rev.bookingFeesMinor;
      b.paymentFeesMinor = rev.paymentFeesMinor;
    }
    for (const rev of cashRevenue) block(rev.currency).cashSalesMinor = rev.grossMinor;
    for (const row of documentRows) {
      const b = block(row.currency);
      if (row.credit) b.creditNotes += Number(row.documents);
      else b.invoices += Number(row.documents);
    }

    /*
      Grouped by label AND rate, because those are different taxes even under one name.
      Cinema at 5% and a concert at 18% are both "CGST"; summing them into one line would
      hide the split a filing has to state.
    */
    for (const row of lineRows) {
      const b = block(row.currency);
      const amount = Number(row.amount ?? 0);
      const base = Number(row.base ?? 0);
      addTax(b.totals, row.credit, amount);

      const rate = blockFor<TaxBreakdownRow>(b.byRate, `${row.label}|${row.rate}`, () => ({
        label: row.label,
        rateBasisPoints: row.rate,
        component: gstComponent(row.label),
        ...emptyAmounts(),
        netBaseMinor: 0,
      }));
      addTax(rate, row.credit, amount);
      rate.netBaseMinor += base;

      const place = blockFor<TaxPlaceRow>(
        b.byPlace,
        `${row.country ?? ''}|${row.region ?? ''}`,
        () => ({ country: row.country, region: row.region, ...emptyAmounts() }),
      );
      addTax(place, row.credit, amount);

      const monthKey = new Date(row.month).toISOString().slice(0, 7);
      const month = blockFor<TaxMonthRow>(b.byMonth, monthKey, () => ({
        month: monthKey,
        ...emptyAmounts(),
      }));
      addTax(month, row.credit, amount);
    }

    const byCurrency: CurrencyTaxReport[] = [...blocks.entries()]
      .map(([currency, b]) => ({
        currency,
        taxChargedMinor: b.totals.chargedMinor,
        taxReversedMinor: b.totals.reversedMinor,
        netTaxMinor: b.totals.netMinor,
        invoices: b.invoices,
        creditNotes: b.creditNotes,
        breakdown: [...b.byRate.values()].sort(
          (x, y) => x.label.localeCompare(y.label) || x.rateBasisPoints - y.rateBasisPoints,
        ),
        byPlace: [...b.byPlace.values()].sort(
          (x, y) =>
            (x.country ?? '').localeCompare(y.country ?? '') ||
            (x.region ?? '').localeCompare(y.region ?? ''),
        ),
        byMonth: [...b.byMonth.values()].sort((x, y) => x.month.localeCompare(y.month)),
        taxableBaseMinor: b.grossMinor + b.bookingFeesMinor + b.paymentFeesMinor,
        grossMinor: b.grossMinor,
        bookingFeesMinor: b.bookingFeesMinor,
        paymentFeesMinor: b.paymentFeesMinor,
        cashSalesMinor: b.cashSalesMinor,
      }))
      .sort((x, y) => y.grossMinor - x.grossMinor || x.currency.localeCompare(y.currency));

    return {
      from,
      to,
      taxModelled: activeRules > 0,
      byCurrency,
      note:
        activeRules > 0
          ? 'Tax charged on the invoices and receipts issued in this range, minus the tax ' +
            'given back on the credit notes issued in this range (refunds and cancelled cash ' +
            'sales). Read from each document as it was issued. This is not a tax return or a ' +
            'GSTR filing.'
          : 'No tax rule is active, so no tax is being charged now. Any tax below is from ' +
            'documents issued while a rule was active, and the credit notes that reverse them.',
    };
  }

  // ─────────────────────── 7. Top experiences ───────────────────────

  /**
   * What sold most: a popularity ranking, not a money report.
   *
   * Ranked by every booking confirmed in the range (online, at the counter and pay-at-the-venue),
   * before refunds - demand is demand however it was paid. The amount is split by how it was
   * paid, because the two are different money: online sales go through the provider and are
   * settled in payouts; cash collected at the venue stays with the organizer and is never paid
   * out. Summing them into one "gross" read as payout money it was not.
   */
  async topExperiences(from: Date, to: Date, limit = 10, opts: PerformanceReportOptions = {}) {
    // Ranked in SQL (group + order + take), then one title lookup and one split by payment
    // method for just those events. Grouped by currency too, so an amount is one currency and
    // says which. The ranking is by booking count, which has no unit.
    // A cash booking cancelled with its cash handed back is no longer a sale: left out, as on
    // By market.
    const where: Prisma.BookingWhereInput = {
      confirmedAt: { gte: from, lte: to },
      NOT: { paymentMethod: 'CASH', status: 'CANCELLED', cashReturnedAt: { not: null } },
      ...testEventWhere(opts),
    };
    const grouped = await this.prisma.booking.groupBy({
      by: ['eventId', 'currency'],
      where,
      _sum: { subtotalMinor: true },
      _count: { _all: true },
      orderBy: { _count: { eventId: 'desc' } },
      take: limit,
    });
    const eventIds = grouped.map((g) => g.eventId);
    const [events, byMethod] = await Promise.all([
      this.prisma.event.findMany({
        where: { id: { in: eventIds } },
        select: { id: true, title: true, experienceType: true, movie: { select: { title: true } } },
      }),
      this.prisma.booking.groupBy({
        by: ['eventId', 'currency', 'paymentMethod'],
        where: { ...where, eventId: { in: eventIds } },
        _sum: { subtotalMinor: true },
        _count: { _all: true },
      }),
    ]);
    const eventById = new Map(events.map((e) => [e.id, e]));
    const split = (eventId: string, currency: string, method: 'ONLINE' | 'CASH') =>
      byMethod.find(
        (m) => m.eventId === eventId && m.currency === currency && m.paymentMethod === method,
      );
    return {
      from,
      to,
      note:
        'Ranked by bookings confirmed in this range, before refunds, however they were paid. ' +
        'Both amounts are ticket value before coupons. Online sales are settled in payouts; ' +
        'sales paid at the venue stay with the organizer and are not paid out. For money ' +
        'figures use By market or By organizer.',
      testEventsLeftOut: Boolean(opts.excludeTestEvents),
      experiences: grouped.map((g) => {
        const e = eventById.get(g.eventId);
        const online = split(g.eventId, g.currency, 'ONLINE');
        const cash = split(g.eventId, g.currency, 'CASH');
        return {
          eventId: g.eventId,
          currency: g.currency,
          title: e?.title ?? g.eventId,
          experienceType: e?.experienceType ?? ExperienceType.EVENT,
          movieTitle: e?.movie?.title ?? null,
          bookings: g._count._all,
          onlineBookings: online?._count._all ?? 0,
          venueBookings: cash?._count._all ?? 0,
          onlineSalesMinor: online?._sum.subtotalMinor ?? 0,
          venueSalesMinor: cash?._sum.subtotalMinor ?? 0,
        };
      }),
    };
  }

  // ─────────────────────── 8. Growth & retention ───────────────────────

  async growth(from: Date, to: Date, opts: PerformanceReportOptions = {}) {
    const [retention, newUsersRaw, newBookingsRaw, newOrganizersRaw] = await Promise.all([
      // Reuse: platform retention / repeat-customer block (all-time).
      this.analytics.repeatCustomers({}),
      this.prisma.$queryRaw<{ day: Date; count: bigint }[]>`
        SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::bigint AS count
        FROM "User"
        WHERE "createdAt" >= ${from} AND "createdAt" <= ${to}
        GROUP BY 1 ORDER BY 1 ASC
      `,
      this.prisma.$queryRaw<{ day: Date; count: bigint }[]>`
        SELECT date_trunc('day', b."createdAt") AS day, COUNT(*)::bigint AS count
        FROM "Booking" b
        WHERE b."createdAt" >= ${from} AND b."createdAt" <= ${to} ${testEventCondition(opts)}
        GROUP BY 1 ORDER BY 1 ASC
      `,
      this.prisma.$queryRaw<{ day: Date; count: bigint }[]>`
        SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::bigint AS count
        FROM "Organization"
        WHERE "createdAt" >= ${from} AND "createdAt" <= ${to}
        GROUP BY 1 ORDER BY 1 ASC
      `,
    ]);
    return {
      from,
      to,
      retention,
      newUsers: newUsersRaw.map((r) => ({ day: dayKey(r.day), count: Number(r.count) })),
      newBookings: newBookingsRaw.map((r) => ({ day: dayKey(r.day), count: Number(r.count) })),
      newOrganizers: newOrganizersRaw.map((r) => ({ day: dayKey(r.day), count: Number(r.count) })),
      // Only new bookings are narrowed: users, organizers and retention belong to no event.
      testEventsLeftOut: Boolean(opts.excludeTestEvents),
    };
  }

  /**
   * Payment success rate per provider - the key health metric for a multi-provider platform.
   *
   * ── WHAT COUNTS AS A FAILURE ───────────────────────────────────────────────────────
   * Only a payment the provider failed (`PAYMENT_FAILED` in the shared outcome rules). An
   * abandoned or cancelled checkout is FAILED in the database (ADR-055) but the provider did
   * nothing wrong, so it is reported beside the rate and never inside it. A late capture that was
   * refunded is not a failure either. Paid means captured, refunded later or not: a refund does
   * not unmake a successful payment.
   *
   * Grouped by provider and by the facts the rules read, then classified in memory.
   */
  async paymentHealth(from: Date, to: Date, opts: PerformanceReportOptions = {}) {
    const rows = await this.prisma.$queryRaw<(PaymentOutcomeFactRow & { provider: string })[]>`
      SELECT p.provider AS provider, ${PAYMENT_OUTCOME_FACTS}, COUNT(*) AS count
      FROM "Payment" p
      JOIN "Booking" b ON b."id" = p."bookingId"
      WHERE p."createdAt" >= ${from} AND p."createdAt" <= ${to} ${testEventCondition(opts)}
      GROUP BY p.provider, ${PAYMENT_OUTCOME_FACTS_GROUP}`;
    const byProvider = tallyPaymentOutcomes(rows, (r) => r.provider);
    const providers = [...byProvider.entries()].map(([provider, o]) => {
      const settled = o.PAID + o.PAYMENT_FAILED;
      return {
        provider,
        succeeded: o.PAID,
        // Provider failures only.
        failed: o.PAYMENT_FAILED,
        pending: o.IN_PROGRESS,
        abandoned: o.CHECKOUT_ABANDONED,
        cancelled: o.CHECKOUT_CANCELLED,
        lateRefunded: o.LATE_CAPTURE_REFUNDED,
        awaitingReconciliation: o.AWAITING_RECONCILIATION,
        outcomes: o,
        // Success rate over settled (paid + provider-failed) payments; null when none settled.
        successRate: settled === 0 ? null : Math.round((o.PAID / settled) * 1000) / 10,
      };
    });
    const totals: Record<PaymentOutcome, number> = emptyOutcomeCounts();
    for (const p of providers) {
      for (const [k, n] of Object.entries(p.outcomes)) totals[k as PaymentOutcome] += n;
    }
    const settled = totals.PAID + totals.PAYMENT_FAILED;
    return {
      from,
      to,
      overallSuccessRate: settled === 0 ? null : Math.round((totals.PAID / settled) * 1000) / 10,
      /** Every payment in the window by what became of it, all providers. */
      outcomes: totals,
      providers: providers.sort((a, b) => b.succeeded + b.failed - (a.succeeded + a.failed)),
      testEventsLeftOut: Boolean(opts.excludeTestEvents),
    };
  }

  // ─────────────────────── CSV export builders ───────────────────────

  async dailyRevenueCsv(
    from: Date,
    to: Date,
    opts: PerformanceReportOptions = {},
  ): Promise<string> {
    const r = await this.dailyRevenue(from, to, opts);
    /*
      `currency` is the first column, not a footnote.
      
      A spreadsheet is where a mixed-currency export does the most damage: the first thing
      anyone does with a column of numbers is total it, and nothing in a CSV warns them that
      two of the rows are in a different unit.
    */
    return toCsv(
      ['currency', 'day', ...SALES_CSV_HEADERS],
      r.byCurrency.flatMap((c) => c.series.map((s) => [c.currency, s.day, ...salesCsvCells(s)])),
    );
  }

  async organizerRevenueCsv(
    from: Date,
    to: Date,
    limit?: number,
    opts: PerformanceReportOptions = {},
  ): Promise<string> {
    const r = await this.organizerRevenue(from, to, limit, opts);
    // `currency` leads, as in the daily revenue export: a column of mixed units is summed in a
    // spreadsheet the moment it is opened.
    return toCsv(
      ['currency', 'organizationId', 'organizationName', ...SALES_CSV_HEADERS],
      r.organizers.map((o) => [
        o.currency,
        o.organizationId,
        o.organizationName,
        ...salesCsvCells(o),
      ]),
    );
  }

  async refundsCsv(from: Date, to: Date): Promise<string> {
    const r = await this.refunds(from, to);
    return toCsv(
      ['currency', 'day', 'count', 'amountMinor'],
      r.byCurrency.flatMap((c) => c.byDay.map((d) => [c.currency, d.day, d.count, d.amountMinor])),
    );
  }

  async settlementCsv(): Promise<string> {
    const r = await this.settlement();
    return toCsv(
      [
        'currency',
        'organizationId',
        'organizationName',
        'outstandingMinor',
        'outstandingCount',
        'paidMinor',
        'paidCount',
      ],
      r.byCurrency.flatMap((c) =>
        c.byOrg.map((o) => [
          c.currency,
          o.organizationId,
          o.organizationName,
          o.outstandingMinor,
          o.outstandingCount,
          o.paidMinor,
          o.paidCount,
        ]),
      ),
    );
  }
}
