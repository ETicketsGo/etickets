import { t, type Locale } from '@eticketsgo/i18n';
import { sharePermission } from './share-permission';
import { NotificationType, isPaymentFailureReason } from '@eticketsgo/shared-types';
import { safeHref, type EmailRow } from './email-html';
import {
  currencyLabel,
  dateValue,
  eventStatusWords,
  lifecycleActionOf,
  lifecycleActor,
  lifecycleSchedule,
  moneyValue,
  salesSummaryLines,
  transferFailureReason,
  whenValue,
} from './notification-template.service';

type Payload = Record<string, unknown>;

/**
 * The facts of a message, laid out for an email.
 *
 * `paragraphs` replace the catalogue sentence (which has to name every fact itself, for SMS and
 * the in-app list); `rows` are the facts; `technical` is what only somebody investigating
 * needs - ids, version numbers - set apart in small type. A panel with no rows has nothing to
 * show, and the email falls back to the sentence rather than print a lead with no facts.
 *
 * Every value comes from the payload the producer already sends. A field the producer does not
 * send is a row that is left out, never a guess.
 */
export interface EmailPanel {
  paragraphs: string[];
  rows: EmailRow[];
  technical: EmailRow[];
}

/** Dispute reason codes the provider sends that have words in the catalogue. */
const DISPUTE_REASONS = [
  'fraudulent',
  'product_not_received',
  'product_unacceptable',
  'duplicate',
  'credit_not_processed',
  'unrecognized',
  'subscription_canceled',
  'general',
];

type PanelBuilder = (locale: Locale, p: Payload) => EmailPanel;

function text(p: Payload, key: string): string {
  const value = p[key];
  return value === undefined || value === null ? '' : String(value).trim();
}

/** A labelled row, or null when there is no value to show. */
function row(locale: Locale, label: string, value: string): EmailRow | null {
  return value.trim() === '' ? null : { label: t(locale, `emails.labels.${label}`), value };
}

/** A row that is also a link, when the payload carries a safe one. */
function linked(r: EmailRow | null, href: string): EmailRow | null {
  const url = safeHref(href);
  return r && url ? { ...r, url } : r;
}

function rowsOf(...list: (EmailRow | null)[]): EmailRow[] {
  return list.filter((r): r is EmailRow => r !== null);
}

/** An amount from `amountMinor`, or '' when the payload carries none. */
function amount(locale: Locale, p: Payload): string {
  return text(p, 'amountMinor') === '' ? '' : moneyValue(locale, p, 'amountMinor');
}

/** The show's own time and zone, from `startsAt` and `timeZone`. */
function when(locale: Locale, p: Payload): string {
  return whenValue(locale, p);
}

/** The event row, leaving out the placeholder some producers write when they know no title. */
function eventTitle(p: Payload): string {
  const title = text(p, 'eventTitle');
  return title === '-' || title === 'your event' ? '' : title;
}

/** "a manager" as a row value: "Manager". The sentence form is for sentences. */
function roleName(role: string): string {
  const bare = role.replace(/^(a|an)\s+/i, '');
  return bare ? bare.charAt(0).toUpperCase() + bare.slice(1) : '';
}

function panel(paragraphs: string[], rows: EmailRow[], technical: EmailRow[] = []): EmailPanel {
  return { paragraphs, rows, technical };
}

function changedFields(locale: Locale, p: Payload): string {
  const raw = p.changedFields;
  const names = Array.isArray(raw) ? raw.map(String) : [];
  return names.map((n) => t(locale, `emails.PAYOUT_ACCOUNT_UPDATED.fields.${n}`)).join(', ');
}

const EVENT_BOOKING_ROWS = (l: Locale, p: Payload): EmailRow[] =>
  rowsOf(
    row(l, 'eventTitle', eventTitle(p)),
    row(l, 'when', when(l, p)),
    row(l, 'reference', text(p, 'reference')),
  );

