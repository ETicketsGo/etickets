/**
 * Canonical enums shared across API and frontends.
 * These mirror the Prisma enums exactly. Prisma is the DB source of truth;
 * this module is the source of truth for code that must not import Prisma
 * (e.g. Next.js apps and validation schemas).
 */

export const Role = {
  CUSTOMER: 'CUSTOMER',
  ORGANIZER_OWNER: 'ORGANIZER_OWNER',
  ORGANIZER_MANAGER: 'ORGANIZER_MANAGER',
  CHECKIN_STAFF: 'CHECKIN_STAFF',
  ADMIN: 'ADMIN',
  SUPER_ADMIN: 'SUPER_ADMIN',
} as const;
export type Role = (typeof Role)[keyof typeof Role];

/**
 * The kind of experience an {@link Event} row represents. Existing events are
 * `EVENT`; new experience types are added here without changing the Event table.
 * See ADR-009 (Experience Platform).
 */
export const ExperienceType = {
  EVENT: 'EVENT',
  MOVIE: 'MOVIE',
  MUSEUM: 'MUSEUM',
  THEME_PARK: 'THEME_PARK',
  ATTRACTION: 'ATTRACTION',
  TOUR: 'TOUR',
} as const;
export type ExperienceType = (typeof ExperienceType)[keyof typeof ExperienceType];

/**
 * The inventory model an experience uses. Each {@link ExperienceType} maps to a
 * strategy kind via the ExperienceTypeRegistry; the booking engine never hard-codes
 * a strategy. See ADR-010 (Inventory Strategy).
 */
export const InventoryStrategyKind = {
  GENERAL_ADMISSION: 'GENERAL_ADMISSION',
  SEAT_BASED: 'SEAT_BASED',
  CAPACITY: 'CAPACITY',
  TIME_SLOT: 'TIME_SLOT',
} as const;
export type InventoryStrategyKind =
  (typeof InventoryStrategyKind)[keyof typeof InventoryStrategyKind];

/**
 * How a booking's line prices are computed. Base strategies (FLAT/TIER/SEAT)
 * resolve the unit price; rules (WEEKEND/HOLIDAY/MEMBER/EARLY_BIRD/COUPON/DYNAMIC)
 * are composable adjustments applied on top. Events use TIER, movies use SEAT —
 * both reproduce the platform's original pricing exactly. See ADR-019.
 */
export const PricingStrategyKind = {
  FLAT: 'FLAT',
  TIER: 'TIER',
  SEAT: 'SEAT',
} as const;
export type PricingStrategyKind = (typeof PricingStrategyKind)[keyof typeof PricingStrategyKind];

export const PricingRuleKind = {
  WEEKEND: 'WEEKEND',
  HOLIDAY: 'HOLIDAY',
  MEMBER: 'MEMBER',
  EARLY_BIRD: 'EARLY_BIRD',
  COUPON: 'COUPON',
  DYNAMIC: 'DYNAMIC',
} as const;
export type PricingRuleKind = (typeof PricingRuleKind)[keyof typeof PricingRuleKind];

export const MovieStatus = {
  DRAFT: 'DRAFT',
  PUBLISHED: 'PUBLISHED',
  ARCHIVED: 'ARCHIVED',
} as const;
export type MovieStatus = (typeof MovieStatus)[keyof typeof MovieStatus];

export const EventStatus = {
  DRAFT: 'DRAFT',
  UNDER_REVIEW: 'UNDER_REVIEW',
  PUBLISHED: 'PUBLISHED',
  PAUSED: 'PAUSED',
  SOLD_OUT: 'SOLD_OUT',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
  ARCHIVED: 'ARCHIVED',
} as const;
export type EventStatus = (typeof EventStatus)[keyof typeof EventStatus];

export const BookingStatus = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  CONFIRMED: 'CONFIRMED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
  REFUNDED: 'REFUNDED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  DISPUTED: 'DISPUTED',
} as const;
export type BookingStatus = (typeof BookingStatus)[keyof typeof BookingStatus];

