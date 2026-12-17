/*
  ── WHY MONEY IS WHERE IT IS ───────────────────────────────────────────────────────────
  Every held, blocked or pending figure on a finance page answers four questions: why the money
  is not available, what has to happen, who has to do it, and when it can be expected - and it
  never promises a date it cannot know. The pages render what this module returns and nothing
  else, so the same state reads the same everywhere and the rules are tested once, here.

  Nothing here computes money. Figures come from the API (the settlement's stored totals, the
  bookings' own columns, the payout ledger); this module only decides which sentence applies.
*/
import type { PayoutSettings, SettlementDetail } from '@eticketsgo/web-kit';

const DAY_MS = 24 * 60 * 60 * 1000;

export type Tone = 'neutral' | 'info' | 'warning' | 'success' | 'error';

export interface Explanation {
  tone: Tone;
  /** One line: the state, in words. */
  title: string;
  /** Why the money is (or is not) available. */
  why: string;
  /** What has to happen next. Null when nothing does. */
  action: string | null;
  /** Who has to do it. Null when nobody needs to act. */
  who: string | null;
  /** When it can be expected, only when that is genuinely known. Never a guarantee. */
  when: string | null;
}

export interface TimelineStep {
  key: string;
  label: string;
  state: 'done' | 'current' | 'upcoming' | 'problem';
  /** A date or a short fact, already worded. */
  detail: string | null;
}

/** The terms that decide when an organizer's money becomes payable: override, platform, env. */
export function effectiveTerms(
  settings: PayoutSettings | undefined,
  organizationId: string,
): { holdDays: number | null; autoGenerate: boolean | null } {
  if (!settings) return { holdDays: null, autoGenerate: null };
  const own = settings.organizations.find((o) => o.organizationId === organizationId);
  const holdDays =
    own?.holdDays ?? settings.platform?.holdDays ?? settings.environmentHoldDays ?? null;
  const autoGenerate = own?.autoGenerate ?? settings.platform?.autoGenerate ?? false;
  return { holdDays, autoGenerate };
}

/** The earliest moment an event's revenue can be settled: its last session's end plus the hold. */
export function payableFrom(eventEndsAt: string | null | undefined, holdDays: number | null) {
  if (!eventEndsAt || holdDays == null) return null;
  return new Date(new Date(eventEndsAt).getTime() + holdDays * DAY_MS);
}

type Fmt = (d: Date | string) => string;

/** The bank-transfer ledger's position for an event, from `ledgerPayouts`. */
export function ledgerPosition(detail: Pick<SettlementDetail, 'ledgerPayouts'>) {
  const rows = detail.ledgerPayouts ?? [];
  const share = (r: (typeof rows)[number]) => r.allocatedToEventMinor ?? r.netMinor;
  const paid = rows.filter((r) => r.status === 'PAID');
  const open = rows.filter((r) => r.status === 'PENDING' || r.status === 'SCHEDULED');
  return {
    paidMinor: paid.reduce((t, r) => t + share(r), 0),
    openMinor: open.reduce((t, r) => t + share(r), 0),
    paid,
    open,
    failed: rows.filter((r) => r.status === 'FAILED'),
  };
}

/** The organizer's earnings on this event: their share of sales, less refunds and disputes. */
export function organizerEarningsMinor(detail: SettlementDetail) {
  return Math.max(0, detail.grossSalesMinor - detail.refundsMinor - detail.disputesMinor);
}

const ENDED = new Set(['COMPLETED', 'ARCHIVED']);

/**
 * Why this event's money is where it is. `automatic` false is the normal case today: automatic
 * transfers are off and the organizer is paid by bank transfer from Payouts, so the provider
 * settlement's own states (Held, Eligible, Approved) say nothing about getting paid.
 */
