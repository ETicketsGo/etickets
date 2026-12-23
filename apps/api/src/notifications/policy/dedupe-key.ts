import { createHash } from 'node:crypto';
import { NotificationType } from '@eticketsgo/shared-types';
import type { ChannelKey } from '../channels/notification-channel.interface';

/**
 * The identity of a notification INTENT, so the same one cannot be sent twice.
 *
 * ── WHY A DATABASE KEY AND NOT A CACHE ─────────────────────────────────────────────
 * The things that cause a duplicate all outlive a process: a BullMQ job retried after a
 * timeout, a worker restarted mid-batch, two workers claiming the same row, an outbox event
 * redelivered because at-least-once is the only delivery guarantee anybody offers. A set in
 * memory is empty after every deploy, and there are two API instances behind the load
 * balancer anyway. The unique index is the only thing that is true for all of them at once.
 *
 * ── WHY IT IS OPT-IN PER TYPE, NOT AUTOMATIC ───────────────────────────────────────
 * Suppressing a duplicate and suppressing a legitimate second message look identical from
 * inside the notification service. Two show reminders for the same show are both wanted. A
 * cancellation after a schedule-change notice is a different fact about the same booking. So
 * a type earns a key only by appearing in the table below, with the payload fields that make
 * one occurrence distinct from the next spelled out. Everything else gets a null key, and
 * Postgres allows any number of nulls in a unique index — so the default is exactly the
 * behaviour the platform has today.
 *
 * ── WHY THE CHANNEL IS PART OF THE KEY ─────────────────────────────────────────────
 * One intent becomes one row per channel. The email and the WhatsApp message about the same
 * confirmed booking are not duplicates of each other; a second email is.
 */

/**
 * Payload fields that identify the subject of each dedupable type. ALL of them must be
 * present and non-empty, or no key is derived — a partly-identified subject is exactly how
 * two different messages end up sharing a key.
 */
