import { HttpStatus } from '@nestjs/common';
import { z } from 'zod';
import { AppException, ErrorCodes } from '../common/errors';

/**
 * Who answered for a show or event cancellation, and so who bears the payment processing fee the
 * provider keeps on its refunds.
 *
 * ── THE RULES (owner, 2026-12-13) ─────────────────────────────────────────────────
 * In EVERY show or event cancellation the buyer gets 100% back. The provider keeps its fee on the
 * refund, and somebody bears it:
 *   a) the organizer cancels                           -> the ORGANIZER;
 *   b) an admin cancels, the organizer's fault         -> the ORGANIZER;
 *   c) an admin cancels, ETicketsGo's fault            -> ETICKETSGO (the platform absorbs it);
 *   d) any other circumstance                          -> an admin chooses, with a reason.
 * A cancellation that recorded no decision (one made before this existed, or a path that records
 * none) is UNDECIDED: nothing is charged, the booking is held from payouts, and an admin decides.
 *
 * The decision is recorded ON THE CANCELLATION (`EventSession` / `Event`
 * `cancellationResponsibility` + `cancellationCostBearer`), in the same write that cancels, and
 * never changed afterwards. The cost row copies it when the refund completes.
 */
export type CancellationResponsibility =
  'ORGANIZER_CANCELLED' | 'ADMIN_ORGANIZER_FAULT' | 'ADMIN_PLATFORM_FAULT' | 'ADMIN_OTHER';

export type CancellationCostBearer = 'ORGANIZER' | 'PLATFORM';

/** What a cancellation records about itself. `null` responsibility = nobody decided. */
export interface CancellationDecision {
  responsibility: CancellationResponsibility | null;
  costBearer: CancellationCostBearer | null;
  reason: string | null;
  actorUserId: string | null;
}

/** The decision an organizer's own cancellation records. Always (a): they cannot pick another. */
export function organizerDecision(actorUserId: string, reason: string): CancellationDecision {
  return {
    responsibility: 'ORGANIZER_CANCELLED',
    costBearer: 'ORGANIZER',
    reason,
    actorUserId,
  };
}

/** No decision: a legacy or system cancellation. The cost becomes UNDECIDED. */
export const UNDECIDED_DECISION: CancellationDecision = {
  responsibility: null,
  costBearer: null,
  reason: null,
  actorUserId: null,
};

/**
 * The bearer a responsibility fixes. ADMIN_OTHER has none of its own: the admin's explicit choice
 * is required and returned. Throws on a missing or contradictory choice rather than guessing, so
 * an admin cancel can never land on a bearer nobody picked.
 */
export function costBearerFor(
  responsibility: CancellationResponsibility,
  chosen?: CancellationCostBearer | null,
): CancellationCostBearer {
  switch (responsibility) {
    case 'ORGANIZER_CANCELLED':
    case 'ADMIN_ORGANIZER_FAULT':
      if (chosen && chosen !== 'ORGANIZER') throw contradiction(responsibility);
      return 'ORGANIZER';
    case 'ADMIN_PLATFORM_FAULT':
      if (chosen && chosen !== 'PLATFORM') throw contradiction(responsibility);
      return 'PLATFORM';
    case 'ADMIN_OTHER':
      if (chosen !== 'ORGANIZER' && chosen !== 'PLATFORM') {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'Choose who bears the payment processing fee: the organizer or ETicketsGo.',
          HttpStatus.BAD_REQUEST,
        );
      }
      return chosen;
    default:
      // A missing or unknown responsibility is refused, never read as anybody's.
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Choose why the event is cancelled: the organizer, ETicketsGo, or another reason.',
        HttpStatus.BAD_REQUEST,
      );
  }
}

function contradiction(responsibility: CancellationResponsibility): AppException {
  return new AppException(
    ErrorCodes.VALIDATION_FAILED,
    `${responsibility} fixes who bears the processing fee; do not choose another.`,
    HttpStatus.BAD_REQUEST,
  );
}

/** The fields a cancellation writes on its session or event row. */
export function cancellationColumns(d: CancellationDecision, now: Date) {
  return {
    cancellationResponsibility: d.responsibility,
    cancellationCostBearer: d.costBearer,
    cancellationReason: d.reason ? d.reason.slice(0, 500) : null,
    cancelledByUserId: d.actorUserId,
    cancelledAt: now,
  };
}

/**
 * An admin cancelling an event. Organizer cancellation (a) is not offered: an admin is never the
 * organizer here. The bearer is sent only for ADMIN_OTHER; the reason is mandatory.
 */
export const adminCancelEventSchema = z
  .object({
    responsibility: z.enum(['ADMIN_ORGANIZER_FAULT', 'ADMIN_PLATFORM_FAULT', 'ADMIN_OTHER']),
    costBearer: z.enum(['ORGANIZER', 'PLATFORM']).optional(),
    reason: z.string().trim().min(10, 'Say why, in at least 10 characters.').max(500),
  })
  .strict()
  .refine((v) => v.responsibility !== 'ADMIN_OTHER' || Boolean(v.costBearer), {
    message: 'Choose who bears the payment processing fee.',
    path: ['costBearer'],
  })
  .refine((v) => v.responsibility === 'ADMIN_OTHER' || !v.costBearer, {
    message: 'Only "another reason" takes a chosen bearer.',
    path: ['costBearer'],
  });
export type AdminCancelEventInput = z.infer<typeof adminCancelEventSchema>;

/** The decision an admin cancel records, validated. */
export function adminDecision(
  input: AdminCancelEventInput,
  actorUserId: string,
): CancellationDecision {
  return {
    responsibility: input.responsibility,
    costBearer: costBearerFor(input.responsibility, input.costBearer ?? null),
    reason: input.reason.trim(),
    actorUserId,
  };
}

/**
 * An admin's answer for one date of a CANCELLED event that was never cancelled itself (the old
 * admin route marked events CANCELLED and cancelled no dates). NOT_HELD cancels it and refunds
 * every buyer 100%, with the same b/c/d choice as an event cancel; TOOK_PLACE keeps its bookings.
 * The reason is mandatory either way. A past date is never decided automatically.
 */
export const resolveRemainingDateSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('NOT_HELD'),
      responsibility: z.enum(['ADMIN_ORGANIZER_FAULT', 'ADMIN_PLATFORM_FAULT', 'ADMIN_OTHER']),
      costBearer: z.enum(['ORGANIZER', 'PLATFORM']).optional(),
      reason: z.string().trim().min(10, 'Say why, in at least 10 characters.').max(500),
    })
    .strict(),
  z
    .object({
      outcome: z.literal('TOOK_PLACE'),
      reason: z.string().trim().min(10, 'Say why, in at least 10 characters.').max(500),
    })
    .strict(),
]);
export type ResolveRemainingDateInput = z.infer<typeof resolveRemainingDateSchema>;