export function explainSettlement(
  detail: SettlementDetail,
  ctx: { holdDays: number | null; autoGenerate: boolean | null; now: Date; fmt: Fmt },
): Explanation {
  const automatic = detail.automaticTransfers?.enabled ?? false;
  const eventStatus = detail.event?.status ?? '';
  const ends = detail.eventEndsAt ? new Date(detail.eventEndsAt) : null;
  const from = payableFrom(detail.eventEndsAt, ctx.holdDays);
  const earned = organizerEarningsMinor(detail);
  const ledger = ledgerPosition(detail);

  if (eventStatus === 'CANCELLED') {
    return {
      tone: 'neutral',
      title: 'Not payable: the event was cancelled',
      why: 'A cancelled event is never paid out. Its buyers are refunded instead.',
      action: null,
      who: null,
      when: null,
    };
  }

  if (detail.status === 'BLOCKED') {
    return {
      tone: 'error',
      title: 'Blocked by staff',
      why: detail.blockedReason
        ? `Reason recorded: ${detail.blockedReason}`
        : 'No reason was recorded.',
      action: automatic
        ? 'Resolve the reason above before any transfer. Blocking stops automatic transfers only.'
        : 'Blocking stops automatic transfers only. It does not stop a bank-transfer payout, which is decided in Payouts.',
      who: 'A staff member with payout permission',
      when: null,
    };
  }

  if (!automatic) {
    if (ledger.paid.length > 0 && ledger.open.length === 0 && ledger.paidMinor >= earned) {
      const last = ledger.paid[ledger.paid.length - 1];
      return {
        tone: 'success',
        title: 'Paid by bank transfer',
        why: `This event's earnings were paid to the organizer by bank transfer${
          last.paidAt ? ` on ${ctx.fmt(last.paidAt)}` : ''
        }${last.paidReference ? ` (bank reference ${last.paidReference})` : ''}.`,
        action: null,
        who: null,
        when: null,
      };
    }
    if (ledger.open.length > 0) {
      return {
        tone: 'warning',
        title: 'Payout raised, waiting to be paid',
        why: 'A bank-transfer payout covers this event and has not been recorded as paid yet.',
        action:
          'Send the bank transfer, then open the payout and record it with the bank reference.',
        who: 'The super admin, or a staff member who may record payments',
        when: null,
      };
    }
    if (earned <= 0) {
      return {
        tone: 'neutral',
        title: 'Nothing to pay',
        why: 'There are no organizer earnings on this event after refunds and disputes.',
        action: null,
        who: null,
        when: null,
      };
    }
    const eventOver = ENDED.has(eventStatus) || (ends !== null && ends <= ctx.now);
    if (!eventOver) {
      return {
        tone: 'warning',
        title: 'Held: the event has not finished',
        why: `Earnings become payable only after the event ends and the ${holdWords(
          ctx.holdDays,
        )} holding period has passed, so refunds and disputes can settle first.`,
        action: 'Nothing yet.',
        who: 'Nobody yet',
        when: from
          ? `Earliest it can be paid: ${ctx.fmt(from)}, if the event ends as scheduled${
              ends ? ` (${ctx.fmt(ends)})` : ''
            } and nothing is refunded or disputed.`
          : null,
      };
    }
    if (from && from > ctx.now) {
      return {
        tone: 'warning',
        title: 'Held: holding period',
        why: `The event has finished. Earnings stay held for ${holdWords(
          ctx.holdDays,
        )} after it ends so refunds and disputes can settle first.`,
        action: 'Nothing yet.',
        who: 'Nobody yet',
        when: `Earliest it can be paid: ${ctx.fmt(from)}.`,
      };
    }
    return {
      tone: 'info',
      title: 'Ready: no payout raised yet',
      why: "The holding period has passed. The organizer's earnings are payable but no bank-transfer payout has been raised for them.",
      action: ctx.autoGenerate
        ? 'Automatic preparation is on: the next settlement run prepares the payout. Staff can also prepare it now on Admin > Payouts, or the organizer can Generate settlement.'
        : 'Prepare it on Admin > Payouts (Organizers to pay), or the organizer can Generate settlement in their console. Automatic preparation is off in Settlement terms.',
      who: 'A staff member with payout permission, or the organizer',
      when: null,
    };
  }

  // Automatic payouts: no approval step; the worker job pays it once the hold has passed.
  if (detail.payoutMode === 'AUTOMATIC') {
    const auto = explainAutomaticPayout(detail, eventOver(detail, ctx.now, ends), from, ctx);
    if (auto) return auto;
  }

  // Automatic transfers: the provider settlement's own states are the lifecycle.
  switch (detail.status) {
    case 'PENDING':
    case 'HELD':
      return {
        tone: 'warning',
        title: 'Held until the event completes',
        why: 'A provider transfer is possible only once the event has completed.',
        action: 'Nothing yet.',
        who: 'Nobody yet',
        when: ends ? `The event is scheduled to end ${ctx.fmt(ends)}.` : null,
      };
    case 'ELIGIBLE':
      return {
        tone: 'info',
        title: 'Eligible: waiting for approval',
        why: 'The event has completed. A transfer needs one person to approve and another to release it.',
        action: 'Approve the settlement.',
        who: 'A staff member who may execute payouts',
        when: null,
      };
    case 'APPROVED':
      return {
        tone: 'info',
        title: 'Approved: waiting for release',
        why: 'Approved for transfer. Releasing sends the money to the organizer’s provider account.',
        action: 'Release the settlement.',
        who: 'A different staff member from the one who approved it',
        when: null,
      };
    case 'TRANSFER_PROCESSING':
      return {
        tone: 'info',
        title: 'Transfer in progress',
        why: 'The provider has accepted the transfer and has not confirmed it yet.',
        action: 'Wait for the provider. Nothing to do here.',
        who: 'The payment provider',
        when: null,
      };
    case 'TRANSFERRED':
      return {
        tone: 'success',
        title: 'Transferred',
        why: 'The provider confirmed the transfer to the organizer’s account.',
        action: null,
        who: null,
        when: null,
      };
    case 'FAILED':
      return {
        tone: 'error',
        title: 'Transfer failed',
        why: detail.failureMessage ?? 'The provider refused the transfer.',
        action: 'Fix the cause, then approve and release again.',
        who: 'A staff member who may execute payouts',
        when: null,
      };
    default:
      return {
        tone: 'neutral',
        title: 'Settled with refunds or reversals',
        why: 'Money already transferred was partly or fully taken back after refunds.',
        action: null,
        who: null,
        when: null,
      };
  }
}

