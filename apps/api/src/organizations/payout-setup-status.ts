import type { PayoutSetupStatus } from '@eticketsgo/shared-types';

/**
 * Where an organization's payout setup stands: the ONE function the application checklist and
 * the paid-event gate read.
 *
 * ── TODAY ──────────────────────────────────────────────────────────────────────────
 * Every organizer is paid by a manual settlement to a bank account they saved and staff
 * verified (`OrganizerPayoutAccount`), whatever provider took the payment. So "payout setup"
 * is that bank account's state.
 *
 * ── TOMORROW ───────────────────────────────────────────────────────────────────────
 * When provider payouts (Razorpay Route / Stripe Connect) expose their own per-organization
 * status, produce the same `PayoutSetupStatus` from it here - for example, treat a provider
 * account with payouts enabled as VERIFIED - and both callers follow without change. Nothing
 * else in the onboarding code reads bank accounts.
 */
export interface BankAccountFacts {
  bankName: string;
  accountLast4: string;
  verifiedAt: Date | null;
  rejectedAt: Date | null;
  rejectionReason: string | null;
  disputedAt?: Date | null;
}

export const PAYOUT_SETUP_PATH = '/organizer/payouts#bank-account';

export const BANK_ACCOUNT_FACTS = {
  bankName: true,
  accountLast4: true,
  verifiedAt: true,
  rejectedAt: true,
  rejectionReason: true,
  disputedAt: true,
} as const;

export function payoutSetupFromBankAccounts(accounts: BankAccountFacts[]): PayoutSetupStatus {
  const label = (a: BankAccountFacts) => `${a.bankName} ending ${a.accountLast4}`;
  const verified = accounts.find((a) => a.verifiedAt && !a.disputedAt);
  if (verified) {
    return {
      state: 'VERIFIED',
      summary: `${label(verified)}, verified`,
      fixPath: PAYOUT_SETUP_PATH,
    };
  }
  const waiting = accounts.find((a) => !a.verifiedAt && !a.rejectedAt);
  if (waiting) {
    return {
      state: 'PENDING_VERIFICATION',
      summary: `${label(waiting)}, waiting for verification`,
      fixPath: PAYOUT_SETUP_PATH,
    };
  }
  const rejected = accounts.find((a) => a.rejectedAt || a.disputedAt);
  if (rejected) {
    return {
      state: 'NEEDS_CORRECTION',
      summary: `${label(rejected)}, not verified`,
      note: rejected.rejectionReason ?? null,
      fixPath: PAYOUT_SETUP_PATH,
    };
  }
  return { state: 'NOT_STARTED', summary: null, fixPath: PAYOUT_SETUP_PATH };
}
