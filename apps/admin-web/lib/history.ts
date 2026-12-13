import { zoneAbbrev } from '@eticketsgo/shared-types';
import { plainWords } from './words';

/**
 * One record's audit entries as sentences a support person can read out.
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * "An admin finds a customer's booking and sees what happened" ended, on QA, on a page that held
 * the booking's current state and nothing about how it got there: not when it was paid, not who
 * asked for the refund, not why a refund failed. All of that was already in the audit log, under
 * the booking's and the refund's ids, and nothing on either page read it. A failed refund said
 * "This refund is failed." - and the reason the provider gave sat one table away.
 *
 * Display only. The words describe recorded actions; they never decide anything.
 */
export interface HistoryEntry {
  /** The row's id, when the API sends it. Breaks ties between entries written in the same instant. */
  id?: string;
  action: string;
  createdAt: string;
  /** `role`, when the source knows it: the organizer role in the event's organization, or staff. */
  actor: { email: string; fullName: string; role?: string | null } | null;
  /** For a row about one date of an event: when that date starts. */
  session?: { startsAt: string } | null;
  metadata?: Record<string, unknown> | null;
}

/** How a history is read: the zone to show a date's times in (the venue's). */
export interface HistoryOptions {
  timeZone?: string | null;
}

export interface HistoryLine {
  when: string;
  /** What happened, in a sentence. */
  text: string;
  /** Who did it, or "System" for the platform itself. */
  who: string;
  /** Something the action recorded that a person needs (a reason, a provider reference). */
  detail: string | null;
  /** True for an entry that went wrong, so the page can colour it. */
  problem: boolean;
}

const SENTENCES: Record<string, string> = {
  CINEMA_LEGAL_TYPE_CHANGED: 'Legal type changed',
  BOOKING_CREATED: 'Booking started',
  BOOKING_CONFIRMED: 'Paid and confirmed. Tickets issued',
  BOOKING_CANCELLED: 'Booking cancelled',
  BOOKING_TICKETS_PRINTED: 'Tickets printed',
  FREE_TICKETS_CANCELLED: 'Free tickets cancelled',
  REFUND_REQUESTED: 'Refund asked for',
  REFUND_PROCESSING: 'Refund approved and sent to the payment provider',
  REFUND_COMPLETED: 'Refund paid back',
  REFUND_REJECTED: 'Refund turned down',
  REFUND_FAILED: 'The payment provider refused the refund. No tickets were cancelled',
  REFUND_FAILED_AT_PROVIDER:
    'The payment provider accepted the refund, then reported it failed. The tickets were already cancelled',
  REFUND_TICKETS_NOT_LIVE:
    'Refund stopped: some of its tickets had already been refunded or cancelled. Nothing was paid out',
  REFUND_RETRY_STARTED: 'Sent to the payment provider again',
  REFUND_RETRY_REFUSED: 'Try again was refused, so nothing was sent',
  REFUND_PROVIDER_LOOKUP:
    'The payment provider did not answer, so it was asked for the refunds it holds',
  REFUND_NEEDS_MANUAL_REVIEW:
    'Held for a manual check: the provider could not confirm whether it made this refund',
  CAMPAIGN_CREATED: 'Campaign created',
  CAMPAIGN_SCHEDULED: 'Scheduled to send',
  CAMPAIGN_RESCHEDULED: 'Schedule changed',
  CAMPAIGN_UNSCHEDULED: 'Schedule cancelled, back to a draft',
  CAMPAIGN_SEND_CONFIRMED: 'The organizer confirmed the send',
  CAMPAIGN_TEST_SENT: 'Test email sent',
  CAMPAIGN_PAUSED: 'Paused by the organizer',
  CAMPAIGN_RESUMED: 'Resumed by the organizer',
  CAMPAIGN_CANCELLED: 'Campaign cancelled',
  CAMPAIGN_PAUSED_BY_ADMIN: 'Paused by ETicketsGo staff',
  CAMPAIGN_RELEASED_BY_ADMIN: 'Staff pause lifted',
  CAMPAIGN_PAUSED_BY_SYSTEM: 'Paused automatically',
  /*
    An event's life, start to end. These read as a code before ("Event edited while paused",
    "Event resume sent for review"), and the reason under them as the code itself
    ("Reason: EDITED_WHILE_PAUSED").
  */
  EVENT_CREATED: 'Event created as a draft',
  EVENT_DUPLICATED: 'Event created as a copy of another event',
  EVENT_SUBMITTED_FOR_REVIEW: 'Sent for review',
  EVENT_AUTO_APPROVED: 'Published without review (the organizer is trusted to publish)',
  EVENT_APPROVED: 'Approved by the platform team',
  EVENT_REJECTED: 'Turned down by the platform team',
  EVENT_PUBLISHED: 'Published',
  EVENT_PAUSED: 'Paused by the organizer. Sales stopped',
  EVENT_AUTO_PAUSED: 'Paused automatically. Sales stopped',
  EVENT_EDITED_WHILE_PAUSED: 'Details a reviewer checks were changed while paused',
  EVENT_RESUME_SENT_FOR_REVIEW:
    'Organizer resumed it. Sent back for review before it can sell again',
  EVENT_RESUMED: 'Resumed by the organizer. Back on sale',
  EVENT_STATUS_CHANGED: 'Status changed by the platform team',
  EVENT_CANCELLED: 'Event cancelled',
  EVENT_COMPLETED: 'Event over. Its last show has ended',
  EVENT_DELETED: 'Event deleted. It was a draft nobody had reviewed',
  EVENT_ARCHIVED:
    "Deleted, so archived instead: hidden from buyers and the organizer's list, kept here",
  // The super admin's test-event tool.
  EVENT_TEST_MARKED: 'Marked as a test event',
  EVENT_TEST_UNMARKED: 'No longer marked as a test event',
  EVENT_TEST_ARCHIVED: 'Test event archived: hidden from operations, kept in finance',
  EVENT_TEST_DELETED: 'Test event deleted for good. A full copy is kept in the audit log',
  // Done to one of the event's dates. The line names the date.
  SHOW_CANCELLED: 'A date was cancelled',
  SESSION_RETIMED: 'A date was moved',
  SHOW_RESCHEDULED: 'A show was moved',
  SHOW_SALES_PAUSED: 'Sales paused for one date',
  SHOW_SALES_REOPENED: 'Sales reopened for one date',
  SHOW_REPRICED: 'Prices changed for one date',
  SESSION_STANDING_SPACE_SET: 'Standing area changed for one date',
  EVENT_IMAGE_ADDED: 'Image added',
  EVENT_IMAGE_REMOVED: 'Image removed',
  EVENT_IMAGES_REORDERED: 'Images put in a new order',
  EVENT_IMAGE_FOCAL_POINT_SET: 'Image focus point moved',
  EVENT_SALES_WINDOW_CHANGED:
    'Selling after the start was turned on or off, or its stop time changed',
};