export const TicketStatus = {
  ACTIVE: 'ACTIVE',
  TRANSFERRED: 'TRANSFERRED',
  CHECKED_IN: 'CHECKED_IN',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
  VOID: 'VOID',
} as const;
export type TicketStatus = (typeof TicketStatus)[keyof typeof TicketStatus];

export const PaymentStatus = {
  REQUIRES_PAYMENT: 'REQUIRES_PAYMENT',
  PROCESSING: 'PROCESSING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

// Experience Commerce (v1.3).
export const AddOnType = {
  MERCHANDISE: 'MERCHANDISE',
  PARKING: 'PARKING',
  FOOD_BEVERAGE: 'FOOD_BEVERAGE',
  VIP_UPGRADE: 'VIP_UPGRADE',
  MEET_GREET: 'MEET_GREET',
  DONATION: 'DONATION',
  DIGITAL: 'DIGITAL',
} as const;
export type AddOnType = (typeof AddOnType)[keyof typeof AddOnType];

export const BundleType = {
  VIP: 'VIP',
  FAMILY: 'FAMILY',
  COMBO: 'COMBO',
  EARLY_BIRD: 'EARLY_BIRD',
} as const;
export type BundleType = (typeof BundleType)[keyof typeof BundleType];

export const BundlePricingKind = {
  FIXED: 'FIXED',
  PERCENT_DISCOUNT: 'PERCENT_DISCOUNT',
} as const;
export type BundlePricingKind = (typeof BundlePricingKind)[keyof typeof BundlePricingKind];

export const BookingItemKind = {
  TICKET: 'TICKET',
  ADDON: 'ADDON',
  BUNDLE: 'BUNDLE',
} as const;
export type BookingItemKind = (typeof BookingItemKind)[keyof typeof BookingItemKind];

export const PaymentAttemptStatus = {
  CREATED: 'CREATED',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
} as const;
export type PaymentAttemptStatus = (typeof PaymentAttemptStatus)[keyof typeof PaymentAttemptStatus];

export const RefundStatus = {
  REQUESTED: 'REQUESTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
} as const;
export type RefundStatus = (typeof RefundStatus)[keyof typeof RefundStatus];

export const PayoutStatus = {
  PENDING: 'PENDING',
  SCHEDULED: 'SCHEDULED',
  PAID: 'PAID',
  FAILED: 'FAILED',
} as const;
export type PayoutStatus = (typeof PayoutStatus)[keyof typeof PayoutStatus];

// ─── Stripe Connect marketplace (US) ───

export const ConnectOnboardingStatus = {
  NOT_STARTED: 'NOT_STARTED',
  ONBOARDING: 'ONBOARDING',
  PENDING_VERIFICATION: 'PENDING_VERIFICATION',
  ENABLED: 'ENABLED',
  RESTRICTED: 'RESTRICTED',
  DISABLED: 'DISABLED',
  REJECTED: 'REJECTED',
} as const;
export type ConnectOnboardingStatus =
  (typeof ConnectOnboardingStatus)[keyof typeof ConnectOnboardingStatus];

export const SettlementStatus = {
  PENDING: 'PENDING',
  HELD: 'HELD',
  ELIGIBLE: 'ELIGIBLE',
  APPROVED: 'APPROVED',
  TRANSFER_PROCESSING: 'TRANSFER_PROCESSING',
  TRANSFERRED: 'TRANSFERRED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
  BLOCKED: 'BLOCKED',
  FAILED: 'FAILED',
  REVERSED: 'REVERSED',
} as const;
export type SettlementStatus = (typeof SettlementStatus)[keyof typeof SettlementStatus];

export const WebhookProcessingStatus = {
  RECEIVED: 'RECEIVED',
  PROCESSING: 'PROCESSING',
  PROCESSED: 'PROCESSED',
  FAILED: 'FAILED',
  DEAD_LETTER: 'DEAD_LETTER',
  IGNORED: 'IGNORED',
  /**
   * A verified delivery callback that names a message this platform has not yet recorded a
   * provider reference for. Held, not consumed: the worker records the reference moments
   * after the provider accepts the send, and the event is applied then.
   */
  AWAITING_CORRELATION: 'AWAITING_CORRELATION',
} as const;
export type WebhookProcessingStatus =
  (typeof WebhookProcessingStatus)[keyof typeof WebhookProcessingStatus];

export const DisputeStatus = {
  NEEDS_RESPONSE: 'NEEDS_RESPONSE',
  UNDER_REVIEW: 'UNDER_REVIEW',
  WON: 'WON',
  LOST: 'LOST',
  WARNING_CLOSED: 'WARNING_CLOSED',
  CLOSED: 'CLOSED',
} as const;
export type DisputeStatus = (typeof DisputeStatus)[keyof typeof DisputeStatus];

export const SessionStatus = {
  SCHEDULED: 'SCHEDULED',
  /**
   * Sales stopped by the operator; the show still happens and existing bookings stand.
   *
   * A status rather than a separate boolean, because booking creation already refuses
   * anything that is not SCHEDULED and the public showtime query already filters on it —
   * so this is enforced by code that exists. A parallel flag would have to be taught to
   * both call sites, and forgetting one means selling tickets to a show the operator
   * believes is closed.
   */
  PAUSED: 'PAUSED',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
} as const;
export type SessionStatus = (typeof SessionStatus)[keyof typeof SessionStatus];

/**
 * Whether a screen can be scheduled and sold.
 *
 * Deliberately small. MAINTENANCE and INACTIVE both stop NEW scheduling; the difference is
 * intent, which matters to an operator reading a list of screens. Neither touches shows
 * that already exist: taking a screen out of service must never silently cancel a show
 * somebody has paid for. Cancelling is an explicit, audited, per-show act.
 */
export const ScreenStatus = {
  ACTIVE: 'ACTIVE',
  /** Temporarily out of service. Expected back. */
  MAINTENANCE: 'MAINTENANCE',
  /** Retired or not in use. */
  INACTIVE: 'INACTIVE',
} as const;
export type ScreenStatus = (typeof ScreenStatus)[keyof typeof ScreenStatus];

export const FeeMode = {
  CUSTOMER_PAYS: 'CUSTOMER_PAYS',
  ORGANIZER_PAYS: 'ORGANIZER_PAYS',
  SHARED: 'SHARED',
} as const;
export type FeeMode = (typeof FeeMode)[keyof typeof FeeMode];

export const OrganizationStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  SUSPENDED: 'SUSPENDED',
} as const;
export type OrganizationStatus = (typeof OrganizationStatus)[keyof typeof OrganizationStatus];