const PANELS: Partial<Record<NotificationType, PanelBuilder>> = {
  [NotificationType.PAYMENT_FAILED]: (l, p) => {
    const reason = text(p, 'reason');
    const heldUntil = text(p, 'heldUntil')
      ? whenValue(l, { startsAt: text(p, 'heldUntil'), timeZone: text(p, 'timeZone') })
      : '';
    return panel(
      [
        t(l, 'emails.leads.PAYMENT_FAILED.main'),
        t(
          l,
          heldUntil
            ? 'emails.leads.PAYMENT_FAILED.retryHeld'
            : 'emails.leads.PAYMENT_FAILED.retryLater',
        ),
      ],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'when', when(l, p)),
        row(l, 'amount', amount(l, p)),
        row(
          l,
          'reason',
          isPaymentFailureReason(reason) && reason !== 'UNKNOWN'
            ? t(l, `emails.paymentFailureReason.${reason}`).trim()
            : '',
        ),
        row(l, 'heldUntil', heldUntil),
      ),
    );
  },

  [NotificationType.BOOKING_CANCELLED]: (l, p) =>
    panel(
      [
        t(
          l,
          text(p, 'refundStatus') === 'NOTHING_TO_REFUND'
            ? 'emails.leads.BOOKING_CANCELLED.free'
            : 'emails.leads.BOOKING_CANCELLED.main',
        ),
      ],
      EVENT_BOOKING_ROWS(l, p),
    ),

  [NotificationType.SHOW_CANCELLED]: (l, p) => {
    if (p.paidInCash === true && text(p, 'cashRecipient') === 'ORGANIZER') {
      return panel(
        [t(l, 'emails.leads.SHOW_CANCELLED.organizerCash')],
        rowsOf(
          row(l, 'eventTitle', eventTitle(p)),
          row(l, 'when', when(l, p)),
          row(l, 'reference', text(p, 'reference')),
          row(l, 'buyer', text(p, 'buyerName')),
          row(l, 'amountToGiveBack', amount(l, p)),
        ),
      );
    }
    if (p.paidInCash === true) {
      return panel(
        [t(l, 'emails.leads.SHOW_CANCELLED.cash')],
        [...EVENT_BOOKING_ROWS(l, p), ...rowsOf(row(l, 'amountPaidInCash', amount(l, p)))],
      );
    }
    const key = text(p, 'refundStatus') === 'NOTHING_TO_REFUND' ? 'free' : 'standard';
    return panel([t(l, `emails.leads.SHOW_CANCELLED.${key}`)], EVENT_BOOKING_ROWS(l, p));
  },

  /*
    The producer sends the new time (`startsAt`) and the time it replaced (`previousStartsAt`),
    both in the show's zone. A message queued before the producer sent the old time has no
    "was" row and keeps the single "New time" row.
  */
  [NotificationType.SHOW_CHANGED]: (l, p) => {
    const was = text(p, 'previousStartsAt')
      ? whenValue(l, { ...p, startsAt: p.previousStartsAt })
      : '';
    return panel(
      [t(l, 'emails.leads.SHOW_CHANGED')],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        ...(was
          ? [row(l, 'wasTime', was), row(l, 'nowTime', when(l, p))]
          : [row(l, 'newTime', when(l, p))]),
        row(l, 'reference', text(p, 'reference')),
      ),
    );
  },

  [NotificationType.REFUND_REQUESTED]: (l, p) =>
    panel(
      [
        t(
          l,
          p.showCancelled
            ? 'emails.leads.REFUND_REQUESTED.showCancelled'
            : 'emails.leads.REFUND_REQUESTED.main',
        ),
      ],
      rowsOf(row(l, 'reference', text(p, 'reference')), row(l, 'refundAmount', amount(l, p))),
      rowsOf(row(l, 'refundReference', text(p, 'refundId'))),
    ),

  [NotificationType.REFUND_COMPLETED]: (l, p) =>
    panel(
      [
        t(
          l,
          p.stage === 'processing'
            ? 'emails.leads.REFUND_COMPLETED.processing'
            : 'emails.leads.REFUND_COMPLETED.completed',
        ),
        // The refund that ended the booking says so: this is the buyer's one email about it.
        ...(p.bookingEnded === true ? [t(l, 'emails.leads.REFUND_COMPLETED.bookingEnded')] : []),
      ],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'reference', text(p, 'reference')),
        row(l, 'refundAmount', amount(l, p)),
      ),
      rowsOf(row(l, 'refundReference', text(p, 'refundId'))),
    ),

  /*
    The "when" row needs the venue's time zone, which this producer now sends. A message queued
    without one leaves the row out: a time with no zone is exactly the ambiguity the other
    messages were built to avoid.
  */
  [NotificationType.LATE_PAYMENT_UPDATE]: (l, p) => {
    const raw = text(p, 'stage');
    const stage =
      raw === 'REFUND_INITIATED' || raw === 'REFUND_COMPLETED' || raw === 'REFUND_DELAYED'
        ? raw
        : 'RECEIVED';
    const refundId = text(p, 'refundId');
    const hint =
      refundId && stage === 'REFUND_COMPLETED'
        ? 'traceHint'
        : refundId && stage === 'REFUND_DELAYED'
          ? 'quoteHint'
          : '';
    return panel(
      [
        t(l, `emails.leads.LATE_PAYMENT_UPDATE.${stage}`),
        ...(hint ? [t(l, `emails.leads.LATE_PAYMENT_UPDATE.${hint}`)] : []),
      ],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'when', text(p, 'timeZone') ? when(l, p) : ''),
        row(l, 'amount', amount(l, p)),
        row(l, 'refundReference', refundId),
      ),
    );
  },

  [NotificationType.TICKET_CHECKED_IN]: (l, p) =>
    panel(
      [t(l, 'emails.leads.TICKET_CHECKED_IN')],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'reference', text(p, 'reference')),
        row(l, 'ticketNumber', text(p, 'serial')),
      ),
    ),

  /*
    `ref` is the booking reference, but the first send falls back to the ticket's database id
    when a booking has no reference. An id is not a reference, so it is not shown as one.
  */
  [NotificationType.ATTENDEE_INVITED]: (l, p) => {
    const ref = text(p, 'ref');
    return panel(
      [t(l, 'emails.leads.ATTENDEE_INVITED')],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'reference', ref && ref !== text(p, 'ticketId') ? ref : ''),
      ),
    );
  },

  [NotificationType.ATTENDEE_ACCEPTED]: (l, p) =>
    panel(
      [t(l, 'emails.leads.ATTENDEE_ACCEPTED')],
      rowsOf(row(l, 'eventTitle', eventTitle(p)), row(l, 'attendee', text(p, 'attendee'))),
    ),

  [NotificationType.ATTENDEE_DECLINED]: (l, p) =>
    panel([t(l, 'emails.leads.ATTENDEE_DECLINED')], rowsOf(row(l, 'eventTitle', eventTitle(p)))),

  [NotificationType.SHARE_CREATED]: (l, p) =>
    panel(
      [
        t(l, 'emails.leads.SHARE_CREATED', {
          permission: sharePermission(l, text(p, 'permission')),
        }),
      ],
      rowsOf(row(l, 'eventTitle', eventTitle(p))),
    ),

  [NotificationType.ORGANIZATION_REGISTERED]: (l, p) =>
    panel(
      [t(l, 'emails.leads.ORGANIZATION_REGISTERED')],
      rowsOf(
        row(l, 'organizationName', text(p, 'organizationName')),
        row(l, 'contact', text(p, 'contactEmail')),
      ),
    ),

  [NotificationType.ORGANIZATION_APPROVED]: (l, p) =>
    panel(
      [t(l, 'emails.leads.ORGANIZATION_APPROVED')],
      rowsOf(row(l, 'organizationName', text(p, 'organizationName'))),
    ),

  [NotificationType.ORGANIZATION_CHANGES_REQUESTED]: (l, p) =>
    panel(
      [t(l, 'emails.leads.ORGANIZATION_CHANGES_REQUESTED')],
      rowsOf(
        row(l, 'organizationName', text(p, 'organizationName')),
        row(l, 'corrections', text(p, 'corrections')),
      ),
    ),

  [NotificationType.ORGANIZATION_REJECTED]: (l, p) =>
    panel(
      [t(l, 'emails.leads.ORGANIZATION_REJECTED')],
      rowsOf(
        row(l, 'organizationName', text(p, 'organizationName')),
        row(l, 'reason', text(p, 'reason')),
      ),
    ),

  /*
    Every fact a reviewer needs to decide whether to act: the event and organizer (both links
    to the admin console, see email-view), the dates at the venue, the status before and after,
    who did it and in what role, when, and their reason.
  */
  [NotificationType.EVENT_LIFECYCLE_CHANGED]: (l, p) => {
    const action = lifecycleActionOf(p);
    const at = (key: string) =>
      text(p, key) ? whenValue(l, { startsAt: p[key], timeZone: p.timeZone }) : '';
    const from = text(p, 'previousStatus');
    const to = text(p, 'newStatus');
    const status =
      from && to && from !== to
        ? `${eventStatusWords(l, from)} -> ${eventStatusWords(l, to)}`
        : to
          ? eventStatusWords(l, to)
          : '';
    return panel(
      [t(l, `emails.leads.EVENT_LIFECYCLE_CHANGED.${action}`)],
      rowsOf(
        // Our console's links, never a website the organizer typed (see EVENT_SUBMITTED).
        linked(row(l, 'eventTitle', eventTitle(p)), text(p, 'link')),
        linked(
          row(l, 'organizationName', text(p, 'organizationName')),
          text(p, 'organizationLink'),
        ),
        ...(action === 'RESCHEDULED'
          ? [row(l, 'wasTime', at('previousStartsAt')), row(l, 'nowTime', at('startsAt'))]
          : action === 'SHOW_CANCELLED'
            ? [row(l, 'show', at('startsAt'))]
            : [row(l, 'schedule', lifecycleSchedule(l, p))]),
        row(l, 'statusChange', status),
        row(l, 'actedBy', text(p, 'actorName') ? lifecycleActor(l, p) : ''),
        row(l, 'actedAt', at('occurredAt')),
        row(l, 'reason', text(p, 'reason')),
      ),
    );
  },

  [NotificationType.EVENT_APPROVED]: (l, p) =>
    panel([t(l, 'emails.leads.EVENT_APPROVED')], rowsOf(row(l, 'eventTitle', eventTitle(p)))),

  [NotificationType.EVENT_REJECTED]: (l, p) =>
    panel(
      [t(l, 'emails.leads.EVENT_REJECTED')],
      rowsOf(row(l, 'eventTitle', eventTitle(p)), row(l, 'reason', text(p, 'reason'))),
    ),

  [NotificationType.EVENT_NOT_SELLABLE]: (l, p) =>
    panel(
      [t(l, 'emails.leads.EVENT_NOT_SELLABLE')],
      rowsOf(row(l, 'eventTitle', eventTitle(p)), row(l, 'problem', text(p, 'reason'))),
    ),

  [NotificationType.EVENT_PAUSED_BY_ADMIN]: (l, p) =>
    panel(
      [t(l, 'emails.leads.EVENT_PAUSED_BY_ADMIN')],
      rowsOf(row(l, 'eventTitle', eventTitle(p)), row(l, 'reason', text(p, 'reason'))),
    ),

  [NotificationType.EVENT_CANCELLED_BY_ADMIN]: (l, p) =>
    panel(
      [t(l, 'emails.leads.EVENT_CANCELLED_BY_ADMIN')],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'when', text(p, 'date')),
        row(l, 'reason', text(p, 'reason')),
        row(
          l,
          'processingFee',
          t(
            l,
            text(p, 'costBearer') === 'PLATFORM'
              ? 'emails.EVENT_CANCELLED_BY_ADMIN.paidByETicketsGo'
              : 'emails.EVENT_CANCELLED_BY_ADMIN.paidByYou',
          ),
        ),
      ),
    ),

  [NotificationType.EVENT_RESUMED_BY_ADMIN]: (l, p) =>
    panel(
      [t(l, 'emails.leads.EVENT_RESUMED_BY_ADMIN')],
      rowsOf(row(l, 'eventTitle', eventTitle(p))),
    ),

  [NotificationType.PAYOUT_ACCOUNT_UPDATED]: (l, p) => {
    const change = text(p, 'change').toLowerCase();
    const kind = ['verified', 'rejected', 'confirmed', 'disputed'].includes(change)
      ? change
      : 'saved';
    return panel(
      [t(l, `emails.leads.PAYOUT_ACCOUNT_UPDATED.${kind}`)],
      rowsOf(
        row(l, 'bank', text(p, 'bankName')),
        row(l, 'accountEnding', text(p, 'accountLast4')),
        row(l, 'payoutCurrency', currencyLabel(l, text(p, 'currency'))),
        row(l, 'changed', kind === 'saved' ? changedFields(l, p) : ''),
        row(l, 'reason', text(p, 'reason')),
      ),
      rowsOf(row(l, 'version', text(p, 'version'))),
    );
  },

  [NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION]: (l, p) =>
    panel(
      [t(l, 'emails.leads.PAYOUT_ACCOUNT_AWAITING_VERIFICATION')],
      rowsOf(
        row(l, 'organizationName', text(p, 'organizationName')),
        row(l, 'bank', text(p, 'bankName')),
        row(l, 'accountEnding', text(p, 'accountLast4')),
        row(l, 'payoutCurrency', currencyLabel(l, text(p, 'currency'))),
        row(
          l,
          'changed',
          changedFields(l, p) || t(l, 'emails.PAYOUT_ACCOUNT_UPDATED.fields.initial'),
        ),
        row(l, 'enteredBy', text(p, 'savedByEmail')),
      ),
      rowsOf(row(l, 'version', text(p, 'version'))),
    ),

  [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL]: (l, p) => {
    const kind =
      (
        {
          EMERGENCY_ROLLBACK: 'rollback',
          POLICY_SUBMITTED: 'policySubmitted',
          POLICY_DEACTIVATION: 'policyDeactivation',
          POLICY_EMERGENCY_DEACTIVATED: 'policyEmergency',
        } as Record<string, string>
      )[text(p, 'kind')] ?? 'submitted';
    return panel(
      [t(l, `emails.leads.FEE_SCHEDULE_AWAITING_APPROVAL.${kind}`)],
      rowsOf(
        row(l, 'appliesTo', text(p, 'target')),
        row(l, 'currency', currencyLabel(l, text(p, 'currency'))),
        row(l, 'submittedBy', text(p, 'actorEmail')),
        row(l, 'note', text(p, 'note')),
      ),
      rowsOf(
        row(l, 'version', text(p, 'version')),
        row(l, 'restoredVersion', text(p, 'restoredVersion')),
      ),
    );
  },

  [NotificationType.FEE_SCHEDULE_DECIDED]: (l, p) => {
    const approved = text(p, 'decision') === 'APPROVED';
    const subject = text(p, 'subject');
    const key =
      subject === 'POLICY'
        ? approved
          ? 'policyApproved'
          : 'policyRejected'
        : subject === 'POLICY_DEACTIVATION'
          ? approved
            ? 'deactivationApproved'
            : 'deactivationRejected'
          : approved
            ? 'approved'
            : 'rejected';
    return panel(
      [t(l, `emails.leads.FEE_SCHEDULE_DECIDED.${key}`)],
      rowsOf(
        row(l, 'appliesTo', text(p, 'target')),
        row(l, 'currency', currencyLabel(l, text(p, 'currency'))),
        row(l, 'decidedBy', text(p, 'deciderEmail')),
        row(l, 'note', text(p, 'note')),
      ),
      rowsOf(row(l, 'version', text(p, 'version'))),
    );
  },

  [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: (l, p) =>
    panel(
      [
        t(l, 'emails.leads.ORGANIZER_DAILY_SALES_SUMMARY', {
          day: dateValue(l, text(p, 'day')),
        }),
      ],
      salesSummaryLines(l, p).map((line) => ({ label: line.eventTitle, value: line.detail })),
    ),

  [NotificationType.PAYOUT_READY]: (l, p) => {
    const count = Number(text(p, 'bookingCount')) || 0;
    return panel(
      [t(l, 'emails.leads.PAYOUT_READY')],
      rowsOf(
        row(l, 'amount', amount(l, p)),
        row(
          l,
          'bookings',
          count === 0
            ? ''
            : count === 1
              ? t(l, 'emails.PAYOUT_READY.oneBooking')
              : t(l, 'emails.PAYOUT_READY.manyBookings', { count }),
        ),
        row(l, 'events', text(p, 'eventTitles')),
      ),
    );
  },

  [NotificationType.PAYOUT_PAID]: (l, p) => {
    const external = text(p, 'methodCode') !== '' || text(p, 'method') !== '';
    const code = text(p, 'methodCode');
    const known = ['UPI', 'PHONEPE', 'NEFT', 'IMPS', 'RTGS', 'BANK_TRANSFER'];
    const method =
      code === 'OTHER'
        ? ''
        : known.includes(code)
          ? t(l, `emails.PAYOUT_PAID.methods.${code}`)
          : text(p, 'method');
    return panel(
      [t(l, external ? 'emails.leads.PAYOUT_PAID.external' : 'emails.leads.PAYOUT_PAID.bank')],
      rowsOf(
        row(l, 'amount', amount(l, p)),
        row(l, 'method', external ? method : ''),
        row(l, external ? 'paymentReference' : 'bankReference', text(p, 'reference')),
      ),
    );
  },

  [NotificationType.BILLING_PAYMENT_FAILED]: (l, p) => {
    const raw = text(p, 'stage');
    const stage = raw === 'GRACE' || raw === 'GRACE_ENDING' ? raw : 'PAST_DUE';
    return panel(
      [t(l, `emails.leads.BILLING_PAYMENT_FAILED.${stage}`)],
      rowsOf(
        row(l, 'plan', text(p, 'planName')),
        row(l, 'planEnds', stage === 'PAST_DUE' ? '' : dateValue(l, text(p, 'deadline'))),
      ),
    );
  },

  [NotificationType.TEAM_INVITATION]: (l, p) => {
    const days = Number(text(p, 'days')) || 0;
    return panel(
      [t(l, 'emails.leads.TEAM_INVITATION')],
      rowsOf(
        row(l, 'organization', text(p, 'organizationName')),
        row(l, 'role', roleName(text(p, 'role'))),
        row(l, 'invitedBy', text(p, 'inviterName')),
        row(l, 'expires', days > 0 ? t(l, 'emails.fragments.days', { count: days }) : ''),
      ),
    );
  },

  /* Amount only where the producer names the currency; see the builder. */
  [NotificationType.SETTLEMENT_RELEASED]: (l, p) =>
    panel(
      [t(l, 'emails.leads.SETTLEMENT_RELEASED')],
      rowsOf(
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'amount', text(p, 'currency') === '' ? '' : amount(l, p)),
      ),
    ),

  [NotificationType.TRANSFER_FAILED]: (l, p) => {
    const known = transferFailureReason(l, p).trim();
    return panel(
      [t(l, 'emails.leads.TRANSFER_FAILED')],
      rowsOf(
        row(l, 'organizationName', text(p, 'organizationName')),
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'settlementAmount', text(p, 'currency') === '' ? '' : amount(l, p)),
        row(l, 'why', known),
      ),
      // A code we have no words for is shown as the investigator's reference, not as prose.
      rowsOf(
        row(l, 'settlement', text(p, 'settlementId')),
        row(l, 'detail', known ? '' : text(p, 'error')),
      ),
    );
  },

  /*
    Staff only. Money, booking and event; the reason is the provider's own category. The payload
    carries nothing about the cardholder and none is shown.
  */
  [NotificationType.PAYMENT_DISPUTE_OPENED]: (l, p) => {
    const code = text(p, 'reason').toLowerCase();
    const known = /^[a-z_]+$/.test(code) && DISPUTE_REASONS.includes(code);
    return panel(
      [t(l, 'emails.leads.PAYMENT_DISPUTE_OPENED')],
      rowsOf(
        row(l, 'amount', text(p, 'currency') === '' ? '' : amount(l, p)),
        row(l, 'reference', text(p, 'reference')),
        row(l, 'eventTitle', eventTitle(p)),
        row(l, 'reason', known ? t(l, `emails.disputeReason.${code}`) : ''),
      ),
      rowsOf(row(l, 'dispute', text(p, 'disputeId'))),
    );
  },

  // The outcome, money, booking and event. Never anything about the cardholder.
  [NotificationType.PAYMENT_DISPUTE_CLOSED]: (l, p) => {
    const outcome = text(p, 'outcome');
    const known = (DISPUTE_OUTCOMES as readonly string[]).includes(outcome);
    return panel(
      [t(l, 'emails.leads.PAYMENT_DISPUTE_CLOSED')],
      rowsOf(
        row(l, 'outcome', known ? t(l, `emails.disputeOutcome.${outcome}`) : ''),
        row(l, 'amount', text(p, 'currency') === '' ? '' : amount(l, p)),
        row(l, 'reference', text(p, 'reference')),
        row(l, 'eventTitle', eventTitle(p)),
      ),
      rowsOf(row(l, 'dispute', text(p, 'disputeId'))),
    );
  },
};

/** The dispute outcomes with wording; anything else shows no outcome row rather than a code. */
const DISPUTE_OUTCOMES = ['WON', 'LOST', 'WARNING_CLOSED', 'CLOSED'] as const;

/** The panel for a type, or null where the type shows its sentence. */
export function emailPanel(type: NotificationType, locale: Locale, p: Payload): EmailPanel | null {
  const build = PANELS[type];
  return build ? build(locale, p) : null;
}
