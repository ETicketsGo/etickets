import { NotificationType } from '@eticketsgo/shared-types';

/**
 * Whether a message is something the customer ASKED FOR by transacting, or something the
 * platform wants to send them.
 *
 * ── WHY THIS IS A HARD DISTINCTION AND NOT A PREFERENCE FLAG ───────────────────────
 * Several regimes treat the two categories completely differently, and Canada's
 * anti-spam law is the strictest of the markets in play: a commercial electronic message
 * needs consent that can be produced on demand, while a message about a transaction the
 * person already entered into does not. India's DPDP framework draws a comparable line
 * around purpose.
 *
 * The consequence for engineering is concrete and cuts both ways:
 *
 *   - A TRANSACTIONAL message must go out even if the person has opted out of everything.
 *     Suppressing a ticket, a refund confirmation or a cancellation because somebody
 *     unticked a marketing box is a product failure that looks like a legal precaution.
 *   - A MARKETING message must NOT go out without a recorded, provable consent. Not
 *     "no objection on file" — an affirmative record with a timestamp and a source.
 *
 * A single boolean preference cannot express that, because it makes both categories
 * suppressible and both categories sendable. So the class is a property of the message
 * TYPE, decided here, in one place, and the send path enforces it.
 *
 * ── WHY THE MAP IS EXHAUSTIVE ──────────────────────────────────────────────────────
 * `Record<NotificationType, MessageClass>` means adding a notification type will not
 * compile until somebody classifies it. That is deliberate: the failure we are guarding
 * against is a promotional message added later that inherits a transactional default and
 * is sent to people who never consented. Making it a compile error puts the decision in
 * front of the person adding the type, at the moment they add it.
 */
export type MessageClass = 'TRANSACTIONAL' | 'MARKETING';