/** The lifecycle as a person follows it, using only states the backend actually records. */
export function settlementTimeline(
  detail: SettlementDetail,
  ctx: { holdDays: number | null; now: Date; fmt: Fmt },
): TimelineStep[] {
  const automatic = detail.automaticTransfers?.enabled ?? false;
  const ends = detail.eventEndsAt ? new Date(detail.eventEndsAt) : null;
  const from = payableFrom(detail.eventEndsAt, ctx.holdDays);
  const firstPaid = detail.payments
    .map((p) => p.paidAt)
    .filter((d): d is string => !!d)
    .sort()[0];
  const eventOver =
    ENDED.has(detail.event?.status ?? '') || (ends !== null && ends.getTime() <= ctx.now.getTime());
  const holdOver = eventOver && (from === null || from.getTime() <= ctx.now.getTime());

  const steps: TimelineStep[] = [
    {
      key: 'collected',
      label: 'Payments collected',
      state: detail.payments.length > 0 ? 'done' : 'upcoming',
      detail:
        detail.payments.length > 0
          ? `${detail.payments.length} payment${detail.payments.length === 1 ? '' : 's'}${
              firstPaid ? `, first ${ctx.fmt(firstPaid)}` : ''
            }`
          : null,
    },
    {
      key: 'event',
      label: 'Event finished',
      state: eventOver ? 'done' : 'current',
      detail: ends ? ctx.fmt(ends) : null,
    },
    {
      key: 'hold',
      label: `Holding period${
        ctx.holdDays != null ? ` (${ctx.holdDays} day${ctx.holdDays === 1 ? '' : 's'})` : ''
      }`,
      state: holdOver ? 'done' : eventOver ? 'current' : 'upcoming',
      detail: from ? `until ${ctx.fmt(from)}` : null,
    },
  ];

  if (!automatic) {
    const ledger = ledgerPosition(detail);
    const raised = ledger.open.length > 0 || ledger.paid.length > 0;
    const paid = ledger.paid.length > 0 && ledger.open.length === 0;
    const last = ledger.paid[ledger.paid.length - 1];
    steps.push(
      {
        key: 'raised',
        label: 'Payout raised',
        state: raised ? 'done' : holdOver ? 'current' : 'upcoming',
        detail: raised
          ? null
          : holdOver
            ? 'Waiting to be prepared (Admin > Payouts, or the organizer)'
            : null,
      },
      {
        key: 'paid',
        // Only a recorded payment is evidence that money went out; until then it is still to send.
        label: paid ? 'Paid by bank transfer' : 'Bank transfer',
        state: paid
          ? 'done'
          : ledger.failed.length > 0 && !raised
            ? 'problem'
            : raised
              ? 'current'
              : 'upcoming',
        detail:
          paid && last?.paidAt
            ? ctx.fmt(last.paidAt)
            : raised && !paid
              ? 'Prepared: not sent yet'
              : null,
      },
    );
    return steps;
  }

  const order = ['ELIGIBLE', 'APPROVED', 'TRANSFER_PROCESSING', 'TRANSFERRED'];
  const reached = order.indexOf(detail.status);
  const finished = ['TRANSFERRED', 'PARTIALLY_REFUNDED', 'REVERSED'].includes(detail.status);
  const at = (i: number): TimelineStep['state'] =>
    finished || reached > i ? 'done' : reached === i ? 'current' : 'upcoming';
  steps.push(
    { key: 'eligible', label: 'Eligible', state: at(0), detail: null },
    { key: 'approved', label: 'Approved', state: at(1), detail: null },
    {
      key: 'transfer',
      label: 'Transfer initiated',
      state: detail.status === 'FAILED' ? 'problem' : at(2),
      detail: detail.status === 'FAILED' ? (detail.failureMessage ?? 'Failed') : null,
    },
    {
      key: 'transferred',
      label: 'Transferred',
      state: finished ? 'done' : 'upcoming',
      detail: detail.releasedAt ? ctx.fmt(detail.releasedAt) : null,
    },
  );
  if (detail.status === 'BLOCKED') {
    for (const step of steps) if (step.state === 'current') step.state = 'problem';
  }
  return steps;
}

