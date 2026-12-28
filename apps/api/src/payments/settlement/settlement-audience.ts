import { AdminPermission } from '@eticketsgo/shared-types';

/**
 * Who hears about a failed organizer transfer: the staff who can approve and release it again,
 * which the settlement routes require together (settlement.controller.ts). A PAYOUT_MANAGE-only
 * holder would be paged about something their account cannot fix.
 */
export const TRANSFER_FAILURE_AUDIENCE = [
  AdminPermission.PAYOUT_MANAGE,
  AdminPermission.PAYOUT_EXECUTE,
] as const;
