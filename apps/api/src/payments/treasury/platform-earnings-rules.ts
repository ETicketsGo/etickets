/**
 * The platform earnings sweep, as pure rules (no I/O), so every money rule has a test of its own.
 *
 * ── THE ONE RULE ─────────────────────────────────────────────────────────────────────
 * ETicketsGo pays out to its own bank ONLY money that is its own:
 *
 *     company funds = Stripe available balance
 *                   - organizer money still in that balance (held, due, unpaid manual)
 *                   - buyer refunds approved but not yet sent
 *                   - the refund and dispute reserve
 *
 * never below zero. Every term on the right is an over-estimate of what is owed (see
 * `settlementOutstandingMinor`), so an error can only leave too much in Stripe, never pay out an
 * organizer's money. Pending (not yet available) Stripe funds are never counted as company money,
 * while organizer liabilities are subtracted in full even when part of them is still pending.
 */

/** Settlement statuses whose organizer money has not been released yet and is not yet due. */
export const HELD_SETTLEMENT_STATUSES = ['PENDING', 'HELD', 'BLOCKED'] as const;

export interface SettlementLiabilityInput {
  payoutMode: 'MANUAL' | 'AUTOMATIC';
  status: string;
  grossSalesMinor: number;
  refundsMinor: number;
  disputesMinor: number;
  transferredMinor: number;
  providerTransferId: string | null;
  /** MANUAL path: what PAID manual payouts allocated to this event in this currency. */
  manualPaidMinor: number;
}

/**
 * What of one settlement's organizer money is still in the platform's Stripe balance.
 *
 * Provider path (AUTOMATIC, or any settlement that has a provider transfer): owed minus what is
 * transferred now (net of reversals). Manual path: owed minus what PAID manual payouts allocated
 * to the event; a payout that predates allocations is NOT counted as paying it, so the money
 * stays in Stripe until proven paid. Never negative: a settlement that owes the platform (a
 * failed reversal) does not make other organizers' money spendable.
 */
export function settlementOutstandingMinor(s: SettlementLiabilityInput): number {
  const owed = s.grossSalesMinor - s.refundsMinor - s.disputesMinor;
  const providerPath = s.payoutMode === 'AUTOMATIC' || !!s.providerTransferId;
  const paid = providerPath ? s.transferredMinor : s.manualPaidMinor;
  return Math.max(0, owed - paid);
}

/** Which liability line a settlement's outstanding money belongs on. */
export function liabilityBucket(
  s: Pick<SettlementLiabilityInput, 'payoutMode' | 'status' | 'providerTransferId'>,
): 'AUTOMATIC_HELD' | 'AUTOMATIC_DUE' | 'MANUAL_UNPAID' {
  const providerPath = s.payoutMode === 'AUTOMATIC' || !!s.providerTransferId;
  if (!providerPath) return 'MANUAL_UNPAID';
  return (HELD_SETTLEMENT_STATUSES as readonly string[]).includes(s.status)
    ? 'AUTOMATIC_HELD'
    : 'AUTOMATIC_DUE';
}

/**
 * The refund and dispute reserve: a fixed floor plus a share of what buyers paid in the last
 * `RESERVE_WINDOW_DAYS` (the window in which refunds and most card disputes arrive), net of
 * what was already refunded. Rounded up.
 */
export const RESERVE_WINDOW_DAYS = 90;

export function reserveMinor(input: {
  recentCapturedMinor: number;
  bps: number;
  fixedMinor: number;
}): number {
  const recent = Math.max(0, input.recentCapturedMinor);
  const bps = Math.min(10_000, Math.max(0, input.bps));
  return Math.max(0, input.fixedMinor) + Math.ceil((recent * bps) / 10_000);
}

export interface CompanyFundsInput {
  availableMinor: number;
  organizerLiabilityMinor: number;
  refundLiabilityMinor: number;
  reserveMinor: number;
}

/** Company funds in one currency. Never negative. */
export function companyAvailableMinor(i: CompanyFundsInput): number {
  return Math.max(
    0,
    i.availableMinor -
      Math.max(0, i.organizerLiabilityMinor) -
      Math.max(0, i.refundLiabilityMinor) -
      Math.max(0, i.reserveMinor),
  );
}