/**
 * Reasons an action records as a code, in words.
 *
 * Only codes the platform writes itself. A reason a person typed ("Venue licence query") is
 * shown as they typed it. A code missing here is still read out in lower case, never raw.
 */
const REASON_WORDS: Record<string, string> = {
  EDITED_WHILE_PAUSED: 'Details a reviewer checks were changed while the event was paused',
  LAST_SESSION_ENDED: 'Its last show has ended',
  RESUME_AFTER_EDIT: 'Resumed after an edit',
  DELETE: 'The organizer asked to delete it',
};

/** Roles as a person says them, after the actor's name. */
const ROLE_WORDS: Record<string, string> = {
  ORGANIZER_OWNER: 'organizer owner',
  ORGANIZER_MANAGER: 'organizer manager',
  CHECKIN_STAFF: 'check-in staff',
  ADMIN: 'platform team',
  SUPER_ADMIN: 'platform team',
};

/** Actions whose metadata records the event status before (`from`) and after (`status`). */
const STATUS_MOVES = new Set([
  'EVENT_STATUS_CHANGED',
  'EVENT_ARCHIVED',
  'EVENT_CANCELLED',
  'EVENT_TEST_ARCHIVED',
]);

/** "29 Sept 2026, 9:00 pm IST": an instant in the venue's zone, or UTC when it is not known. */
function atVenue(iso: unknown, timeZone?: string | null): string | null {
  if (typeof iso !== 'string' || !iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const opts: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  };
  const zone = timeZone || 'UTC';
  try {
    return `${at.toLocaleString('en-IN', { ...opts, timeZone: zone })} ${zoneAbbrev(at, zone)}`;
  } catch {
    return `${at.toLocaleString('en-IN', { ...opts, timeZone: 'UTC' })} UTC`;
  }
}