function holdWords(holdDays: number | null) {
  if (holdDays == null) return 'configured';
  return `${holdDays}-day`;
}

/*
  ── A MANUAL PAYOUT ──────────────────────────────────────────────────────────────────────
  Recording a payout as paid does not move money: a person sends the bank transfer first and
  then records it here with the bank's reference. Every sentence below keeps those two apart.
*/
const HOLD_ACTOR: Record<string, { action: string; who: string }> = {
  DESTINATION_NO_ACCOUNT: {
    action: 'The organizer adds a bank account in this currency, then staff verify it.',
    who: 'The organizer, then a staff member who verifies bank accounts',
  },
  DESTINATION_PENDING_VERIFICATION: {
    action: 'Verify the bank account under Payouts, Bank accounts.',
    who: 'A staff member who verifies bank accounts',
  },
  DESTINATION_REJECTED: {
    action: 'The organizer saves corrected bank details, then staff verify them.',
    who: 'The organizer, then a staff member who verifies bank accounts',
  },
  DESTINATION_OWNERSHIP_MISMATCH: {
    action: "The organizer adds an account in the business's own name, then staff verify it.",
    who: 'The organizer, then a staff member who verifies bank accounts',
  },
  DESTINATION_IDENTITY_NOT_APPROVED: {
    action: "Review the organizer's changed legal details on their page.",
    who: 'A staff member who reviews organizer identity',
  },
  DESTINATION_DISPUTED: {
    action: 'The organizer saves their bank details again, and they are checked from the start.',
    who: 'The organizer',
  },
  VERIFIER_CANNOT_PAY: {
    action: 'Meet the conditions listed, or have someone who did not verify the account record it.',
    who: 'You (sole operator), or another staff member who may record payments',
  },
  PROVIDER_FUNDS_PENDING: {
    action:
      'Do not send anything yet. Once the provider has paid the platform, press "Check with the provider" and record the transfer.',
    who: 'Nobody yet: the payment provider (Razorpay or Stripe) settles first',
  },
};