/**
 * Account lifecycle. Only ACTIVE may authenticate — see JwtStrategy, which checks this
 * on every authenticated request.
 *
 * DELETED is self-service account deletion: the row is kept because bookings, tickets,
 * settlements and audit entries reference it and are retained for tax and dispute
 * purposes, but every personal field on it is anonymised and the account can never sign
 * in again.
 */
export const UserStatus = {
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  DELETED: 'DELETED',
} as const;
export type UserStatus = (typeof UserStatus)[keyof typeof UserStatus];

export const MemberStatus = {
  INVITED: 'INVITED',
  ACTIVE: 'ACTIVE',
  REMOVED: 'REMOVED',
} as const;
export type MemberStatus = (typeof MemberStatus)[keyof typeof MemberStatus];

export const NotificationType = {
  BOOKING_CONFIRMED: 'BOOKING_CONFIRMED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  EVENT_REMINDER: 'EVENT_REMINDER',
  BOOKING_CANCELLED: 'BOOKING_CANCELLED',
  /**
   * The SHOW is off — as opposed to one customer having cancelled their own booking.
   *
   * ── WHY THIS IS NOT BOOKING_CANCELLED ──────────────────────────────────────────────
   * They are different facts, and for one phase they were the same notification type. That
   * put the emergency SMS fallback — the most expensive message this platform can send — on
   * a message whose name means "this booking ended", which includes a customer ending it
   * themselves, from their own account, deliberately. Nobody needs an urgent SMS about a
   * decision they just made, and nobody should be billed for sending them one.
   *
   * BOOKING_CANCELLED stays the ordinary per-booking notice. This one is the emergency.
   */
  SHOW_CANCELLED: 'SHOW_CANCELLED',
  /**
   * A show somebody already holds a ticket for has MATERIALLY changed — today, its start
   * time moved.
   *
   * The gap this closes: rescheduling a show updated the row, wrote an audit entry, and told
   * nobody. A customer who had paid found out by arriving at the old time. It is deliberately
   * distinct from BOOKING_CANCELLED, which says the booking is over; this one says the
   * booking still stands and the plan around it has moved.
   */
  SHOW_CHANGED: 'SHOW_CHANGED',
  REFUND_COMPLETED: 'REFUND_COMPLETED',
  TICKET_CHECKED_IN: 'TICKET_CHECKED_IN',
  ATTENDEE_INVITED: 'ATTENDEE_INVITED',
  ATTENDEE_ACCEPTED: 'ATTENDEE_ACCEPTED',
  ATTENDEE_DECLINED: 'ATTENDEE_DECLINED',
  TICKET_TRANSFERRED: 'TICKET_TRANSFERRED',
  SHARE_CREATED: 'SHARE_CREATED',
  SHARE_VIEWED: 'SHARE_VIEWED',
  SHARE_REVOKED: 'SHARE_REVOKED',
  PAYOUT_ACCOUNT_UPDATED: 'PAYOUT_ACCOUNT_UPDATED',
  /**
   * Staff-facing: an organizer saved or replaced a payout bank account and it now waits for
   * somebody with BANK_VERIFY to check it. PAYOUT_ACCOUNT_UPDATED is the owners' copy; this one
   * is the reviewers', so a saved account stops waiting in a queue nobody was told about.
   */
  PAYOUT_ACCOUNT_AWAITING_VERIFICATION: 'PAYOUT_ACCOUNT_AWAITING_VERIFICATION',
  /**
   * A booking-fee schedule was submitted and waits for a second person (FEE_SCHEDULE_APPROVE)
   * to approve it, or the live schedule was rolled back in an emergency and waits for review.
   * Sent to the approvers, never to anybody who worked on the draft.
   */
  FEE_SCHEDULE_AWAITING_APPROVAL: 'FEE_SCHEDULE_AWAITING_APPROVAL',
  /** The approver's decision on a submitted fee schedule, sent to whoever submitted it. */
  FEE_SCHEDULE_DECIDED: 'FEE_SCHEDULE_DECIDED',
  SETTLEMENT_RELEASED: 'SETTLEMENT_RELEASED',
  /** A manual (bank-transfer) settlement was raised for the organizer: what it comes to and what it covers. */
  PAYOUT_READY: 'PAYOUT_READY',
  /** A manual settlement was recorded as paid, with the bank's reference. */
  PAYOUT_PAID: 'PAYOUT_PAID',
  PAYMENT_DISPUTE_OPENED: 'PAYMENT_DISPUTE_OPENED',
  PAYMENT_DISPUTE_CLOSED: 'PAYMENT_DISPUTE_CLOSED',
  TRANSFER_FAILED: 'TRANSFER_FAILED',
  /// Account security. Addressed to the account holder about their own credentials, and
  /// never promotional — see MESSAGE_CLASS, which will not compile until this is classified.
  PASSWORD_RESET_REQUESTED: 'PASSWORD_RESET_REQUESTED',
  PASSWORD_CHANGED: 'PASSWORD_CHANGED',
  /// A six-digit code proving somebody receives mail at an address they are adding to their own
  /// account (a phone-only organizer's address for organizer messages). Sent straight through
  /// the email channel, never stored as a Notification row: the code is a credential.
  EMAIL_VERIFICATION_CODE: 'EMAIL_VERIFICATION_CODE',
  /// A team (or back-office) invitation, sent to the invitee's own address - the only way the
  /// link leaves the platform. Sent straight through the email channel, never stored as a
  /// Notification row: the link is a credential.
  TEAM_INVITATION: 'TEAM_INVITATION',
  // Onboarding + approval lifecycle (admin-directed, and their organizer replies).
  ORGANIZATION_REGISTERED: 'ORGANIZATION_REGISTERED',
  ORGANIZATION_APPROVED: 'ORGANIZATION_APPROVED',
  ORGANIZATION_REJECTED: 'ORGANIZATION_REJECTED',
  ORGANIZATION_CHANGES_REQUESTED: 'ORGANIZATION_CHANGES_REQUESTED',
  EVENT_SUBMITTED: 'EVENT_SUBMITTED',
  EVENT_APPROVED: 'EVENT_APPROVED',
  EVENT_REJECTED: 'EVENT_REJECTED',
  /**
   * A PUBLISHED event that nobody can complete a purchase for.
   *
   * Publishing already refuses an unsellable event, so this is only ever about one that
   * BECAME unsellable afterwards -- a price edited above a ceiling, a room reassigned, a
   * regulation changing under a listing that was fine when it went live. The listing stays
   * up and the checkout refuses, and without this the first person to notice is a customer.
   */
  EVENT_NOT_SELLABLE: 'EVENT_NOT_SELLABLE',
  /**
   * For the platform team: an organizer cancelled, archived ("deleted"), paused or rescheduled
   * an event a reviewer has seen, or cancelled one of its shows. One type with an `action` in
   * the payload, so every lifecycle notice shares one template, one dedupe rule and one inbox
   * section. Never sent for a draft that was never submitted.
   */
  EVENT_LIFECYCLE_CHANGED: 'EVENT_LIFECYCLE_CHANGED',
  /**
   * Somebody who bought without an account has asked for their booking back.
   *
   * ── WHY IT IS NOT BOOKING_CONFIRMED SENT AGAIN ─────────────────────────────────────
   * The confirmation says "you have tickets" and is sent once, to an address the platform
   * took payment from. This is a RECOVERY message answering a request from an anonymous
   * caller who typed a reference and an address, which is a different thing in two ways that
   * matter: it must be dedupable and rate-limitable on its own so a stranger cannot mail
   * somebody repeatedly by guessing, and it carries a fresh credential where the
   * confirmation carries a record. Sharing one type would rate-limit the real
   * confirmation alongside it.
   */
  GUEST_BOOKING_ACCESS: 'GUEST_BOOKING_ACCESS',
  /**
   * Somebody has asked for this booking's money back.
   *
   * ── WHY THE REQUEST IS NOTIFIED AND NOT ONLY THE OUTCOME ───────────────────────────
   * REFUND_COMPLETED tells the buyer that money arrived. It cannot do this job: it is sent
   * after an organizer approves, which may be days later, and it is never sent at all for a
   * request that is rejected or abandoned.
   *
   * What makes it necessary is guest self-service. A guest access link is forwardable on
   * purpose, and a refund can now be asked for through one. So the address that PAID is told
   * the moment a request is made — not to confirm the refund, but so that somebody who
   * forwarded their link and then reads "a refund was requested" can see a request they did
   * not make while it is still only a request. Without it, the first the buyer hears of it is
   * their tickets being void.
   *
   * Sent today only for a request made through a guest access link, because that is the only
   * door where the person asking may not be the person who paid. An account holder asking is
   * signed in as the buyer and sees the request in their own wallet; adding an email to that
   * flow is a product decision, not a side effect of closing this hole.
   */
  REFUND_REQUESTED: 'REFUND_REQUESTED',
  /**
   * The platform team paused one of the organizer's events, with a reason, or put it back on
   * sale. Sent to the organization's owners. Until these existed a pause by an admin told
   * nobody: sales stopped and the organizer heard about it from a buyer.
   */
  EVENT_PAUSED_BY_ADMIN: 'EVENT_PAUSED_BY_ADMIN',
  EVENT_RESUMED_BY_ADMIN: 'EVENT_RESUMED_BY_ADMIN',
  /**
   * The platform team cancelled one of the organizer's events, or a date of it: every buyer is
   * refunded in full, and this says who bears the payment processing fee and why.
   */
  EVENT_CANCELLED_BY_ADMIN: 'EVENT_CANCELLED_BY_ADMIN',
  /**
   * Somebody wrote to support through a form, and the support MAILBOX is told.
   *
   * The Contact and Help forms used to store a row that only the admin console could show, and
   * nobody watches a console all day. The mailbox is where the support team reads and replies,
   * so each message is copied there, with Reply-To set to the sender so a reply from Outlook
   * goes straight back to them. Addressed to staff, never to a customer.
   */
  SUPPORT_REQUEST_RECEIVED: 'SUPPORT_REQUEST_RECEIVED',
  /**
   * The plain "we have your message" sent back to the person who wrote, with a reference.
   *
   * Its own type because its reader and its abuse risk differ from the copy above: the address
   * is whatever somebody typed into a public form, so it carries none of the message text and
   * is capped per address.
   */
  SUPPORT_REQUEST_ACKNOWLEDGED: 'SUPPORT_REQUEST_ACKNOWLEDGED',
  /**
   * The organization's plan payment failed, its retries are over, or its grace period is about to
   * end (payload `stage`: PAST_DUE | GRACE | GRACE_ENDING). To the owners. Transactional: it is
   * about what their organization pays the platform, and losing the plan is the consequence.
   */
  BILLING_PAYMENT_FAILED: 'BILLING_PAYMENT_FAILED',
  /**
   * A payment arrived for a booking that could no longer take it (2026-11-25: a UPI payment
   * approved after the hold lapsed). `payload.stage` says which of four things the buyer is
   * being told: RECEIVED (money safe, being sorted out), REFUND_INITIATED, REFUND_COMPLETED,
   * REFUND_DELAYED. Never sent for a booking that was restored: that buyer gets the ordinary
   * BOOKING_CONFIRMED, from the confirmation itself.
   */
  LATE_PAYMENT_UPDATE: 'LATE_PAYMENT_UPDATE',
  /**
   * "How was it?" after an event the person attended: five rating links and an unsubscribe
   * link. Email only, sent once per person and event by the feedback-request sweep, and only
   * when FEEDBACK_REQUESTS_ENABLED is on. Nobody who opted out of feedback requests gets it.
   */
  FEEDBACK_REQUEST: 'FEEDBACK_REQUEST',
  /**
   * A personal service message from an administrator to ONE customer or organizer: plain text
   * with their name merged, in the branded layout. Email only, behind ADMIN_DIRECT_EMAIL_ENABLED,
   * rate limited and audited. Never bulk, never marketing.
   */
  ADMIN_MESSAGE: 'ADMIN_MESSAGE',
  /**
   * Yesterday's sales for one organization: tickets sold, gross and refunds per event. Email and
   * the console inbox, never push or SMS, one per organization per day to each owner and manager
   * who has not turned it off. Behind ORGANIZER_DAILY_SALES_SUMMARY_ENABLED.
   */
  ORGANIZER_DAILY_SALES_SUMMARY: 'ORGANIZER_DAILY_SALES_SUMMARY',
  /**
   * "New from {organizer}": one push to the followers of an organization about one of its
   * published events. Push only, fixed words (no text from the organizer), sent only to followers
   * who said yes to that organizer's news and did not turn this off. Behind
   * FOLLOWER_PUSH_ANNOUNCEMENTS_ENABLED. Produced by marketing/follower-announcement.service.ts.
   */
  ORGANIZER_ANNOUNCEMENT: 'ORGANIZER_ANNOUNCEMENT',
} as const;
export type NotificationType = (typeof NotificationType)[keyof typeof NotificationType];

