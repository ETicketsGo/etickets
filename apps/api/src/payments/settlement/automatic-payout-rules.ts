import type { Prisma } from '@prisma/client';

/**
 * The pure rules behind automatic organizer payouts. No I/O, so every rule is unit-tested on its
 * own. See docs/finance/AUTOMATED-PAYOUTS.md.
 */

/** How many automatic tries a refused transfer gets before the operator is asked to step in. */
export const AUTOMATIC_PAYOUT_MAX_ATTEMPTS = 3;
/** First retry delay; doubles each time (30 min, 1 h, ...). */
const FIRST_RETRY_MS = 30 * 60 * 1000;

/**
 * When the next automatic try is due after `attempts` failed tries, or null when the retries
 * are used up and a person must look (the caller alerts the operator then).
 */
export function nextAutomaticAttempt(attempts: number, now: Date): Date | null {
  if (attempts >= AUTOMATIC_PAYOUT_MAX_ATTEMPTS) return null;
  return new Date(now.getTime() + FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1));
}

/** The provider-account facts that decide whether money may be sent to it automatically. */
export interface AutomaticPayoutAccount {
  providerAccountId: string | null;
  automaticPayoutsAt: Date | null;
  onboardingStatus: string;
  payoutsEnabled: boolean;
}

/**
 * Whether the provider has verified this account to RECEIVE money: Stripe "ENABLED" with
 * payouts enabled; Razorpay a linked account in "ENABLED" (activated, penny test passed).
 */
export function providerAccountVerified(
  provider: string,
  account: Pick<
    AutomaticPayoutAccount,
    'providerAccountId' | 'onboardingStatus' | 'payoutsEnabled'
  > | null,
): boolean {
  if (!account?.providerAccountId) return false;
  if (account.onboardingStatus !== 'ENABLED') return false;
  return provider === 'razorpay' ? true : account.payoutsEnabled;
}

/**
 * Which path owns a NEW settlement's money.
 *
 * AUTOMATIC only when every one of these holds at the moment the settlement is created:
 * automatic payouts are switched on for the platform, the organizer was opted in by a Super
 * Admin, and the provider has verified the account. For Razorpay, Route must be on too, because
 * the held transfer is made from each payment as it is captured.
 *
 * Anything else is MANUAL, which is what every settlement was before this existed. The decision
 * is never revisited: an event that began manual is finished manually, so money already owed or
 * paid through the ledger can never be picked up by the provider path.
 */
export function automaticPayoutModeFor(input: {
  enabled: boolean;
  provider: string;
  routeEnabled: boolean;
  account: AutomaticPayoutAccount | null;
}): 'MANUAL' | 'AUTOMATIC' {
  if (!input.enabled) return 'MANUAL';
  if (!input.account?.automaticPayoutsAt) return 'MANUAL';
  if (input.provider !== 'stripe' && input.provider !== 'razorpay') return 'MANUAL';
  if (input.provider === 'razorpay' && !input.routeEnabled) return 'MANUAL';
  return providerAccountVerified(input.provider, input.account) ? 'AUTOMATIC' : 'MANUAL';
}

/**
 * Which standing manual payouts stop a provider transfer of this settlement.
 *
 * A payout raised with allocations records exactly which bookings it is made of, so it blocks
 * this event only if it allocated one of its bookings (or was raised for this event). A payout
 * that predates allocations (`allocatedFrom` null) has UNKNOWN membership and blocks any event of
 * its organization - the conservative reading, so nothing it may have paid is paid again.
 *
 * AUTOMATIC settlements narrow that last clause to legacy payouts raised after the settlement
 * existed: before then the event had no bookings for such a payout to contain.
 *
 * (Before 2026-12 this was "any org-wide payout blocks everything", and it never actually fired:
 * it compared the payout's upper-case currency with the settlement's lower-case one.)
 */
export function standingPayoutCover(settlement: {
  eventId: string;
  payoutMode: string;
  createdAt: Date;
}): Prisma.PayoutWhereInput[] {
  return [
    { eventId: settlement.eventId },
    { allocations: { some: { eventId: settlement.eventId } } },
    settlement.payoutMode === 'AUTOMATIC'
      ? { eventId: null, allocatedFrom: null, createdAt: { gte: settlement.createdAt } }
      : { eventId: null, allocatedFrom: null },
  ];
}

/** Dispute statuses during which the money may still be taken back from the platform. */
export const OPEN_DISPUTE_STATUSES = ['NEEDS_RESPONSE', 'UNDER_REVIEW'] as const;