export function explainPayout(
  p: {
    status: string;
    netMinor: number;
    currency: string;
    paidAt?: string | null;
    paidReference?: string | null;
    failureReason?: string | null;
    scheduledAt?: string | null;
    soleOperator?: boolean;
    hold?: { code: string; message: string } | null;
  },
  ctx: {
    money: (minor: number, currency: string) => string;
    fmt: Fmt;
    destination?: string | null;
  },
): Explanation {
  const amount = ctx.money(p.netMinor, p.currency);
  if (p.status === 'PAID') {
    return {
      tone: 'success',
      title: 'Paid',
      why: `Recorded as paid${p.paidAt ? ` on ${ctx.fmt(p.paidAt)}` : ''}${
        p.paidReference ? ` with bank reference ${p.paidReference}` : ' with no bank reference'
      }.${p.soleOperator ? ' Recorded under sole-operator controls (audited and alerted).' : ''}`,
      action: null,
      who: null,
      when: null,
    };
  }
  if (p.status === 'FAILED') {
    return {
      tone: 'error',
      title: 'Failed: the money did not reach the organizer',
      why: p.failureReason ? `Recorded reason: ${p.failureReason}` : 'No reason was recorded.',
      action:
        'Nothing is lost: its revenue returns to the pool and the next settlement includes it once the cause is fixed.',
      who: 'The organizer (to fix their bank details), then the next settlement',
      when: null,
    };
  }
  if (p.netMinor <= 0) {
    return {
      tone: 'neutral',
      title: 'Nothing to send',
      why: 'Refunds and deductions cancel out the sales in this payout.',
      action: null,
      who: null,
      when: null,
    };
  }
  if (p.hold) {
    const actor = HOLD_ACTOR[p.hold.code] ?? {
      action: 'Resolve the reason above.',
      who: 'A staff member with payout permission',
    };
    return {
      tone: 'warning',
      title: 'On hold: it cannot be recorded as paid yet',
      why: p.hold.message,
      action: actor.action,
      who: actor.who,
      when: null,
    };
  }
  return {
    tone: 'info',
    title: p.status === 'SCHEDULED' ? 'Scheduled: ready to pay' : 'Ready to pay',
    why: `${amount} is owed to the organizer and nothing holds it. Recording it here does not send money.`,
    action: `Send ${amount} by bank transfer${
      ctx.destination ? ` to ${ctx.destination}` : ''
    }, then record it here with the bank reference.`,
    who: 'A staff member who may record payments',
    when:
      p.status === 'SCHEDULED' && p.scheduledAt ? `Scheduled for ${ctx.fmt(p.scheduledAt)}.` : null,
  };
}

export function payoutTimeline(
  p: {
    status: string;
    createdAt: string;
    paidAt?: string | null;
    paidReference?: string | null;
    hold?: { code?: string } | null;
    /** Recorded provider settlement evidence for an open payout (absent from older APIs). */
    funds?: { proven: boolean; settledCount: number; paymentCount: number } | null;
  },
  fmt: Fmt,
): TimelineStep[] {
  const paid = p.status === 'PAID';
  const failed = p.status === 'FAILED';
  const waitingForFunds = !paid && !failed && p.funds ? !p.funds.proven : false;
  const otherHold = p.hold && p.hold.code !== 'PROVIDER_FUNDS_PENDING' ? p.hold : null;
  /*
    The transfer happens at the platform's bank, outside ETicketsGo, so the only evidence we hold
    is the record staff make afterwards. Until a payment is recorded, this step must not say the
    money was sent: a prepared payout is money still to send.
  */
  const transfer: TimelineStep = paid
    ? {
        key: 'transfer',
        label: 'Bank transfer sent',
        state: 'done',
        detail: p.paidReference ? `UTR ${p.paidReference}` : 'Recorded with its bank reference',
      }
    : failed
      ? {
          key: 'transfer',
          label: 'Bank transfer failed',
          state: 'problem',
          detail: 'Recorded as returned or failed',
        }
      : {
          key: 'transfer',
          label: 'Bank transfer',
          state: p.hold ? 'upcoming' : 'current',
          detail: waitingForFunds
            ? "Not sent: waiting for the provider's money"
            : p.hold
              ? 'Not sent: waiting for the hold to clear'
              : "Not sent yet: send it from the platform's bank",
        };
  /*
    The provider paying the platform is its own step: a payout is sent from the platform's bank,
    so the buyers' money has to be there first. Shown when the API reports it (open payouts).
  */
  const funds: TimelineStep[] =
    p.funds && !paid && !failed
      ? [
          {
            key: 'funds',
            label: 'Provider paid the platform',
            state: p.funds.proven ? 'done' : 'current',
            detail: p.funds.proven
              ? 'Settlement recorded for every payment'
              : `Waiting: ${p.funds.settledCount} of ${p.funds.paymentCount} payments settled`,
          },
        ]
      : [];
  return [
    { key: 'raised', label: 'Payout raised', state: 'done', detail: fmt(p.createdAt) },
    {
      key: 'checks',
      label: 'Bank account and identity checks',
      state: paid || failed ? 'done' : otherHold ? 'problem' : 'done',
      detail: otherHold && !paid && !failed ? 'On hold' : null,
    },
    ...funds,
    transfer,
    {
      key: 'recorded',
      label: 'Recorded as paid',
      state: paid ? 'done' : 'upcoming',
      detail: paid && p.paidAt ? fmt(p.paidAt) : null,
    },
  ];
}