const DEDUPE_SUBJECT: Partial<Record<NotificationType, readonly string[]>> = {
  // One booking is confirmed once. A second BOOKING_CONFIRMED for the same booking is a
  // redelivery, not news.
  [NotificationType.BOOKING_CONFIRMED]: ['bookingId'],
  // Likewise cancelled once — the state is terminal.
  [NotificationType.BOOKING_CANCELLED]: ['bookingId'],
  // A show is called off once, and each affected booking is told about it once.
  [NotificationType.SHOW_CANCELLED]: ['bookingId'],
  // Refunds are NOT one-per-booking: a booking can be refunded in parts, and two partial
  // refunds of the same amount are two real refunds. The refund's own id is what separates
  // them, which is why it is required rather than falling back to the booking.
  [NotificationType.REFUND_COMPLETED]: ['refundId'],
  // And likewise for the request that preceded it: one refund is asked for once, and a
  // redelivered enqueue is not a second request. Keyed on the refund's own id for the same
  // reason — two partial requests of the same amount on one booking are two real requests.
  [NotificationType.REFUND_REQUESTED]: ['refundId'],
  // A payout is released once per settlement.
  [NotificationType.SETTLEMENT_RELEASED]: ['settlementId'],
  /*
    A dispute is opened once per stage. The provider sends several "open" webhooks for one
    chargeback (created, updated, funds withdrawn, evidence submitted) and each used to page
    finance again; an inquiry that becomes a real chargeback is a new stage, and is told.
  */
  [NotificationType.PAYMENT_DISPUTE_OPENED]: ['disputeId', 'stage'],
  // Closed once per outcome: a redelivered "lost" is not news, a later reversal to "won" is.
  [NotificationType.PAYMENT_DISPUTE_CLOSED]: ['disputeId', 'outcome', 'previousStatus'],
  /*
    Keyed on the booking AND the time it moved TO, not on the show alone. A show can be
    rescheduled twice, and the second move is news; keyed on the show, the customer would be
    told about the first change and never about the one that actually applies to them.
  */
  [NotificationType.SHOW_CHANGED]: ['bookingId', 'startsAt'],
  /*
    The event AND what is wrong with it.

    Not the event alone: a listing whose seat classes are unmapped, later fixed, and later
    priced above a ceiling has had two different faults, and the second deserves to be
    reported. Not the whole message either -- the reason text names prices and dates, so a
    fault that persists across an edit elsewhere would keep re-notifying about itself.
  */
  [NotificationType.EVENT_NOT_SELLABLE]: ['eventId', 'blockerCodes'],

  // One notice per saved version: a retried request must not page every verifier twice, and a
  // new save is a new version, so it is a new thing to check and is sent.
  [NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION]: ['accountId', 'version'],
  // One message per decision row: a resubmission after a rejection is news, a redelivery is not.
  [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL]: ['decisionId'],
  [NotificationType.FEE_SCHEDULE_DECIDED]: ['decisionId'],
  // One "How was it?" per person and event; the recipient is already part of the key.
  [NotificationType.FEEDBACK_REQUEST]: ['eventId'],
  // One admin message per send; the id is minted once, so a retried request is not a second email.
  [NotificationType.ADMIN_MESSAGE]: ['messageId'],
  // One summary per organization and day; the recipient is already part of the key.
  [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: ['organizationId', 'day'],
  // One follower push per person and announcement; a rerun of the send writes nothing twice.
  [NotificationType.ORGANIZER_ANNOUNCEMENT]: ['announcementId'],

  // Dunning: once per subscription, stage and period. The billing sweep asks every tick; the
  // key is what makes "every tick" one email per stage instead of one every fifteen minutes.
  [NotificationType.BILLING_PAYMENT_FAILED]: ['subscriptionId', 'stage', 'periodEnd'],

  /*
    Deliberately absent, and each for a reason:
      EVENT_REMINDER   — a show may be reminded about more than once, by design.
      SHARE_VIEWED     — every view is its own fact.
      PASSWORD_*       — a second reset request is a second request, and suppressing it
                         would lock somebody out of their own account.
      ATTENDEE_*       — an invite can legitimately be re-sent to the same person.
      GUEST_BOOKING_ACCESS
                       — for the same reason as PASSWORD_*, and one worse. Re-issuing a guest
                         link DELETES the previous one, so a suppressed second email would
                         leave the customer with a link that has just stopped working and no
                         replacement — and no account to fall back on.
  */
};

export interface DedupeContext {
  type: NotificationType;
  channel: ChannelKey;
  /** The addressee: the user id when there is an account, else the email. */
  recipientRef: string;
  payload: Record<string, unknown>;
  /** A caller-supplied intent id, which overrides derivation when present. */
  explicitIntent?: string | null;
}

/**
 * Derive the durable dedupe key, or null when this notification is not one that may be
 * suppressed. Null means "send it" — never "we could not work it out, so drop it".
 */
export function dedupeKeyFor(ctx: DedupeContext): string | null {
  const subject = ctx.explicitIntent?.trim() || derivedSubject(ctx.type, ctx.payload);
  if (!subject) return null;
  /*
    Hashed rather than concatenated: an email address is part of the identity and this column
    is read by anyone with database access, in logs and in support tooling. A key does not
    need to be readable to be unique, and the parts of it that would be readable are the
    parts that should not be.
  */
  return createHash('sha256')
    .update([ctx.type, ctx.channel, ctx.recipientRef, subject].join(' '))
    .digest('hex');
}

function derivedSubject(type: NotificationType, payload: Record<string, unknown>): string | null {
  const fields = DEDUPE_SUBJECT[type];
  if (!fields) return null;
  const parts: string[] = [];
  for (const field of fields) {
    const value = payload?.[field];
    if (typeof value !== 'string' || value.length === 0) return null;
    parts.push(`${field}=${value}`);
  }
  return parts.join('|');
}

/**
 * The same identity, WITHOUT the channel.
 *
 * ── WHY BOTH KEYS EXIST ────────────────────────────────────────────────────────────
 * `dedupeKeyFor` includes the channel because the email and the WhatsApp message about one
 * confirmed booking are not duplicates of each other -- and that is exactly what makes it
 * unable to answer the other question a fallback has to ask: "did ANY of the preferred
 * channels get through". This one groups the siblings; that one separates them.
 *
 * Null for types with no derivable subject, so grouping simply does not apply to them.
 */
export function intentKeyFor(ctx: Omit<DedupeContext, 'channel'>): string | null {
  const subject = ctx.explicitIntent?.trim() || derivedSubject(ctx.type, ctx.payload);
  if (!subject) return null;
  return createHash('sha256').update([ctx.type, ctx.recipientRef, subject].join(' ')).digest('hex');
}

/** Whether a type is subject to duplicate suppression at all (for tests and diagnostics). */
export function isDedupable(type: NotificationType): boolean {
  return DEDUPE_SUBJECT[type] !== undefined;
}