/**
 * What a share link lets its holder do with a resource (ADR-032). VIEW is
 * read-only (no live QR); GUEST grants temporary, expiring access including the
 * live QR so the holder can be checked in; TRANSFER hands over ownership (reuses
 * the Sprint-4 accept flow + QR rotation). Never creates a second valid QR.
 */
export const SharePermission = {
  VIEW: 'VIEW',
  GUEST: 'GUEST',
  TRANSFER: 'TRANSFER',
} as const;
export type SharePermission = (typeof SharePermission)[keyof typeof SharePermission];

/**
 * The kind of shareable resource. Only TICKET exists today; the sharing platform
 * is generic (ShareableResource) so memberships, passes, vouchers and parking
 * plug in later (Experience Wallet) without a schema change. See ADR-032.
 */
export const ResourceType = {
  TICKET: 'TICKET',
  MEMBERSHIP: 'MEMBERSHIP',
  PARKING_PASS: 'PARKING_PASS',
  FOOD_VOUCHER: 'FOOD_VOUCHER',
  VIP_PASS: 'VIP_PASS',
} as const;
export type ResourceType = (typeof ResourceType)[keyof typeof ResourceType];

/**
 * The assignment lifecycle of a ticket to an attendee (the identity layer). This
 * is orthogonal to {@link TicketStatus} (gate/refund lifecycle): a ticket can be
 * ACCEPTED (assignment) and CHECKED_IN (gate) at the same time. Reused by every
 * experience type — events, movies, attractions, memberships. See ADR-031.
 */