export const MESSAGE_CLASS: Record<NotificationType, MessageClass> = {
  /*
    Account security. Transactional in the strongest sense there is: suppressing a password
    reset because somebody unticked a marketing box would lock them out of their own account,
    and a "your password changed" notice is the only warning a person gets that somebody else
    may have taken it.
  */
  [NotificationType.PASSWORD_RESET_REQUESTED]: 'TRANSACTIONAL',
  [NotificationType.PASSWORD_CHANGED]: 'TRANSACTIONAL',
  [NotificationType.EMAIL_VERIFICATION_CODE]: 'TRANSACTIONAL',
  // Somebody asked this address to join their team. A marketing opt-out must never swallow it.
  [NotificationType.TEAM_INVITATION]: 'TRANSACTIONAL',

  // ── The customer's own transaction ──────────────────────────────────────────────
  [NotificationType.BOOKING_CONFIRMED]: 'TRANSACTIONAL',
  [NotificationType.PAYMENT_FAILED]: 'TRANSACTIONAL',
  // About the buyer's own money: never marketing, never suppressible by a preference.
  [NotificationType.LATE_PAYMENT_UPDATE]: 'TRANSACTIONAL',
  [NotificationType.BOOKING_CANCELLED]: 'TRANSACTIONAL',
  [NotificationType.SHOW_CANCELLED]: 'TRANSACTIONAL',
  [NotificationType.REFUND_COMPLETED]: 'TRANSACTIONAL',
  /*
    A refund asked for on somebody's booking. Transactional in the same sense a "your password
    changed" notice is: it may be the only warning the buyer gets that somebody else acted on
    something of theirs, and a marketing preference must never be able to suppress that.
  */
  [NotificationType.REFUND_REQUESTED]: 'TRANSACTIONAL',
  [NotificationType.TICKET_CHECKED_IN]: 'TRANSACTIONAL',
  [NotificationType.TICKET_TRANSFERRED]: 'TRANSACTIONAL',

  /*
    A guest asking for the booking they paid for. Transactional for the same reason a password
    reset is: it is the only route back to something the person already owns, and suppressing
    it over a marketing preference would leave somebody who paid unable to reach their ticket.
  */
  [NotificationType.GUEST_BOOKING_ACCESS]: 'TRANSACTIONAL',

  /*
    A reminder about an event you hold a ticket for is transactional: it concerns a
    transaction already entered into and carries information you need in order to use what
    you paid for. It stops being transactional the moment it carries anything promotional —
    "and here are three other shows you might like" — which is exactly why the class lives
    with the type rather than being decided per message at the call site.
  */
  [NotificationType.EVENT_REMINDER]: 'TRANSACTIONAL',

  // ── Something another person did that involves this person's ticket ─────────────
  [NotificationType.ATTENDEE_INVITED]: 'TRANSACTIONAL',
  [NotificationType.ATTENDEE_ACCEPTED]: 'TRANSACTIONAL',
  [NotificationType.ATTENDEE_DECLINED]: 'TRANSACTIONAL',
  [NotificationType.SHARE_CREATED]: 'TRANSACTIONAL',
  [NotificationType.SHARE_VIEWED]: 'TRANSACTIONAL',
  [NotificationType.SHARE_REVOKED]: 'TRANSACTIONAL',

  /*
    Onboarding and approval lifecycle (added with the notification work in #51).

    All six are transactional, and the reasoning is the same for each: every one concerns an
    action the recipient either took themselves or must now act on. An organizer being told
    their application was approved is being told the outcome of something they submitted; an
    admin being told a new organizer registered is being handed a queue item. None of them
    promotes anything, and none may be suppressed by a marketing preference — an approval
    notice that never arrives leaves somebody waiting on a decision that was already made.
  */
  [NotificationType.ORGANIZATION_REGISTERED]: 'TRANSACTIONAL',
  [NotificationType.ORGANIZATION_APPROVED]: 'TRANSACTIONAL',
  [NotificationType.ORGANIZATION_REJECTED]: 'TRANSACTIONAL',
  [NotificationType.ORGANIZATION_CHANGES_REQUESTED]: 'TRANSACTIONAL',
  [NotificationType.EVENT_SUBMITTED]: 'TRANSACTIONAL',
  // A queue item for the platform team: an event they reviewed was cancelled, archived, paused or moved.
  [NotificationType.EVENT_LIFECYCLE_CHANGED]: 'TRANSACTIONAL',
  [NotificationType.EVENT_APPROVED]: 'TRANSACTIONAL',
  // Their own listing is losing them sales. Not marketing, and not optional.
  [NotificationType.EVENT_NOT_SELLABLE]: 'TRANSACTIONAL',
  [NotificationType.EVENT_REJECTED]: 'TRANSACTIONAL',
  // The platform stopped (or restarted) their sales. About their own listing, never optional.
  [NotificationType.EVENT_PAUSED_BY_ADMIN]: 'TRANSACTIONAL',
  [NotificationType.EVENT_RESUMED_BY_ADMIN]: 'TRANSACTIONAL',
  [NotificationType.EVENT_CANCELLED_BY_ADMIN]: 'TRANSACTIONAL',
  /*
    Their organization's plan payment failed. About a contract they entered into with the
    platform; the consequence of not reading it is losing the plan. Never optional.
  */
  [NotificationType.BILLING_PAYMENT_FAILED]: 'TRANSACTIONAL',

  // ── Operational messages to organizers and admins about their own money ─────────
  [NotificationType.PAYOUT_ACCOUNT_UPDATED]: 'TRANSACTIONAL',
  // A queue item for the staff who verify bank accounts. Work, never marketing.
  [NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION]: 'TRANSACTIONAL',
  // The fee-schedule approval queue and its decisions. Work for staff, never marketing.
  [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL]: 'TRANSACTIONAL',
  [NotificationType.FEE_SCHEDULE_DECIDED]: 'TRANSACTIONAL',
  [NotificationType.SETTLEMENT_RELEASED]: 'TRANSACTIONAL',
  [NotificationType.PAYOUT_READY]: 'TRANSACTIONAL',
  [NotificationType.PAYOUT_PAID]: 'TRANSACTIONAL',
  // About a transaction they entered into: the show they bought a ticket for has moved.
  [NotificationType.SHOW_CHANGED]: 'TRANSACTIONAL',
  [NotificationType.PAYMENT_DISPUTE_OPENED]: 'TRANSACTIONAL',
  [NotificationType.PAYMENT_DISPUTE_CLOSED]: 'TRANSACTIONAL',
  [NotificationType.TRANSFER_FAILED]: 'TRANSACTIONAL',

  // ── Somebody wrote to support ───────────────────────────────────────────────────
  // A reply to a message the person just sent, and the staff copy of it. Neither sells anything.
  [NotificationType.SUPPORT_REQUEST_RECEIVED]: 'TRANSACTIONAL',
  [NotificationType.SUPPORT_REQUEST_ACKNOWLEDGED]: 'TRANSACTIONAL',

  /*
    "How was it?" after an event the person attended. A question about a ticket they bought,
    with nothing to sell, so not a commercial message. It is still optional mail: the producer
    (retention/feedback-request.service.ts) sends it only to people who have not said no to
    feedback emails (FEEDBACK_REQUESTS) or unsubscribed from all ETicketsGo email, and every one
    carries a link that stops them.
  */
  [NotificationType.FEEDBACK_REQUEST]: 'TRANSACTIONAL',

  /*
    A personal service message from an administrator to one person about their account, a
    booking or their events (retention/admin-message.service.ts). Never bulk and never promotional,
    so transactional: a marketing opt-out does not swallow it. A hard bounce or complaint on the
    address (an ALL-scope suppression) still stops it, like every other email.
  */
  [NotificationType.ADMIN_MESSAGE]: 'TRANSACTIONAL',
  // A report on the organizer's own sales, never promotion. Turned off per person in preferences.
  [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: 'TRANSACTIONAL',
  /*
    "New from {organizer}": promotion of an event, so MARKETING. It never goes through the
    resolver's platform-marketing gate: the producer (marketing/follower-announcement.service.ts)
    decides each recipient in SQL with the organizer's OWN consent rule (the one the email
    FOLLOWERS audience uses), the per-type push opt-out and an active device, and writes push rows
    directly. ETicketsGo's own offers switch is a different decision and is not read for it.
  */
  [NotificationType.ORGANIZER_ANNOUNCEMENT]: 'MARKETING',
};

export function messageClassOf(type: NotificationType): MessageClass {
  // Falls back to MARKETING, not TRANSACTIONAL, for a type somehow absent from the map.
  // An unclassified message is one nobody has thought about, and the safe reading of "we
  // do not know what this is" is "do not send it to people who did not ask".
  return MESSAGE_CLASS[type] ?? 'MARKETING';
}

/** True when the message must be delivered regardless of marketing preferences. */
export function isTransactional(type: NotificationType): boolean {
  return messageClassOf(type) === 'TRANSACTIONAL';
}

/**
 * Every type the platform currently sends is transactional.
 *
 * That is worth stating out loud rather than leaving to be inferred from the map: the
 * platform has no promotional messaging today, so the consent machinery guards a door
 * nobody is yet walking through. It is built now because the alternative — adding the
 * first marketing message and the consent system in the same change, under launch
 * pressure — is how consent systems end up as a checkbox nobody records.
 */
export const MARKETING_TYPES: NotificationType[] = (
  Object.keys(MESSAGE_CLASS) as NotificationType[]
).filter((t) => MESSAGE_CLASS[t] === 'MARKETING');

/**
 * Which hat somebody is wearing when a message is for them.
 *
 * ── WHY THIS IS A SECOND AXIS ──────────────────────────────────────────────────────
 * Reported from QA: the organizer console's notification list showed the operator's own
 * ticket purchases. One person, one account, two roles — and the inbox was keyed on user id
 * alone, so both streams arrived in both places.
 *
 * This is orthogonal to MessageClass. "Transactional vs commercial" answers *may we send
 * this*; audience answers *where does it belong once sent*. A payout notice and a ticket
 * confirmation are both transactional and belong on entirely different screens.
 *
 * ADMIN is separate from ORGANIZER rather than folded into it: platform moderation queues
 * are not an organizer's business even when the same person holds both roles.
 */
export type MessageAudience = 'CUSTOMER' | 'ORGANIZER' | 'ADMIN';

export const MESSAGE_AUDIENCE: Record<NotificationType, MessageAudience> = {
  /*
    Account security reaches whoever holds the account, which may be a customer, an
    organizer or back-office staff. 'CUSTOMER' is the audience bucket for "the account
    holder themselves" rather than a statement about what they buy.
  */
  [NotificationType.PASSWORD_RESET_REQUESTED]: 'CUSTOMER',
  [NotificationType.PASSWORD_CHANGED]: 'CUSTOMER',
  [NotificationType.EMAIL_VERIFICATION_CODE]: 'CUSTOMER',
  // The invitee is not on any team yet: the message is to the account holder about their account.
  [NotificationType.TEAM_INVITATION]: 'CUSTOMER',

  // ── The person who bought, holds, or was given a ticket ─────────────────────────
  [NotificationType.BOOKING_CONFIRMED]: 'CUSTOMER',
  [NotificationType.PAYMENT_FAILED]: 'CUSTOMER',
  [NotificationType.LATE_PAYMENT_UPDATE]: 'CUSTOMER',
  [NotificationType.BOOKING_CANCELLED]: 'CUSTOMER',
  [NotificationType.SHOW_CANCELLED]: 'CUSTOMER',
  [NotificationType.REFUND_COMPLETED]: 'CUSTOMER',
  // Addressed to the person whose money it is, never to the organizer deciding the request.
  [NotificationType.REFUND_REQUESTED]: 'CUSTOMER',
  [NotificationType.EVENT_REMINDER]: 'CUSTOMER',
  [NotificationType.TICKET_CHECKED_IN]: 'CUSTOMER',
  [NotificationType.TICKET_TRANSFERRED]: 'CUSTOMER',
  [NotificationType.ATTENDEE_INVITED]: 'CUSTOMER',
  [NotificationType.ATTENDEE_ACCEPTED]: 'CUSTOMER',
  [NotificationType.ATTENDEE_DECLINED]: 'CUSTOMER',
  [NotificationType.SHARE_CREATED]: 'CUSTOMER',
  [NotificationType.SHARE_VIEWED]: 'CUSTOMER',
  [NotificationType.SHARE_REVOKED]: 'CUSTOMER',
  // The person who bought without an account. There is no inbox to file it in — a guest has
  // no account — but the audience still decides which console it would belong to if there were.
  [NotificationType.GUEST_BOOKING_ACCESS]: 'CUSTOMER',

  // ── Somebody running events: their money, their applications ────────────────────
  [NotificationType.PAYOUT_ACCOUNT_UPDATED]: 'ORGANIZER',
  [NotificationType.SETTLEMENT_RELEASED]: 'ORGANIZER',
  [NotificationType.PAYOUT_READY]: 'ORGANIZER',
  [NotificationType.PAYOUT_PAID]: 'ORGANIZER',
  [NotificationType.SHOW_CHANGED]: 'CUSTOMER',
  [NotificationType.PAYMENT_DISPUTE_OPENED]: 'ORGANIZER',
  [NotificationType.PAYMENT_DISPUTE_CLOSED]: 'ORGANIZER',
  [NotificationType.TRANSFER_FAILED]: 'ORGANIZER',
  [NotificationType.ORGANIZATION_APPROVED]: 'ORGANIZER',
  [NotificationType.ORGANIZATION_REJECTED]: 'ORGANIZER',
  [NotificationType.ORGANIZATION_CHANGES_REQUESTED]: 'ORGANIZER',
  [NotificationType.EVENT_APPROVED]: 'ORGANIZER',
  [NotificationType.EVENT_NOT_SELLABLE]: 'ORGANIZER',
  [NotificationType.EVENT_REJECTED]: 'ORGANIZER',
  [NotificationType.EVENT_PAUSED_BY_ADMIN]: 'ORGANIZER',
  [NotificationType.EVENT_RESUMED_BY_ADMIN]: 'ORGANIZER',
  [NotificationType.EVENT_CANCELLED_BY_ADMIN]: 'ORGANIZER',
  [NotificationType.BILLING_PAYMENT_FAILED]: 'ORGANIZER',

  // ── The platform's own moderation queue ─────────────────────────────────────────
  [NotificationType.ORGANIZATION_REGISTERED]: 'ADMIN',
  [NotificationType.EVENT_SUBMITTED]: 'ADMIN',
  [NotificationType.EVENT_LIFECYCLE_CHANGED]: 'ADMIN',
  [NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION]: 'ADMIN',
  [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL]: 'ADMIN',
  [NotificationType.FEE_SCHEDULE_DECIDED]: 'ADMIN',
  // The copy for the support mailbox. It has no account behind it and goes to email only.
  [NotificationType.SUPPORT_REQUEST_RECEIVED]: 'ADMIN',
  // The acknowledgement goes back to whoever wrote, in whatever role they wrote.
  [NotificationType.SUPPORT_REQUEST_ACKNOWLEDGED]: 'CUSTOMER',
  [NotificationType.FEEDBACK_REQUEST]: 'CUSTOMER',
  // To the account holder themselves, whatever their role: the email is the only channel.
  [NotificationType.ADMIN_MESSAGE]: 'CUSTOMER',
  [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: 'ORGANIZER',
  // To a follower, about an event they may want to buy for.
  [NotificationType.ORGANIZER_ANNOUNCEMENT]: 'CUSTOMER',
};

/**
 * Falls back to CUSTOMER for an unclassified type.
 *
 * The opposite of the MessageClass default, and for the same reason: the risk here is
 * HIDING something from the person it concerns, not over-sending. A message that turns up in
 * the wrong inbox is noticed and reported — this very report. One that turns up in no inbox
 * is not.
 */
export function audienceOf(type: NotificationType): MessageAudience {
  return MESSAGE_AUDIENCE[type] ?? 'CUSTOMER';
}

/** The notification types belonging to one audience, for an inbox query. */
export function typesForAudience(audience: MessageAudience): NotificationType[] {
  return (Object.keys(MESSAGE_AUDIENCE) as NotificationType[]).filter(
    (t) => MESSAGE_AUDIENCE[t] === audience,
  );
}
