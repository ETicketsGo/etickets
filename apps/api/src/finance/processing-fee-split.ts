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
 *   - processing fees given back: a show or event cancellation refunds the buyer everything,
 *     the processing fee included, while the provider keeps its cost (RefundsService puts the
 *     fees in `platformFeeRefundedMinor`). A buyer's own refund keeps the fee, and so does the
 *     organizer's share of it on tickets the buyer refunded before the cancellation (see below);
 *   - the difference, worked out ONLY over payments whose cost is known (fees KEPT on those
 *     minus their cost), so an unknown cost can never make the margin look better or worse, and
 *     a refunded fee is never counted as covering a cost the provider still charged;
 *   - how many payments are known and unknown, so a reader sees how much the difference covers.
 *
 * The booking fee is not part of this: it is reported on its own beside it.
 */
export interface ProcessingFeeSplit {
  currency: string;
  /** Captured online payments counted. */
  payments: number;
  /** Processing fees charged on those bookings (all of them), before any refund. */
  processingFeesMinor: number;
  /** Of those, given back to buyers by a completed cancellation refund. */
  processingFeesReturnedMinor: number;
  /** Payments with the provider's actual fee recorded. */
  knownCostPayments: number;
  /** Payments whose provider fee is not recorded (yet, or ever: older than the recorder). */
  unknownCostPayments: number;
  /** The provider's actual fees, on the known payments only. */
  providerCostMinor: number;
  /** Processing fees KEPT (charged minus given back) on the bookings of the known payments. */
  processingFeesOnKnownMinor: number;
  /** `processingFeesOnKnownMinor - providerCostMinor`: positive means processing covered the cost. */
  differenceMinor: number;
}

const CAPTURED = Prisma.sql`('SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED')`;

interface Row {
  currency: string | null;
  payments: bigint | null;
  collected: bigint | null;
  returned: bigint | null;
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
  /*
    What a show or event cancellation gave back of each booking's processing fee, worked out
    from the refunds themselves rather than assumed:
      - the BUYER's share of the fees (`customerFeeMinor`) comes back whole, because a
        cancellation refund returns whatever is left of the booking (RefundsService: amount =
        total - earlier refunds; a buyer's own refund returns only tickets and tax);
      - the ORGANIZER's share (`organizerFeeMinor`, ORGANIZER_PAYS / SHARED) comes back only as
        far as the cancellation refunds say (`organizerFeeReturnedMinor`), which is pro-rata to
        the tickets cancelled, so tickets a buyer refunded earlier keep their part.
    The processing fee is part of both shares in the same proportion, so the share of all fees
    given back is applied to it. Only COMPLETED cancellation refunds count; in-flight ones not yet.
  */
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT UPPER(COALESCE(f."currency", 'INR')) AS currency,
      COUNT(*)::bigint AS payments,
      COALESCE(SUM(f."fee"), 0)::bigint AS collected,
      COALESCE(SUM(f."returned"), 0)::bigint AS returned,
      COUNT(*) FILTER (WHERE f."cost" IS NOT NULL)::bigint AS known,
      COUNT(*) FILTER (WHERE f."cost" IS NULL)::bigint AS unknown,
      COALESCE(SUM(f."cost"), 0)::bigint AS cost,
      COALESCE(SUM(f."fee" - f."returned") FILTER (WHERE f."cost" IS NOT NULL), 0)::bigint AS collectedknown
    FROM (
      SELECT g."currency", g."fee", g."cost",
        CASE WHEN NOT g."cancelled" OR g."fee" = 0 THEN 0
          ELSE LEAST(g."fee", COALESCE(
            ROUND(g."fee"::numeric * (g."customerFee" + g."orgReturned")
              / NULLIF(g."customerFee" + g."organizerFee", 0)),
            g."fee"))::bigint
        END AS "returned"
      FROM (
        SELECT b."currency", COALESCE(b."paymentFeeMinor", 0) AS "fee", p."processingFeeMinor" AS "cost",
          b."customerFeeMinor" AS "customerFee", b."organizerFeeMinor" AS "organizerFee",
          c."bookingId" IS NOT NULL AS "cancelled",
          COALESCE(c."orgReturned", 0) AS "orgReturned"
    FROM "Booking" b
    JOIN "Payment" p ON p."bookingId" = b."id"
    LEFT JOIN (
      SELECT r."bookingId", SUM(r."organizerFeeReturnedMinor") AS "orgReturned"
      FROM "Refund" r
      WHERE r."sessionCancelled" AND r."status"::text = 'COMPLETED'
      GROUP BY r."bookingId"
    ) c ON c."bookingId" = b."id"
    WHERE b."paymentMethod" = 'ONLINE' AND b."confirmedAt" IS NOT NULL
      AND p."status"::text IN ${CAPTURED}
      ${range} ${orgs}
      ) g
    ) f
    GROUP BY 1
    ORDER BY 1`;
  return rows.map((r) => {
    const providerCostMinor = Number(r.cost ?? 0);
    const processingFeesOnKnownMinor = Number(r.collectedknown ?? 0);
    return {
      currency: r.currency ?? 'INR',
      payments: Number(r.payments ?? 0),
      processingFeesMinor: Number(r.collected ?? 0),
      processingFeesReturnedMinor: Number(r.returned ?? 0),
      knownCostPayments: Number(r.known ?? 0),
      unknownCostPayments: Number(r.unknown ?? 0),
      providerCostMinor,
      processingFeesOnKnownMinor,
      differenceMinor: processingFeesOnKnownMinor - providerCostMinor,
    };
  });
}