export const AttendeeAssignmentStatus = {
  UNASSIGNED: 'UNASSIGNED',
  ASSIGNED: 'ASSIGNED',
  INVITED: 'INVITED',
  ACCEPTED: 'ACCEPTED',
  DECLINED: 'DECLINED',
} as const;
export type AttendeeAssignmentStatus =
  (typeof AttendeeAssignmentStatus)[keyof typeof AttendeeAssignmentStatus];

/** Whether an invite hands a ticket to a new holder (INVITE) or gives it away (TRANSFER). */
export const TicketInviteKind = {
  INVITE: 'INVITE',
  TRANSFER: 'TRANSFER',
} as const;
export type TicketInviteKind = (typeof TicketInviteKind)[keyof typeof TicketInviteKind];

/** Lifecycle of a single invitation/transfer token. */
export const TicketInviteStatus = {
  PENDING: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  DECLINED: 'DECLINED',
  REVOKED: 'REVOKED',
  EXPIRED: 'EXPIRED',
} as const;
export type TicketInviteStatus = (typeof TicketInviteStatus)[keyof typeof TicketInviteStatus];

export const CheckInResult = {
  SUCCESS: 'SUCCESS',
  DUPLICATE: 'DUPLICATE',
  INVALID: 'INVALID',
  CANCELLED: 'CANCELLED',
  WRONG_SESSION: 'WRONG_SESSION',
  /** Valid, paid, and admitted by somebody else's scanner. See Ticket.vendorBarcode. */
  EXTERNAL: 'EXTERNAL',
} as const;
export type CheckInResult = (typeof CheckInResult)[keyof typeof CheckInResult];