/** The reason `applyDispute` writes, so the automatic job knows which holds are its own to lift. */
export const DISPUTE_BLOCK_REASON = 'Open payment dispute';

/**
 * What an organizer is told about one settlement, in plain words. Paid means the provider
 * CONFIRMED it, never that a request was sent.
 */
export type OrganizerPayoutState =
  | 'MANUAL'
  | 'HELD'
  | 'ON_HOLD_BY_ADMIN'
  | 'DISPUTED'
  | 'PAYING'
  | 'PAID'
  | 'RETRYING'
  | 'NEEDS_ATTENTION'
  | 'CANCELLED_EVENT';

export function organizerPayoutState(s: {
  payoutMode: string;
  status: string;
  transferConfirmedAt: Date | null;
  nextAutoAttemptAt: Date | null;
  eventCancelled: boolean;
  blockedReason?: string | null;
}): OrganizerPayoutState {
  if (s.payoutMode !== 'AUTOMATIC') return 'MANUAL';
  if (
    ['TRANSFERRED', 'PARTIALLY_REFUNDED', 'REVERSED'].includes(s.status) &&
    s.transferConfirmedAt
  ) {
    return 'PAID';
  }
  if (s.eventCancelled && !['TRANSFER_PROCESSING', 'TRANSFERRED'].includes(s.status)) {
    return 'CANCELLED_EVENT';
  }
  if (s.status === 'BLOCKED') {
    return s.blockedReason === DISPUTE_BLOCK_REASON ? 'DISPUTED' : 'ON_HOLD_BY_ADMIN';
  }
  if (s.status === 'FAILED') return s.nextAutoAttemptAt ? 'RETRYING' : 'NEEDS_ATTENTION';
  if (['APPROVED', 'TRANSFER_PROCESSING', 'TRANSFERRED'].includes(s.status)) return 'PAYING';
  return 'HELD';
}

/** Organizer-facing provider setup status, for the onboarding checklist. */
export type PayoutSetupStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'ACTION_REQUIRED' | 'VERIFIED';

export function payoutSetupStatus(
  provider: string,
  account: Pick<
    AutomaticPayoutAccount,
    'providerAccountId' | 'onboardingStatus' | 'payoutsEnabled'
  > | null,
): PayoutSetupStatus {
  if (!account || account.onboardingStatus === 'NOT_STARTED') return 'NOT_STARTED';
  if (providerAccountVerified(provider, account)) return 'VERIFIED';
  if (['RESTRICTED', 'DISABLED', 'REJECTED'].includes(account.onboardingStatus)) {
    return 'ACTION_REQUIRED';
  }
  return 'IN_PROGRESS';
}

/**
 * Whether an account is switched to automatic payouts WITHOUT anybody pressing a switch (owner
 * rule 2026-12-17: automatic is the default once a provider has verified the organizer).
 *
 * All of these must hold: the platform switches are on; the organization is APPROVED; it is not
 * on automatic payouts already; a Super Admin has not switched it OFF (that choice stands until a
 * Super Admin switches it on again); and the provider verified the account to receive money -
 * Stripe with charges and payouts enabled AND the `transfers` capability active, Razorpay with the
 * Route product activated and Route switched on for the platform.
 *
 * Only settlements created after the switch are automatic (`automaticPayoutModeFor`), so an
 * opt-in never moves money already owed on the manual ledger.
 */
export function shouldOptInAutomatically(input: {
  enabled: boolean;
  routeEnabled: boolean;
  organizationStatus: string;
  provider: string;
  account: Pick<
    AutomaticPayoutAccount,
    'providerAccountId' | 'onboardingStatus' | 'payoutsEnabled' | 'automaticPayoutsAt'
  > & {
    automaticPayoutsOffAt: Date | null;
    chargesEnabled: boolean;
    transfersActive: boolean | null;
  };
}): boolean {
  const { account } = input;
  if (!input.enabled || input.organizationStatus !== 'APPROVED') return false;
  if (account.automaticPayoutsAt || account.automaticPayoutsOffAt) return false;
  if (!providerAccountVerified(input.provider, account)) return false;
  if (input.provider === 'stripe') {
    return account.payoutsEnabled && account.chargesEnabled && account.transfersActive === true;
  }
  if (input.provider === 'razorpay') return input.routeEnabled && account.payoutsEnabled;
  return false;
}