/** Event fields as an organizer knows them, for "what was changed". */
const FIELD_WORDS: Record<string, string> = {
  title: 'title',
  description: 'description',
  category: 'category',
  venueId: 'venue',
  feeMode: 'who pays the fees',
  isFree: 'free or paid',
  refundPolicy: 'refund policy',
  refundsEnabled: 'refunds on or off',
  refundCutoffHours: 'refund cut-off',
  typeLabel: 'event type',
  ageLimit: 'age limit',
  termsAndConditions: 'terms and conditions',
  artists: 'artists',
  taxCategory: 'tax category',
};

/** A stored status in a sentence: "Published", "Under review". */
function statusWords(value: string): string {
  return value === 'UNDER_REVIEW' ? 'Under review' : plainWords(value);
}

/** A platform code becomes words; a person's own text is left as written. */
function reasonWords(value: string): string {
  if (REASON_WORDS[value]) return REASON_WORDS[value];
  return /^[A-Z0-9_]+$/.test(value) ? plainWords(value) : value;
}

/** What the provider's list of the payment's refunds showed, for REFUND_PROVIDER_LOOKUP. */
const LOOKUP_RESULT: Record<string, string> = {
  FOUND: 'The provider has this refund',
  REFUSED: 'The provider has this refund, refused',
  NONE: 'The provider shows no refund for it',
  UNMATCHED: 'The provider shows a refund that cannot be matched to this one',
  NOT_PAID: 'The provider holds no payment for it: nothing was paid, so nothing can be refunded',
  UNAVAILABLE: 'The provider could not be asked',
};

/** A retry's result, by what the provider answered. */
const RETRY_RESULT: Record<string, string> = {
  COMPLETED: 'Tried again: the refund was paid back',
  PROCESSING: 'Tried again: the provider accepted it and is paying it',
  FAILED: 'Tried again: the payment provider refused it',
  NEEDS_REVIEW:
    'Tried again: the payment provider did not answer, and asking it did not settle it. It needs a manual check',
  ERROR: 'Tried again: the payment provider did not answer, so it may or may not have paid',
};

const PROBLEMS = new Set([
  'CAMPAIGN_PAUSED_BY_SYSTEM',
  'REFUND_FAILED',
  'REFUND_FAILED_AT_PROVIDER',
  'REFUND_TICKETS_NOT_LIVE',
  'REFUND_RETRY_REFUSED',
  'REFUND_NEEDS_MANUAL_REVIEW',
]);

/** Where a request came from, for REFUND_REQUESTED's `via`. */
const VIA: Record<string, string> = {
  ACCOUNT: 'from their account',
  GUEST: 'from the emailed link',
  ORGANIZER: 'by the organizer',
  ADMIN: 'by the platform team',
};