/** Lifecycle of a registered offline check-in device (ADR-035). */
export const CheckInDeviceStatus = {
  PENDING: 'PENDING',
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  REVOKED: 'REVOKED',
  EXPIRED: 'EXPIRED',
} as const;
export type CheckInDeviceStatus = (typeof CheckInDeviceStatus)[keyof typeof CheckInDeviceStatus];

/**
 * The kind of customer-success submission. CONTACT/BUG/FEATURE/GENERAL are
 * free-form; CSAT/ORGANIZER_CSAT carry a 1..5 satisfaction rating. See ADR
 * (Customer Success).
 */
export const FeedbackKind = {
  CONTACT: 'CONTACT',
  BUG: 'BUG',
  FEATURE: 'FEATURE',
  GENERAL: 'GENERAL',
  /**
   * Somebody says they have been wronged by an organizer, and wants it put right.
   *
   * Its own kind because it is not a contact message, and because it has to be COUNTABLE per
   * organizer. A platform that sells other people's tickets has to be able to answer "how many
   * complaints are open against this seller" before it decides whether to keep selling for them -
   * and India's e-commerce rules require the marketplace to be able to answer it at all.
   */
  COMPLAINT: 'COMPLAINT',
  CSAT: 'CSAT',
  ORGANIZER_CSAT: 'ORGANIZER_CSAT',
  /** Why somebody deleted their account. Stored with no link to the deleted identity. */
  ACCOUNT_DELETION: 'ACCOUNT_DELETION',
  /** Why an organizer cancelled, deleted or paused an event. */
  EVENT_CHANGE: 'EVENT_CHANGE',
} as const;
export type FeedbackKind = (typeof FeedbackKind)[keyof typeof FeedbackKind];

/** Triage lifecycle of a {@link FeedbackKind} submission. */
export const FeedbackStatus = {
  OPEN: 'OPEN',
  TRIAGED: 'TRIAGED',
  CLOSED: 'CLOSED',
} as const;
export type FeedbackStatus = (typeof FeedbackStatus)[keyof typeof FeedbackStatus];