export type SweepDecision =
  | { pay: true; amountMinor: number; sourceType: string | null }
  | { pay: false; reason: 'NOTHING_TO_PAY' | 'BELOW_MINIMUM'; amountMinor: number };

/**
 * How much to pay out now. Stripe keeps a separate balance per payment source type; a payout
 * from an account with more than one must name one, and cannot exceed that source's balance.
 */
export function sweepDecision(input: {
  companyAvailableMinor: number;
  availableBySource: Record<string, number> | null;
  minPayoutMinor: number;
}): SweepDecision {
  let amount = Math.max(0, input.companyAvailableMinor);
  let sourceType: string | null = null;
  const sources = Object.entries(input.availableBySource ?? {}).filter(([, v]) => v > 0);
  if (sources.length > 1) {
    // Pay from the largest source; never more than that source holds.
    sources.sort((a, b) => b[1] - a[1]);
    sourceType = sources[0][0];
    amount = Math.min(amount, sources[0][1]);
  }
  if (amount <= 0) return { pay: false, reason: 'NOTHING_TO_PAY', amountMinor: 0 };
  if (amount < Math.max(1, input.minPayoutMinor)) {
    return { pay: false, reason: 'BELOW_MINIMUM', amountMinor: amount };
  }
  return { pay: true, amountMinor: amount, sourceType };
}

/** The UTC day a sweep belongs to. One payout per provider, currency and day. */
export function sweepDateOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Idempotency key sent to Stripe and stored on the row. Same day + currency = same key. */
export function sweepIdempotencyKey(provider: string, currency: string, sweepDate: string): string {
  return `etg_platform_sweep_${provider}_${currency.toLowerCase()}_${sweepDate}`;
}

/** Stripe payout status to ours. */
export function platformPayoutStatusOf(
  stripeStatus: string | null | undefined,
): 'PENDING' | 'IN_TRANSIT' | 'PAID' | 'FAILED' | 'CANCELED' {
  switch (stripeStatus) {
    case 'paid':
      return 'PAID';
    case 'failed':
      return 'FAILED';
    case 'canceled':
      return 'CANCELED';
    case 'in_transit':
      return 'IN_TRANSIT';
    default:
      return 'PENDING';
  }
}

/** What the organizer sees about the bank step of one transferred settlement. */
export type BankPayoutState =
  | { state: 'NOT_TRANSFERRED' }
  | { state: 'IN_STRIPE_ACCOUNT' }
  | { state: 'ON_THE_WAY'; expectedOn: string | null; payoutId: string }
  | { state: 'PAID_TO_BANK'; paidOn: string | null; payoutId: string }
  | { state: 'BANK_PAYOUT_FAILED'; reason: string | null; payoutId: string };

export interface ConnectedPayoutLike {
  providerPayoutId: string;
  status: string;
  arrivalDate: Date | null;
  paidAt: Date | null;
  failureMessage: string | null;
  failureCode: string | null;
  transferIds: string[];
  providerCreatedAt: Date;
}

/**
 * The bank step of one settlement, from the connected-account payouts that carried its transfer.
 * A transfer is in the organizer's Stripe account until a payout that lists it is seen; the
 * newest such payout decides (a failed payout is followed by Stripe's next attempt).
 */
export function bankPayoutStateFor(
  transferId: string | null,
  transferConfirmed: boolean,
  payouts: ConnectedPayoutLike[],
): BankPayoutState {
  if (!transferId || !transferConfirmed) return { state: 'NOT_TRANSFERRED' };
  const carrying = payouts
    .filter((p) => p.transferIds.includes(transferId))
    .sort((a, b) => b.providerCreatedAt.getTime() - a.providerCreatedAt.getTime());
  const p = carrying[0];
  if (!p) return { state: 'IN_STRIPE_ACCOUNT' };
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
  if (p.status === 'paid') {
    return {
      state: 'PAID_TO_BANK',
      paidOn: day(p.paidAt ?? p.arrivalDate),
      payoutId: p.providerPayoutId,
    };
  }
  if (p.status === 'failed' || p.status === 'canceled') {
    return {
      state: 'BANK_PAYOUT_FAILED',
      reason: p.failureMessage ?? p.failureCode ?? p.status,
      payoutId: p.providerPayoutId,
    };
  }
  return { state: 'ON_THE_WAY', expectedOn: day(p.arrivalDate), payoutId: p.providerPayoutId };
}