/** The kind of review a submission asked for (written since the change review panel). */
const REVIEW_KIND: Record<string, string> = {
  NEW: 'A new event',
  CHANGES: 'Changes to an approved event',
  RESUME: 'Paused, asking to go back on sale',
  RESUME_WITH_CHANGES: 'Changed while paused, asking to go back on sale',
};

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function historyLine(entry: HistoryEntry, options: HistoryOptions = {}): HistoryLine {
  const m = entry.metadata ?? {};
  const details: string[] = [];
  // A date moved: from when to when, at the venue.
  const fromAt = atVenue(
    (m.from as { startsAt?: unknown } | undefined)?.startsAt,
    options.timeZone,
  );
  const toAt = atVenue((m.to as { startsAt?: unknown } | undefined)?.startsAt, options.timeZone);
  if (fromAt && toAt) details.push(`From ${fromAt} to ${toAt}`);
  // Something else done to one date: which date.
  else if (entry.session?.startsAt) {
    const when = atVenue(entry.session.startsAt, options.timeZone);
    if (when) details.push(`The date on ${when}`);
  }
  // A before -> after an action wrote in words (a cinema's legal type), read out as written.
  const change = text(m.change);
  if (change) details.push(change);
  // What the provider's lookup showed comes before the reason it gives.
  const lookup = entry.action === 'REFUND_PROVIDER_LOOKUP' ? text(m.result) : null;
  if (lookup && LOOKUP_RESULT[lookup]) details.push(LOOKUP_RESULT[lookup]);
  // An event status change by the platform team says from what to what.
  const from = text(m.from);
  const to = text(m.status) ?? (entry.action === 'EVENT_CANCELLED' ? 'CANCELLED' : null);
  if (STATUS_MOVES.has(entry.action) && to)
    details.push(from ? `${statusWords(from)} -> ${statusWords(to)}` : `Now ${statusWords(to)}`);
  // What a submission asked a reviewer for: a new event, changes, or going back on sale.
  const kind = entry.action === 'EVENT_SUBMITTED_FOR_REVIEW' ? text(m.reviewKind) : null;
  if (kind && REVIEW_KIND[kind]) details.push(REVIEW_KIND[kind]);
  // Which reviewed details an edit while paused changed.
  if (entry.action === 'EVENT_EDITED_WHILE_PAUSED' && Array.isArray(m.fields)) {
    const fields = m.fields
      .filter((f): f is string => typeof f === 'string')
      .map((f) => FIELD_WORDS[f] ?? plainWords(f));
    if (fields.length) details.push(`Changed: ${fields.join(', ')}`);
  }
  /*
    A reason the sentence already says is not said twice. "Event over. Its last show has ended"
    was followed by "Reason: Its last show has ended" on every completed event.
  */
  const reason = text(m.reason) ?? text(m.note);
  const sentence = SENTENCES[entry.action] ?? '';
  if (reason && !sentence.toLowerCase().includes(reasonWords(reason).toLowerCase()))
    details.push(`Reason: ${reasonWords(reason)}`);
  const via = text(m.via);
  if (via && VIA[via]) details.push(`Asked ${VIA[via]}`);
  else if (via && REASON_WORDS[via]) details.push(REASON_WORDS[via]);
  const providerRef = text(m.providerRef);
  if (providerRef) details.push(`Provider reference ${providerRef}`);
  if (entry.action === 'REFUND_RETRY_STARTED' && m.confirmedNoProviderRefund === true)
    details.push('Checked the provider dashboard first: no refund there');
  const message = entry.action === 'REFUND_RETRY_RESULT' ? text(m.message) : null;
  if (message) details.push(`Provider said: ${message}`);
  const outcome = entry.action === 'REFUND_RETRY_RESULT' ? text(m.outcome) : null;
  return {
    when: entry.createdAt,
    text: (outcome && RETRY_RESULT[outcome]) ?? SENTENCES[entry.action] ?? plainWords(entry.action),
    who: whoDidIt(entry.actor),
    detail: details.length ? details.join('. ') : null,
    problem:
      PROBLEMS.has(entry.action) ||
      outcome === 'FAILED' ||
      outcome === 'ERROR' ||
      outcome === 'NEEDS_REVIEW',
  };
}

/** "Lakshmi (organizer owner)", or "System" for the platform itself. */
function whoDidIt(actor: HistoryEntry['actor']): string {
  if (!actor) return 'System';
  const name = actor.fullName || actor.email;
  const role = actor.role ? ROLE_WORDS[actor.role] : null;
  return role ? `${name} (${role})` : name;
}

/*
  Access checks, not events. Opening a booking in this console records that an admin read it
  (PLATFORM_ORGANIZER_ACCESS_*), so the history of every booking filled up with "access allowed"
  lines - one more each time somebody looked. Who read what stays in the audit log itself.
*/
const NOT_HISTORY = /^PLATFORM_ORGANIZER_ACCESS_/;

/**
 * How close together repeated focus point moves on one image must be to read as one line.
 *
 * Moving the focus point is several clicks in a row, each saved. Each is a real change and its
 * row is kept in the audit log, but the timeline showed four "focal point set" lines under the
 * same minute, which read as one action recorded four times. On the timeline they are one line
 * that says how many moves it was.
 */
const FOCUS_RUN_MS = 2 * 60 * 1000;

/** Oldest first: a history is read in the order it happened. */
export function historyLines(entries: HistoryEntry[], options: HistoryOptions = {}): HistoryLine[] {
  const ordered = entries
    .filter((e) => !NOT_HISTORY.test(e.action))
    .map((e, i) => ({ e, i }))
    /*
      Ties in time (two rows written in the same millisecond) keep a fixed order: by id when the
      rows carry one, otherwise the reverse of the order the API sent (newest first).
    */
    .sort(
      (a, b) =>
        a.e.createdAt.localeCompare(b.e.createdAt) ||
        (a.e.id && b.e.id ? a.e.id.localeCompare(b.e.id) : b.i - a.i),
    )
    .map(({ e }) => e);

  const lines: HistoryLine[] = [];
  let run: { entry: HistoryEntry; count: number } | null = null;
  const flush = () => {
    if (!run) return;
    const line = historyLine(run.entry, options);
    if (run.count > 1) {
      line.text = `Image focus point moved ${run.count} times`;
      line.detail = 'The last position is the one kept';
    }
    lines.push(line);
    run = null;
  };
  for (const e of ordered) {
    if (e.action === 'EVENT_IMAGE_FOCAL_POINT_SET') {
      const image = text(e.metadata?.imageId);
      const who = e.actor?.email ?? null;
      if (
        run &&
        text(run.entry.metadata?.imageId) === image &&
        (run.entry.actor?.email ?? null) === who &&
        Date.parse(e.createdAt) - Date.parse(run.entry.createdAt) <= FOCUS_RUN_MS
      ) {
        run = { entry: e, count: run.count + 1 };
        continue;
      }
      flush();
      run = { entry: e, count: 1 };
      continue;
    }
    flush();
    lines.push(historyLine(e, options));
  }
  flush();
  return lines;
}

