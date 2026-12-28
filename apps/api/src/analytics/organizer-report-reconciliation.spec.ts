import 'reflect-metadata';
import { BusinessReportsService } from './business-reports.service';
import {
  calculateCurrencySettlement,
  type SettlementRefundRow,
  type SettlementRevenueRow,
} from '../payouts/currency-settlement.calculator';

/**
 * The By organizer report's net is what a payout over the same bookings and refunds would settle.
 *
 * ── THE DEFECT ─────────────────────────────────────────────────────────────────────
 * PROD, The Chaos Club (INR): gross Rs 99, fees Rs 1.98, refunds Rs 100.98, net -Rs 1.98. The
 * report took every completed refund off ticket face value, and a cancellation refund also gives
 * the buyer the fees back - fees that were never in gross. The payout ledger charges the organizer
 * only `organizerShareOfRefund`, so the report and a payout disagreed by exactly the fees.
 *
 * Each case below feeds the report the rows the database would return (refunds grouped on their
 * three amounts) and checks its net against `calculateCurrencySettlement` run on the same
 * bookings and refunds ONE ROW EACH - the payout ledger's own arithmetic, ungrouped. Expected
 * figures are also written out by hand so a wrong rule cannot hide behind a matching wrong total.
 */

const FROM = new Date('2026-12-01T00:00:00.000Z');
const TO = new Date('2026-12-31T23:59:59.999Z');

interface Booking {
  subtotalMinor: number;
  discountMinor?: number;
  bookingFeeMinor?: number;
  paymentFeeMinor?: number;
  organizerFeeMinor?: number;
}
interface Refund {
  amountMinor: number;
  taxAddedMinor?: number;
  platformFeeRefundedMinor?: number;
}

/** Group refunds on their three amounts with a count, as the report's SQL does. */
function groupedRefundRows(orgId: string, currency: string, refunds: Refund[]) {
  const groups = new Map<
    string,
    { amount: bigint; taxadded: bigint; feesreturned: bigint; refunds: bigint }
  >();
  for (const r of refunds) {
    const k = `${r.amountMinor}|${r.taxAddedMinor ?? 0}|${r.platformFeeRefundedMinor ?? 0}`;
    const g = groups.get(k) ?? {
      amount: BigInt(r.amountMinor),
      taxadded: BigInt(r.taxAddedMinor ?? 0),
      feesreturned: BigInt(r.platformFeeRefundedMinor ?? 0),
      refunds: 0n,
    };
    g.refunds += 1n;
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => ({ organizationid: orgId, currency, ...g }));
}

async function reportRow(bookings: Booking[], refunds: Refund[], currency = 'INR') {
  const sum = (k: keyof Booking) => BigInt(bookings.reduce((t, b) => t + (b[k] ?? 0), 0));
  const sales =
    bookings.length === 0
      ? []
      : [
          {
            organizationid: 'org-1',
            currency,
            gross: sum('subtotalMinor'),
            discount: sum('discountMinor'),
            bookingfee: sum('bookingFeeMinor'),
            paymentfee: sum('paymentFeeMinor'),
            organizerfee: sum('organizerFeeMinor'),
            bookings: BigInt(bookings.length),
            cash: 0n,
            cashbookings: 0n,
          },
        ];
  const refundRows = groupedRefundRows('org-1', currency, refunds);
  const prisma = {
    // Answered by what each query reads: the two run in parallel.
    $queryRaw: jest.fn((strings: TemplateStringsArray) =>
      Promise.resolve(strings.join('?').includes('FROM "Refund"') ? refundRows : sales),
    ),
    dispute: { findMany: jest.fn().mockResolvedValue([]) },
    booking: { findMany: jest.fn().mockResolvedValue([]) },
    organization: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'org-1', name: 'The Chaos Club', contactEmail: null }]),
    },
  };
  const service = new BusinessReportsService(prisma as never, {} as never, {} as never);
  const { organizers } = await service.organizerRevenue(FROM, TO);
  expect(organizers).toHaveLength(1);
  return organizers[0];
}

/** The payout ledger's arithmetic over the same rows, one row per booking and per refund. */
function settle(bookings: Booking[], refunds: Refund[], currency = 'INR') {
  const revenue: SettlementRevenueRow[] = bookings.map((b) => ({
    currency,
    subtotalMinor: b.subtotalMinor,
    discountMinor: b.discountMinor ?? 0,
    bookingFeeMinor: b.bookingFeeMinor ?? 0,
    paymentFeeMinor: b.paymentFeeMinor ?? 0,
    organizerFeeMinor: b.organizerFeeMinor ?? 0,
  }));
  const refundRows: SettlementRefundRow[] = refunds.map((r) => ({
    currency,
    amountMinor: r.amountMinor,
    taxAddedMinor: r.taxAddedMinor ?? 0,
    platformFeeRefundedMinor: r.platformFeeRefundedMinor ?? 0,
  }));
  const [settled] = calculateCurrencySettlement({ revenue, refunds: refundRows });
  return settled;
}

