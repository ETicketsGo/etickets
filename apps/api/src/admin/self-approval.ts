import { HttpStatus } from '@nestjs/common';
import { Role } from '@eticketsgo/shared-types';
import { AppException, ErrorCodes } from '../common/errors';

/**
 * A Super Admin approving their OWN platform-configuration change.
 *
 * ── THE BUSINESS DECISION (owner, 2026-11-18) ───────────────────────────────────────
 * ETicketsGo is run by its founder (see founder-operated admin, SOLE_OPERATOR_MODE). With one
 * person holding every duty, maker-checker on configuration meant a booking-fee schedule or a
 * fee waiver could never be approved at all. So a SUPER ADMIN may approve a configuration change
 * they made themselves - booking-fee schedules and platform fee waivers/overrides - and nobody
 * else may: every other administrator still needs a second person, exactly as before.
 *
 * ── WHAT IT STILL COSTS ────────────────────────────────────────────────────────────
 * - A fresh second factor: the approve routes keep @RequiresRecentMfa.
 * - An explicit confirmation (`selfApproval: true`): a self-approval is never inferred from an
 *   ordinary approve click.
 * - A written reason of at least SELF_APPROVAL_MIN_REASON characters, kept with the decision.
 * - The audit log records it as a self-approval, with the reason, under the approver's own id.
 *   The approver is always the signed-in user; nobody can name another approver.
 *
 * ── WHAT IT NEVER COVERS ───────────────────────────────────────────────────────────
 * Money movement and its controls keep dual control: payout execution, bank-account changes,
 * refunds, settlements, payment-provider promotion, staff duties. Those services do not call
 * this module, and a test asserts it (an allowlist of the few files that may).
 *
 * One approval does reach the bank indirectly: an organizer's LEGAL IDENTITY change
 * (organizations.service). Approving a name or legal-form change resets the verified accounts
 * to a new version with no saver, so the same Super Admin may later verify them. What still
 * guards that account: the organizer must re-confirm it, the sole-operator wait and evidence
 * apply, and both steps are audited with the reason. Owner decision, 2026-12-14.
 *
 * The role is read from the DATABASE at the moment of approval, not from the session token: a
 * Super Admin demoted a minute ago must not approve on a token issued before.
 */
export const SELF_APPROVAL_MIN_REASON = 20;

export interface SelfApprovalRequest {
  /** "I am approving my own change as Super Admin." Must be exactly true. */
  selfApproval?: boolean;
  /** Why, in the approver's words. Required for a self-approval. */
  reason?: string | null;
}

/** The part of Prisma this needs, so tests can pass a stub. */
interface UserReader {
  user: {
    findUnique(args: {
      where: { id: string };
      select: { roles: true; status: true };
    }): Promise<{ roles: string[]; status: string } | null>;
  };
}

/** Whether this user is an ACTIVE Super Admin right now, by the database. */
export async function isActiveSuperAdmin(prisma: UserReader, userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { roles: true, status: true },
  });
  return Boolean(user && user.status === 'ACTIVE' && user.roles.includes(Role.SUPER_ADMIN));
}

/**
 * The decision for an approver who IS a maker of the change.
 *
 * Returns the trimmed reason when the self-approval may go ahead. Throws the same 403 the
 * ordinary independence rule throws for anyone who is not a Super Admin, and a 400 saying
 * exactly what is missing for a Super Admin who has not confirmed or explained it.
 */
export function selfApprovalReason(
  superAdmin: boolean,
  request: SelfApprovalRequest | undefined,
  notIndependent: () => AppException,
): string {
  if (!superAdmin) throw notIndependent();
  const reason = request?.reason?.trim() ?? '';
  if (request?.selfApproval !== true || reason.length < SELF_APPROVAL_MIN_REASON) {
    throw new AppException(
      ErrorCodes.VALIDATION_FAILED,
      `You made this change. As Super Admin you may approve it yourself: confirm that you are approving your own change and give a reason of at least ${SELF_APPROVAL_MIN_REASON} characters.`,
      HttpStatus.BAD_REQUEST,
      { reason: 'SELF_APPROVAL_NOT_CONFIRMED', minReason: SELF_APPROVAL_MIN_REASON },
    );
  }
  return reason;
}
