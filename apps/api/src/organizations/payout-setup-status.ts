import type { AutomaticPayoutSetup, PayoutSetupStatus } from '@eticketsgo/shared-types';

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

/**
 * A provider that pays this organization automatically (Stripe Connect transfer or Razorpay
 * Route), as `automaticPayoutModeFor` decides it: platform switches on, Super Admin opted the
 * organization in, provider account verified to receive money.
 */
export interface AutomaticPayoutProvider {
  provider: string;
}

const PROVIDER_NAMES: Record<string, string> = { stripe: 'Stripe', razorpay: 'Razorpay' };

/**
 * Payout setup with automatic provider payouts taken into account.
 *
 * A verified bank account is still the answer when there is one. Without one, an organization
 * that a provider pays automatically is VERIFIED: its new settlements are paid by the provider and
 * never need the bank account. Every other organization keeps the bank-account rule unchanged,
 * and so does every organization the moment its automatic payouts are switched off (the list is
 * then empty).
 */
export function payoutSetupStatus(
  accounts: BankAccountFacts[],
  automatic: AutomaticPayoutProvider[],
  /**
   * Where the provider's automatic payout account stands (India: Razorpay Route onboarding), for
   * the status and next action shown beside the bank account. Never changes `state`.
   */
  automaticSetup: AutomaticPayoutSetup | null = null,
): PayoutSetupStatus {
  const bank = withSetup(payoutSetupFromBankAccounts(accounts), automaticSetup);
  if (bank.state === 'VERIFIED' || automatic.length === 0) return bank;
  const names = automatic.map((p) => PROVIDER_NAMES[p.provider] ?? p.provider).join(' and ');
  return {
    state: 'VERIFIED',
    summary: `Paid automatically through ${names}`,
    fixPath: '/organizer/payouts',
    automatic: true,
  };
}

function withSetup(
  status: PayoutSetupStatus,
  automaticSetup: AutomaticPayoutSetup | null,
): PayoutSetupStatus {
  return automaticSetup ? { ...status, automaticSetup } : status;
}
