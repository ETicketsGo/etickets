import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Payment processing, split four ways for finance, per currency.
 *
 *   - processing fees collected: what bookings charged for processing (`Booking.paymentFeeMinor`,
 *     whoever bore it under the fee mode), on every captured online payment;
 *   - provider cost: what Razorpay / Stripe actually kept (`Payment.processingFeeMinor`, recorded
 *     after the payment from the provider's own figure). NEVER estimated here: a payment whose
 *     cost is not recorded is counted as unknown, not given a published-rate guess;
 *   - the difference, worked out ONLY over payments whose cost is known (collected on those
 *     minus their cost), so an unknown cost can never make the margin look better or worse;
 *   - how many payments are known and unknown, so a reader sees how much the difference covers.
 *
 * The booking fee is not part of this: it is reported on its own beside it.
 */
export interface ProcessingFeeSplit {
  currency: string;
  /** Captured online payments counted. */
  payments: number;
  /** Processing fees charged on those bookings (all of them). */
  processingFeesMinor: number;
  /** Payments with the provider's actual fee recorded. */
  knownCostPayments: number;
  /** Payments whose provider fee is not recorded (yet, or ever: older than the recorder). */
  unknownCostPayments: number;
  /** The provider's actual fees, on the known payments only. */
  providerCostMinor: number;
  /** Processing fees charged on the bookings of the known payments. */
  processingFeesOnKnownMinor: number;
  /** `processingFeesOnKnownMinor - providerCostMinor`: positive means processing covered the cost. */
  differenceMinor: number;
}

const CAPTURED = Prisma.sql`('SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED')`;

interface Row {
  currency: string | null;
  payments: bigint | null;
  collected: bigint | null;
  known: bigint | null;
  unknown: bigint | null;
  cost: bigint | null;
  collectedknown: bigint | null;
}

/**
 * The split for confirmed online bookings with a captured payment, optionally only those
 * confirmed in [from, to] and only these organizations'. Currencies are never combined.
 */
export async function processingFeeSplit(
  prisma: Pick<PrismaService, '$queryRaw'>,
  opts: { from?: Date; to?: Date; organizationIds?: string[] } = {},
): Promise<ProcessingFeeSplit[]> {
  const range =
    opts.from && opts.to
      ? Prisma.sql`AND b."confirmedAt" >= ${opts.from} AND b."confirmedAt" <= ${opts.to}`
      : Prisma.empty;
  const orgs =
    opts.organizationIds !== undefined
      ? opts.organizationIds.length
        ? Prisma.sql`AND b."organizationId" IN (${Prisma.join(opts.organizationIds)})`
        : Prisma.sql`AND FALSE`
      : Prisma.empty;
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT UPPER(COALESCE(b."currency", 'INR')) AS currency,
      COUNT(*)::bigint AS payments,
      COALESCE(SUM(b."paymentFeeMinor"), 0)::bigint AS collected,
      COUNT(*) FILTER (WHERE p."processingFeeMinor" IS NOT NULL)::bigint AS known,
      COUNT(*) FILTER (WHERE p."processingFeeMinor" IS NULL)::bigint AS unknown,
      COALESCE(SUM(p."processingFeeMinor"), 0)::bigint AS cost,
      COALESCE(SUM(b."paymentFeeMinor") FILTER (WHERE p."processingFeeMinor" IS NOT NULL), 0)::bigint AS collectedknown
    FROM "Booking" b
    JOIN "Payment" p ON p."bookingId" = b."id"
    WHERE b."paymentMethod" = 'ONLINE' AND b."confirmedAt" IS NOT NULL
      AND p."status"::text IN ${CAPTURED}
      ${range} ${orgs}
    GROUP BY 1
    ORDER BY 1`;
  return rows.map((r) => {
    const providerCostMinor = Number(r.cost ?? 0);
    const processingFeesOnKnownMinor = Number(r.collectedknown ?? 0);
    return {
      currency: r.currency ?? 'INR',
      payments: Number(r.payments ?? 0),
      processingFeesMinor: Number(r.collected ?? 0),
      knownCostPayments: Number(r.known ?? 0),
      unknownCostPayments: Number(r.unknown ?? 0),
      providerCostMinor,
      processingFeesOnKnownMinor,
      differenceMinor: processingFeesOnKnownMinor - providerCostMinor,
    };
  });
}
