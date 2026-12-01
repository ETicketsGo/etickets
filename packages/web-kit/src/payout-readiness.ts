import type { PayoutDeskRow, PayoutFunds, PayoutSummaryCurrency } from './api';

/*
  ── EARNED, PAST THE HOLD, WAITING FOR THE PROVIDER, READY ───────────────────────────────
  Four different facts that screens used to collapse into one "available for payout" figure:
  - earned: what the organizer is owed for sales, less their deductions;
  - past the holding period: what the hold no longer stops;
  - waiting for provider funds: the buyers' payments behind it that Razorpay or Stripe has not yet
    paid to the platform;
  - ready: what a payout can actually be prepared from now - past the hold AND settled.
  One reading of the API's figures, used by the admin desk and the organizer's Payouts page, so
  the two consoles can never show different statuses for the same money.
*/

export type PayoutReadiness =
  'READY' | 'WAITING_FOR_PROVIDER' | 'IN_HOLDING_PERIOD' | 'PREPARED' | 'NOTHING_DUE';

export interface ReadinessFigures {
  status: PayoutReadiness;
  /** Past the holding period, provider funds aside. */
  pastHold: number;
  /** What may be prepared now. */
  ready: number;
  waitingForProvider: boolean;
  settledCount: number;
  paymentCount: number;
  /** Buyer payments (provider amounts, fees included) not yet settled. */
  waitingMinor: number;
  expectedBy: string | null;
  /** The estimate has passed and the money has still not settled: worth asking the provider. */
  overdue: boolean;
  paidExternally: number;
}

function fromFunds(funds: PayoutFunds | null | undefined) {
  return {
    waitingForProvider: !!funds && !funds.proven,
    settledCount: funds?.settledCount ?? 0,
    paymentCount: funds?.paymentCount ?? 0,
    waitingMinor: funds?.waitingMinor ?? 0,
    expectedBy: funds?.expectedBy ?? null,
    overdue:
      !!funds &&
      !funds.proven &&
      !!funds.expectedBy &&
      funds.expectedBy < new Date().toISOString().slice(0, 10),
  };
}

/** The admin desk's row, read the one way. */
export function deskFigures(r: PayoutDeskRow): ReadinessFigures {
  const f = fromFunds(r.availableFunds);
  const ready = r.readyMinor ?? (r.nextStep === 'PREPARE' ? r.availableMinor : 0);
  const status: PayoutReadiness =
    r.inPayoutMinor > 0
      ? 'PREPARED'
      : r.availableMinor > 0
        ? f.waitingForProvider || r.nextStep === 'WAIT_FOR_FUNDS'
          ? 'WAITING_FOR_PROVIDER'
          : 'READY'
        : r.heldMinor > 0
          ? 'IN_HOLDING_PERIOD'
          : 'NOTHING_DUE';
  return {
    status,
    pastHold: r.availableMinor,
    ready: status === 'READY' ? ready : 0,
    ...f,
    waitingForProvider: status === 'WAITING_FOR_PROVIDER',
    paidExternally: r.paidExternallyMinor ?? 0,
  };
}

/** The organizer's settlement summary, read the same way. */
export function summaryFigures(c: PayoutSummaryCurrency): ReadinessFigures {
  const f = fromFunds(c.funds);
  const pastHold = Math.max(0, c.net);
  // An API older than `ready` sent none: then nothing is claimed ready that might not be.
  const ready = c.ready ?? (c.funds === undefined ? pastHold : 0);
  const status: PayoutReadiness =
    c.pending > 0
      ? 'PREPARED'
      : pastHold > 0
        ? f.waitingForProvider
          ? 'WAITING_FOR_PROVIDER'
          : 'READY'
        : c.held > 0
          ? 'IN_HOLDING_PERIOD'
          : 'NOTHING_DUE';
  return {
    status,
    pastHold,
    ready: status === 'READY' ? ready : 0,
    ...f,
    waitingForProvider: status === 'WAITING_FOR_PROVIDER',
    paidExternally: c.paidExternally ?? 0,
  };
}

export const READINESS_LABEL: Record<PayoutReadiness, string> = {
  READY: 'Ready to prepare',
  WAITING_FOR_PROVIDER: 'Waiting for provider funds',
  IN_HOLDING_PERIOD: 'In the holding period',
  PREPARED: 'Prepared',
  NOTHING_DUE: 'Nothing due',
};