async function expectReconciles(
  bookings: Booking[],
  refunds: Refund[],
  expected: { net: number; ticketRefunds: number; refundedToBuyers: number },
  currency = 'INR',
) {
  const row = await reportRow(bookings, refunds, currency);
  const settled = settle(bookings, refunds, currency);
  expect(row.netMinor).toBe(settled.net);
  expect(row.ticketRefundsMinor).toBe(settled.refund);
  expect(row.grossMinor).toBe(settled.gross);
  expect(row.netMinor).toBe(expected.net);
  expect(row.ticketRefundsMinor).toBe(expected.ticketRefunds);
  expect(row.refundedToBuyersMinor).toBe(expected.refundedToBuyers);
  expect(row.ticketRefundsMinor + row.feesGivenBackMinor + row.taxGivenBackMinor).toBe(
    row.refundedToBuyersMinor,
  );
  return row;
}

describe('By organizer report reconciles with the payout settlement', () => {
  it('The Chaos Club: Rs 99 sold, cancelled, Rs 100.98 refunded -> refunds Rs 99, net 0', async () => {
    const row = await expectReconciles(
      [{ subtotalMinor: 9_900, bookingFeeMinor: 198 }],
      [{ amountMinor: 10_098, platformFeeRefundedMinor: 198 }],
      { net: 0, ticketRefunds: 9_900, refundedToBuyers: 10_098 },
    );
    expect(row).toMatchObject({
      grossMinor: 9_900,
      bookingFeesMinor: 198,
      feesGivenBackMinor: 198,
      taxGivenBackMinor: 0,
    });
  });

  it('a buyer-requested refund comes off in full', async () => {
    await expectReconciles(
      [{ subtotalMinor: 50_000, bookingFeeMinor: 1_000, paymentFeeMinor: 1_180 }],
      [{ amountMinor: 20_000 }],
      { net: 30_000, ticketRefunds: 20_000, refundedToBuyers: 20_000 },
    );
  });

  it('partial refunds, with and without fees returned', async () => {
    await expectReconciles(
      [{ subtotalMinor: 30_000, bookingFeeMinor: 900 }],
      [{ amountMinor: 10_000 }, { amountMinor: 10_300, platformFeeRefundedMinor: 300 }],
      { net: 10_000, ticketRefunds: 20_000, refundedToBuyers: 20_300 },
    );
  });

  it('several bookings, identical cancellation refunds grouped into one row', async () => {
    const sale = { subtotalMinor: 12_000, bookingFeeMinor: 240, paymentFeeMinor: 290 };
    await expectReconciles(
      [sale, sale, sale, { subtotalMinor: 8_000 }],
      [
        { amountMinor: 12_530, platformFeeRefundedMinor: 530 },
        { amountMinor: 12_530, platformFeeRefundedMinor: 530 },
      ],
      { net: 20_000, ticketRefunds: 24_000, refundedToBuyers: 25_060 },
    );
  });

  it('takes off the organizer fee and coupon discounts, as a payout does', async () => {
    await expectReconciles(
      [
        { subtotalMinor: 20_000, organizerFeeMinor: 600 },
        { subtotalMinor: 15_000, discountMinor: 1_500 },
      ],
      [{ amountMinor: 5_000 }],
      { net: 27_900, ticketRefunds: 5_000, refundedToBuyers: 5_000 },
    );
  });

  it('tax added on top is returned to the buyer, not charged to the organizer (US)', async () => {
    const row = await expectReconciles(
      [{ subtotalMinor: 10_000, bookingFeeMinor: 300 }],
      [{ amountMinor: 11_125, taxAddedMinor: 825, platformFeeRefundedMinor: 300 }],
      { net: 0, ticketRefunds: 10_000, refundedToBuyers: 11_125 },
      'USD',
    );
    expect(row).toMatchObject({ feesGivenBackMinor: 300, taxGivenBackMinor: 825 });
  });

  it('a fully refunded coupon sale nets to zero', async () => {
    await expectReconciles(
      [{ subtotalMinor: 100_000, discountMinor: 10_000 }],
      [{ amountMinor: 90_000 }],
      { net: 0, ticketRefunds: 90_000, refundedToBuyers: 90_000 },
    );
  });

  it('an organizer whose only activity in the range is a refund still gets a row (clawback)', async () => {
    await expectReconciles([], [{ amountMinor: 10_098, platformFeeRefundedMinor: 198 }], {
      net: -9_900,
      ticketRefunds: 9_900,
      refundedToBuyers: 10_098,
    });
  });
});