/** Plain ASCII money for titles: Rs0.50, USD 1.20. */
function minorText(minor: number, currency: string): string {
  const v = (minor / 100).toFixed(2);
  return currency.toLowerCase() === 'inr' ? `Rs${v}` : `${currency.toUpperCase()} ${v}`;
}

function eventOver(detail: SettlementDetail, now: Date, ends: Date | null): boolean {
  return ENDED.has(detail.event?.status ?? '') || (ends !== null && ends <= now);
}

/**
 * An automatic settlement has no approval step: the worker job transfers it once the event has
 * finished and the hold has passed, and retries a refused transfer on its own. Null falls back
 * to the shared provider states (in progress, transferred, reversed).
 */
function explainAutomaticPayout(
  detail: SettlementDetail,
  over: boolean,
  from: Date | null,
  ctx: { holdDays: number | null; now: Date; fmt: Fmt },
): Explanation | null {
  switch (detail.status) {
    case 'PENDING':
    case 'HELD':
    case 'ELIGIBLE':
    case 'APPROVED':
      if (!over) {
        return {
          tone: 'warning',
          title: 'Held: the event has not finished',
          why: 'Paid automatically by the provider after the event ends and the holding period has passed.',
          action: 'Nothing. No approval is needed.',
          who: 'Nobody',
          when: from ? `Earliest it can be paid: ${ctx.fmt(from)}.` : null,
        };
      }
      if (from && from > ctx.now) {
        return {
          tone: 'warning',
          title: 'Held: holding period',
          why: `The event has finished. Earnings stay held for ${holdWords(ctx.holdDays)} so refunds and disputes can settle first.`,
          action: 'Nothing. It is paid automatically when the hold ends.',
          who: 'Nobody',
          when: `Earliest it can be paid: ${ctx.fmt(from)}.`,
        };
      }
      return {
        tone: 'info',
        title: 'Due: the next automatic run pays it',
        why: 'The holding period has passed. The automatic payout job sends it to the provider on its next run.',
        action: 'Nothing. No approval is needed.',
        who: 'The automatic payout job',
        when: null,
      };
    case 'FAILED': {
      const next = detail.nextAutoAttemptAt ? new Date(detail.nextAutoAttemptAt) : null;
      return {
        tone: 'error',
        title: next
          ? 'Transfer failed: it will be tried again'
          : 'Transfer failed: needs attention',
        why: detail.failureMessage ?? 'The provider refused the transfer.',
        action: next
          ? 'Nothing unless the cause needs fixing. You can also pay it now.'
          : 'Fix the cause, then use Pay now. Automatic retries have stopped.',
        who: next ? 'The automatic payout job' : 'The super admin',
        when: next ? `Next try: ${ctx.fmt(next)}.` : null,
      };
    }
    case 'TRANSFERRED':
      if (detail.transferConfirmedAt) {
        const carried = detail.owedBelowMinimumMinor ?? 0;
        if (carried <= 0) return null;
        // Never shown as paid in full: part of the share is below what the provider can move.
        return {
          tone: 'warning',
          title: `Paid, ${minorText(carried, detail.currency)} below the provider minimum is carried`,
          why: "Some of the organizer's share was too small for Razorpay to transfer, even added together. It was not paid through Route.",
          action: 'Pay this amount to the organizer by hand and record it.',
          who: 'The super admin',
          when: null,
        };
      }
      return {
        tone: 'info',
        title: 'Released, waiting for the provider',
        why:
          detail.provider === 'razorpay'
            ? 'The Route transfers were released. Razorpay has not yet reported them settled to the organizer, so this is not paid yet.'
            : 'The transfer was sent. The provider has not confirmed it yet, so this is not paid yet.',
        action: 'Nothing. The automatic job checks with the provider.',
        who: 'The payment provider',
        when: null,
      };
    default:
      return null;
  }
}
