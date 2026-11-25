import type { LatePaymentView } from '@eticketsgo/shared-types';
import type { PrismaService } from '../../prisma/prisma.service';

export interface LateCaptureInput {
  env: string;
  kind: 'UNPAYABLE_BOOKING' | 'DUPLICATE_CAPTURE';
  provider: string;
  providerPaymentId: string;
  providerOrderId: string | null;
  bookingId: string;
  organizationId: string;
  amountMinor: number;
  currency: string;
  discrepancyId: string | null;
  /** Who decides: omitted for the automatic path; MANUAL_START for a person-started recovery. */
  decidedBy?: string;
}

/**
 * Record a capture no booking applied, so the worker puts it right (`LateCaptureService`).
 *
 * Idempotent on (provider, provider payment id): a redelivered webhook, the expiry guard and
 * an admin starting it by hand all land on the same row, and a row already being worked on is
 * never reset. A plain function rather than a service method so `PaymentsService` can call it
 * without a dependency cycle (the service it feeds depends on `PaymentsService`).
 */
export async function recordLateCapture(
  prisma: Pick<PrismaService, 'lateCapture'>,
  input: LateCaptureInput,
): Promise<{ id: string; created: boolean }> {
  const existing = await prisma.lateCapture.findUnique({
    where: {
      provider_providerPaymentId: {
        provider: input.provider,
        providerPaymentId: input.providerPaymentId,
      },
    },
    select: { id: true, discrepancyId: true },
  });
  if (existing) {
    if (!existing.discrepancyId && input.discrepancyId) {
      await prisma.lateCapture.update({
        where: { id: existing.id },
        data: { discrepancyId: input.discrepancyId },
      });
    }
    return { id: existing.id, created: false };
  }
  try {
    const row = await prisma.lateCapture.create({
      data: {
        env: input.env as never,
        kind: input.kind,
        provider: input.provider,
        providerPaymentId: input.providerPaymentId,
        providerOrderId: input.providerOrderId,
        bookingId: input.bookingId,
        organizationId: input.organizationId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        discrepancyId: input.discrepancyId,
        ...(input.decidedBy ? { decidedBy: input.decidedBy } : {}),
        stateReason: 'Recorded. Waiting to be checked with the payment provider.',
      },
      select: { id: true },
    });
    return { id: row.id, created: true };
  } catch (err) {
    // Two deliveries racing: the unique key let one in. The other reads what it wrote.
    if ((err as { code?: string })?.code === 'P2002') {
      const row = await prisma.lateCapture.findUnique({
        where: {
          provider_providerPaymentId: {
            provider: input.provider,
            providerPaymentId: input.providerPaymentId,
          },
        },
        select: { id: true },
      });
      if (row) return { id: row.id, created: false };
    }
    throw err;
  }
}

/**
 * The buyer-facing status of a payment that reached us after their booking ended, or null.
 * Read by both booking views (account holder and guest), so the two cannot disagree.
 * Only UNPAYABLE_BOOKING: a second charge on a paid booking is not this booking's story.
 */
export async function latePaymentForBooking(
  prisma: Pick<PrismaService, 'lateCapture'>,
  bookingId: string,
): Promise<LatePaymentView | null> {
  /*
    Never allowed to fail the booking view it decorates: a buyer must always be able to see
    their booking, and this is an addition to it. A failed read answers "none".
  */
  const row = await prisma.lateCapture
    ?.findFirst({
      where: { bookingId, kind: 'UNPAYABLE_BOOKING' },
      orderBy: { createdAt: 'desc' },
      select: {
        state: true,
        amountMinor: true,
        currency: true,
        providerRefundId: true,
        refundInitiatedAt: true,
        refundProcessedAt: true,
      },
    })
    .catch(() => null);
  if (!row) return null;
  const stage: LatePaymentView['stage'] =
    row.state === 'RESTORED'
      ? 'CONFIRMED'
      : row.state === 'REFUND_PROCESSED'
        ? 'REFUND_COMPLETED'
        : row.state === 'REFUND_PENDING'
          ? 'REFUND_INITIATED'
          : row.state === 'REFUND_FAILED'
            ? 'REFUND_DELAYED'
            : 'RECEIVED';
  return {
    stage,
    amountMinor: row.amountMinor,
    currency: row.currency,
    refundId: row.providerRefundId,
    refundInitiatedAt: row.refundInitiatedAt?.toISOString() ?? null,
    refundProcessedAt: row.refundProcessedAt?.toISOString() ?? null,
  };
}