/**
 * What to do about a refund that did not go through, from what its history says went wrong.
 *
 * A FAILED refund is a dead end in the console: nothing can approve it again. So the page says
 * what the failure means for the customer and who has to act, rather than "This refund is failed."
 */
export function failedRefundAdvice(
  entries: HistoryEntry[],
  // Set when the refund is held for a manual check (`Refund.manualReviewReason`).
  manualReviewReason?: string | null,
  // What the provider said when the retry check asked it (`providerLookup.kind`), if it has.
  lookupKind?: string | null,
): {
  cause: string;
  steps: string[];
} {
  const actions = new Set(entries.map((e) => e.action));
  /*
    The provider was asked and holds no payment at all. Every other branch below ends in "try
    the refund again"; here there is no money to send, and what is wrong is the booking: it was
    confirmed without being paid (QA's mock-settled ETG-IND-2026-000013/14/15).
  */
  if (lookupKind === 'NOT_PAID') {
    return {
      cause:
        'Nothing was paid on this order at the payment provider, so there is nothing to refund. No money moved.',
      steps: [
        'Open the booking and check how it was confirmed. A booking confirmed without a payment was never paid.',
        'If it is test data, cancel the booking as unpaid. Do not refund it.',
        'Do not try the refund again, and do not send money from the provider dashboard.',
      ],
    };
  }
  /*
    The case nothing automatic may settle: a call lost its answer and the provider could not be
    asked. First, because the money may already be with the customer.
  */
  if (manualReviewReason) {
    return {
      cause:
        'The payment provider did not answer, and it could not be asked whether it made this refund. The money may already be with the customer. Nothing is sent again automatically.',
      steps: [
        "Look the payment up in the provider's dashboard with the payment reference below.",
        'If a refund is there, do not send it again. Try the refund again asks the provider first, and records that refund once the provider can be asked.',
        'If there is no refund there, use Try the refund again below and confirm what you checked.',
      ],
    };
  }
  // The worst case first: the customer has lost their tickets and has not had their money.
  if (actions.has('REFUND_FAILED_AT_PROVIDER')) {
    return {
      cause:
        'The payment provider accepted it and later reported that it failed. The tickets were cancelled when it was accepted, so the customer has neither their tickets nor their money.',
      steps: [
        "Look the refund up in the provider's dashboard with the provider reference below to see why it failed.",
        'Once the cause is fixed, use Try the refund again below. Only the money is sent again; the tickets stay cancelled.',
        'Tell the customer what happened and when to expect the money.',
      ],
    };
  }
  if (actions.has('REFUND_TICKETS_NOT_LIVE')) {
    return {
      cause:
        'Its tickets had already gone back through another refund or a cancellation, so nothing was paid out. The customer is not owed this amount twice.',
      steps: [
        'Open the booking and check the other refund on it was paid.',
        'If it was, tell the customer that refund is the one coming to them.',
      ],
    };
  }
  if (actions.has('REFUND_FAILED')) {
    return {
      cause:
        'The payment provider refused it. No money moved and no tickets were cancelled - the customer still holds their tickets.',
      steps: [
        "Look the payment up in the provider's dashboard with the payment reference below to see why it was refused.",
        'Once the cause is fixed, use Try the refund again below.',
        'Tell the customer what is happening with their money.',
      ],
    };
  }
  return {
    cause:
      'The call to the payment provider did not finish, and no reason was recorded. Assume no money moved until the provider says otherwise.',
    steps: [
      "Look the payment up in the provider's dashboard with the payment reference below: if a refund is there, it did go through. Do not try again.",
      'If there is no refund there, use Try the refund again below and confirm what you checked.',
    ],
  };
}
