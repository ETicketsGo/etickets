import { PrismaClient, Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import {
  ALL_PAYMENT_STATUSES,
  PAYMENT_OUTCOMES,
  PaymentFailureCode,
  emptyOutcomeCounts,
  paymentOutcome,
  reachedGatewayOf,
  type PaymentOutcome,
} from '@eticketsgo/shared-types';
import { AdminGroupingService } from '../../admin/admin-grouping.service';
import {
  PAYMENT_OUTCOME_FACTS,
  PAYMENT_OUTCOME_FACTS_GROUP,
  paymentOutcomeSql,
  paymentOutcomeWhere,
  tallyPaymentOutcomes,
  type PaymentOutcomeFactRow,
} from './payment-outcome.query';

/**
 * The payment-outcome rules, run by Postgres.
 *
 * The rules are rendered three ways - a Prisma `where` (the payment list), a SQL condition (the
 * grouped summary above it) and a fact grouping classified in memory (every dashboard count).
 * Only a real database can say the SQL means what the classifier means, NULLs included. So one
 * payment of every kind is written, scoped to an organization of this file's own, and each
 * rendering must put exactly the rows in each outcome that `paymentOutcome()` does.
 */
const prisma = new PrismaClient();
const grouping = new AdminGroupingService(prisma as never);
const suffix = randomBytes(4).toString('hex');
let organizationId = '';
const expected: Record<PaymentOutcome, number> = emptyOutcomeCounts();

const CODES: (string | null)[] = [null, ...Object.values(PaymentFailureCode), 'BAD_REQUEST_ERROR'];
const BOOKINGS = ['PENDING_PAYMENT', 'CONFIRMED', 'CANCELLED', 'EXPIRED'] as const;
const GATEWAY: { providerRef: string | null; providerOrderId: string | null }[] = [
  { providerRef: null, providerOrderId: null },
  { providerRef: 'pay_x', providerOrderId: null },
  { providerRef: null, providerOrderId: 'order_x' },
];

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `Outcome org ${suffix}`, slug: `outcome-${suffix}` },
  });
  organizationId = org.id;
  const venue = await prisma.venue.create({
    data: { organizationId, name: `Outcome hall ${suffix}`, city: 'Hyderabad' },
  });
  const event = await prisma.event.create({
    data: {
      organizationId,
      venueId: venue.id,
      title: `Outcome event ${suffix}`,
      slug: `outcome-ev-${suffix}`,
      category: 'Music',
    },
  });
  const session = await prisma.eventSession.create({
    data: {
      eventId: event.id,
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 7 * 86_400_000 + 3_600_000),
    },
  });

  const cases: {
    email: string;
    bookingStatus: (typeof BOOKINGS)[number];
    payment: Omit<Prisma.PaymentCreateManyInput, 'bookingId'>;
  }[] = [];
  let n = 0;
  for (const status of ALL_PAYMENT_STATUSES)
    for (const failureCode of CODES)
      for (const bookingStatus of BOOKINGS)
        for (const ids of GATEWAY) {
          n += 1;
          cases.push({
            email: `outcome-${n}-${suffix}@po.test`,
            bookingStatus,
            payment: {
              status: status as never,
              failureCode,
              ...ids,
              provider: 'razorpay',
              amountMinor: 1_000,
              currency: 'INR',
            },
          });
          expected[
            paymentOutcome({
              status,
              failureCode,
              bookingStatus,
              reachedGateway: reachedGatewayOf(ids),
            })
          ] += 1;
        }

  await prisma.booking.createMany({
    data: cases.map((c) => ({
      organizationId,
      eventId: event.id,
      eventSessionId: session.id,
      buyerName: 'Outcome buyer',
      buyerEmail: c.email,
      status: c.bookingStatus,
      subtotalMinor: 1_000,
      totalMinor: 1_000,
      currency: 'INR',
      holdExpiresAt: new Date(Date.now() + 3_600_000),
    })),
  });
  const bookings = await prisma.booking.findMany({
    where: { organizationId },
    select: { id: true, buyerEmail: true },
  });
  const idOf = new Map(bookings.map((b) => [b.buyerEmail, b.id]));
  await prisma.payment.createMany({
    data: cases.map((c) => ({ ...c.payment, bookingId: idOf.get(c.email)! })),
  });
}, 120_000);

afterAll(async () => {
  if (organizationId) {
    await prisma.booking.deleteMany({ where: { organizationId } });
    await prisma.event.deleteMany({ where: { organizationId } });
    await prisma.venue.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
  }
  await prisma.$disconnect();
}, 60_000);

describe('payment outcomes in Postgres', () => {
  it('wrote rows for every outcome that can occur', () => {
    for (const o of PAYMENT_OUTCOMES) expect({ o, n: expected[o] > 0 }).toEqual({ o, n: true });
  });

  it('the Prisma filter selects exactly the classifier rows', async () => {
    for (const outcome of PAYMENT_OUTCOMES) {
      const listed = await prisma.payment.count({
        where: { AND: [paymentOutcomeWhere(outcome), { booking: { organizationId } }] },
      });
      expect({ outcome, listed }).toEqual({ outcome, listed: expected[outcome] });
    }
  });

  it('the SQL filter selects exactly the classifier rows', async () => {
    for (const outcome of PAYMENT_OUTCOMES) {
      const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n
        FROM "Payment" p JOIN "Booking" b ON b.id = p."bookingId"
        WHERE b."organizationId" = ${organizationId}
          AND ${Prisma.raw(paymentOutcomeSql(outcome))}`;
      expect({ outcome, n: Number(row.n) }).toEqual({ outcome, n: expected[outcome] });
    }
  });

  it('the dashboards count every outcome the classifier does', async () => {
    const rows = await prisma.$queryRaw<PaymentOutcomeFactRow[]>`
      SELECT ${PAYMENT_OUTCOME_FACTS}, COUNT(*) AS count
      FROM "Payment" p JOIN "Booking" b ON b.id = p."bookingId"
      WHERE b."organizationId" = ${organizationId}
      GROUP BY ${PAYMENT_OUTCOME_FACTS_GROUP}`;
    expect(tallyPaymentOutcomes(rows, () => 'all').get('all')).toEqual(expected);
  });

  it('the admin grouped summary agrees with the list under each outcome filter', async () => {
    for (const outcome of PAYMENT_OUTCOMES) {
      const summary = await grouping.grouped('payments', 'organizer', {
        outcome,
        organizationId,
      });
      const counted = summary.groups.reduce((sum, g) => sum + g.count, 0);
      expect({ outcome, counted }).toEqual({ outcome, counted: expected[outcome] });
    }
  });
});
