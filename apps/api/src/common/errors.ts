import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Domain error carrying a stable machine code. The global filter renders it
 * into the standard error envelope (see all-exceptions.filter.ts).
 */
export class AppException extends HttpException {
  constructor(
    readonly code: string,
    message: string,
    status: HttpStatus = HttpStatus.BAD_REQUEST,
    readonly details: Record<string, unknown> = {},
  ) {
    super({ code, message, details }, status);
  }
}

/** Central catalogue of error codes used across the API. */
export const ErrorCodes = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  /** HTTP 413: the body is over the size limit, or too deep or too wide (common/request-limits.ts). */
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  /**
   * Separation of duties: the caller HOLDS the duty, but is the wrong PERSON for this decision
   * (they verified the account, made the change, or belong to the organization). Kept apart from
   * FORBIDDEN, which means a missing duty, so a console can say which rule applied and what would
   * satisfy it. Always HTTP 403 with `details.rule`.
   */
  SEPARATION_OF_DUTIES: 'SEPARATION_OF_DUTIES',
  /** Back-office session that has not passed (or has not enrolled) the second factor. */
  MFA_REQUIRED: 'MFA_REQUIRED',
  /** A sensitive action needs a second-factor check newer than the session has. */
  MFA_STEP_UP_REQUIRED: 'MFA_STEP_UP_REQUIRED',
  /**
   * MFA_ENROLLMENT=deferred: a sensitive action by staff who have not set up an authenticator
   * yet. They can, from the same session; the console sends them to do it.
   */
  MFA_SETUP_REQUIRED: 'MFA_SETUP_REQUIRED',
  /**
   * A sensitive action on a server with no MFA_ENCRYPTION_KEY: no authenticator can exist, so
   * the action is blocked (never skipped) until an operator configures MFA.
   */
  MFA_NOT_CONFIGURED: 'MFA_NOT_CONFIGURED',
  MFA_INVALID_CODE: 'MFA_INVALID_CODE',
  MFA_LOCKED: 'MFA_LOCKED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  /**
   * PATCH/POST/DELETE /admin/fee-rules: retired. Fee bands change only through a published
   * fee schedule (/admin/fee-schedules), which validates, locks and versions the change.
   */
  FEE_RULE_ENDPOINT_GONE: 'FEE_RULE_ENDPOINT_GONE',
  /**
   * A ticket type that bookings or tickets still name (even fully refunded ones) cannot be
   * deleted: that history is kept. The organizer console says to deactivate it instead.
   */
  TICKET_TYPE_HAS_HISTORY: 'TICKET_TYPE_HAS_HISTORY',
  /**
   * A ticket type with no order history that a bundle still includes cannot be deleted:
   * the bundle would lose a line. Remove it from the bundle first. History outranks this.
   */
  TICKET_TYPE_IN_BUNDLE: 'TICKET_TYPE_IN_BUNDLE',
  EMAIL_ALREADY_REGISTERED: 'EMAIL_ALREADY_REGISTERED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  INVALID_REFRESH_TOKEN: 'INVALID_REFRESH_TOKEN',
  TENANT_FORBIDDEN: 'TENANT_FORBIDDEN',
  /**
   * The caller's seat is fine but the ORGANIZATION is suspended, so no organizer API answers
   * for it (owner decision, 2026-10-26). Stable: the organizer console shows its suspended
   * screen on this code.
   */
  ORGANIZATION_SUSPENDED: 'ORGANIZATION_SUSPENDED',
  /**
   * A BUYER asked to quote, book or pay for a show whose organizer is not approved (suspended,
   * pending or rejected). Stable: the storefront may key its message on it. Not
   * EVENT_NOT_PUBLISHED: the event is not at fault, and the buyer is told the organizer is not
   * selling right now. HTTP 409.
   */
  ORGANIZER_NOT_SELLING: 'ORGANIZER_NOT_SELLING',
  /** A team invitation opened by a session of a different account than the one invited. */
  INVITATION_WRONG_ACCOUNT: 'INVITATION_WRONG_ACCOUNT',
  /** The account must prove its email address (a code sent there) before this step. */
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  BOOKING_INVENTORY_UNAVAILABLE: 'BOOKING_INVENTORY_UNAVAILABLE',
  BOOKING_EXPIRED: 'BOOKING_EXPIRED',
  BOOKING_NOT_PAYABLE: 'BOOKING_NOT_PAYABLE',
  /**
   * A buyer asked to cancel an unpaid booking, and the payment provider says they have just
   * paid for it (the confirmation had not reached us yet). Not cancelled: it is being confirmed.
   * Stable: the storefront may key its message on it. HTTP 409.
   */
  BOOKING_PAYMENT_RECEIVED: 'BOOKING_PAYMENT_RECEIVED',
  PAYMENT_WEBHOOK_INVALID: 'PAYMENT_WEBHOOK_INVALID',
  PAYMENT_PROVIDER_UNAVAILABLE: 'PAYMENT_PROVIDER_UNAVAILABLE',
  /**
   * Pay was pressed, but whether the provider opened an order for it is not known yet (no answer
   * in time, or an earlier answer was lost and the provider does not list the order yet). Nothing
   * new is created until it is known. The buyer has not been charged and should try again in a
   * minute; Pay stays available. Stable: the storefront keys its message on it. HTTP 503.
   */
  PAYMENT_SETUP_UNCONFIRMED: 'PAYMENT_SETUP_UNCONFIRMED',
  /*
    ── PAYOUT SETUP REFUSALS ──────────────────────────────────────────────────────────
    Three causes that PAYMENT_PROVIDER_UNAVAILABLE used to cover (or a bare 500 did), each
    leading somewhere different, so the organizer console can say which:
    - NOT_CONFIGURED: this server cannot use the provider at all (no keys, payments not
      activated, or the provider refuses OUR platform account's setup). Nothing the organizer
      can do; retrying will not help; an operator has to act.
    - COUNTRY_UNSUPPORTED: the provider does not pay out to where the organization is registered.
    - DETAILS_INCOMPLETE: the organization is missing a detail setup needs; `details.fields`
      names it (schema field names, which the console turns into words).
    PAYMENT_PROVIDER_UNAVAILABLE stays for the provider being down or slow: try again later.
  */
  PAYMENT_PROVIDER_NOT_CONFIGURED: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
  /**
   * Checkout: the platform can take this currency, but this ORGANIZER has not finished payment
   * setup (no charges-enabled connected account). Not "payments are being activated": the
   * buyer is told the organizer cannot take card payments yet.
   */
  ORGANIZER_PAYMENTS_NOT_READY: 'ORGANIZER_PAYMENTS_NOT_READY',
  PAYOUT_COUNTRY_UNSUPPORTED: 'PAYOUT_COUNTRY_UNSUPPORTED',
  ORGANIZATION_DETAILS_INCOMPLETE: 'ORGANIZATION_DETAILS_INCOMPLETE',
  /**
   * Submit for approval was refused: a required checklist item is not given yet.
   * `details.missing` lists the item keys. HTTP 409.
   */
  APPLICATION_INCOMPLETE: 'APPLICATION_INCOMPLETE',
  /** An event was sent for review by an organization that is not approved yet. HTTP 409. */
  ORGANIZATION_NOT_APPROVED: 'ORGANIZATION_NOT_APPROVED',
  /** Paid tickets were sent for review before payout setup is verified. HTTP 409. */
  PAYOUT_SETUP_REQUIRED: 'PAYOUT_SETUP_REQUIRED',
  /**
   * The payout account id the organizer entered (a Razorpay linked account `acc_...`) does
   * not exist or is not readable by our platform account. The organizer can fix it by
   * checking the id; retrying the same id will not help.
   */
  PAYOUT_ACCOUNT_NOT_FOUND: 'PAYOUT_ACCOUNT_NOT_FOUND',
  INVENTORY_PROVIDER_UNAVAILABLE: 'INVENTORY_PROVIDER_UNAVAILABLE',
  INVENTORY_SOURCE_UNSUPPORTED: 'INVENTORY_SOURCE_UNSUPPORTED',
  /*
    ── EXTERNAL INVENTORY AUTHORITIES ─────────────────────────────────────────────
    Four codes, not the fifteen a provider integration is usually specified with. Each
    earns its place by leading somewhere different:

    - ALREADY_HELD vs ALREADY_SOLD is the difference between "wait a few minutes" and
      "these seats are gone"; collapsing them makes the customer-facing message a guess.
    - HOLD_EXPIRED is recoverable by re-taking the seats, which no other conflict is.
    - PROVIDER_TIMEOUT is NOT a failure. It means the outcome is UNKNOWN — the request may
      well have succeeded at the far end — and it is the one case where retrying blindly, or
      refunding blindly, causes the double booking or double refund. It exists so that
      reconciliation can tell "we know it failed" from "we do not know", which
      INVENTORY_PROVIDER_UNAVAILABLE cannot express.

    Everything else a vendor might report (rate limits, auth failures, malformed responses)
    is a provider being unavailable to us, and INVENTORY_PROVIDER_UNAVAILABLE already says
    that. Adding codes nothing branches on only makes the taxonomy harder to use correctly.
  */
  INVENTORY_ALREADY_HELD: 'INVENTORY_ALREADY_HELD',
  INVENTORY_ALREADY_SOLD: 'INVENTORY_ALREADY_SOLD',
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  QR_INVALID: 'QR_INVALID',
  /**
   * An offline check-in device that is not ACTIVE (pending, suspended, revoked or expired) asked
   * for a ticket list or uploaded scans. Its own code so the door app can say which, and stop
   * admitting, instead of reading it as any other refusal.
   */
  DEVICE_NOT_ACTIVE: 'DEVICE_NOT_ACTIVE',
  CHECKIN_DUPLICATE: 'CHECKIN_DUPLICATE',
  REFUND_NOT_ELIGIBLE: 'REFUND_NOT_ELIGIBLE',
  REVIEW_NOT_ELIGIBLE: 'REVIEW_NOT_ELIGIBLE',
  EVENT_NOT_PUBLISHED: 'EVENT_NOT_PUBLISHED',
  /**
   * A film that is missing, DRAFT or ARCHIVED. Deliberately one code for all three: a
   * distinct "exists but unpublished" would leak the catalogue pipeline to anyone
   * guessing slugs.
   */
  MOVIE_NOT_PUBLISHED: 'MOVIE_NOT_PUBLISHED',
  /** Deletion refused for a reason the user can act on (e.g. sole organization owner). */
  ACCOUNT_DELETION_BLOCKED: 'ACCOUNT_DELETION_BLOCKED',
  /** The caller is asking too often — used where the cost of a request is somebody else's. */
  ORGANIZATION_LIMIT_REACHED: 'ORGANIZATION_LIMIT_REACHED',
  RATE_LIMITED: 'RATE_LIMITED',
  /**
   * Tax where this sale happens depends on what the ticket is, and the ticket (and its event)
   * carry no tax classification. Refused rather than taxed at an assumed rate; the organizer
   * sets the classification on the event.
   */
  TAX_CLASSIFICATION_MISSING: 'TAX_CLASSIFICATION_MISSING',
  /** The ticket is classified, but no active tax rule covers that classification and price. */
  TAX_RULE_NOT_FOUND: 'TAX_RULE_NOT_FOUND',
  /** The booking fee schedule changed between the buyer's quote and the booking. Re-quote. */
  FEE_SCHEDULE_CHANGED: 'FEE_SCHEDULE_CHANGED',
  /** A draft fee schedule cannot be published: it has problems, or the live one moved on. */
  FEE_SCHEDULE_INVALID: 'FEE_SCHEDULE_INVALID',
  FEE_SCHEDULE_STALE: 'FEE_SCHEDULE_STALE',
  /** The one-person publish was called; a schedule now needs a second person's approval. */
  FEE_SCHEDULE_APPROVAL_REQUIRED: 'FEE_SCHEDULE_APPROVAL_REQUIRED',
  /**
   * A text message cannot be delivered to this number: it is not a reachable mobile, or its
   * owner has opted out. Deliberately one code for both, so it cannot be used to learn which.
   */
  SMS_UNDELIVERABLE: 'SMS_UNDELIVERABLE',
  /** Text messaging is not working right now. Says nothing about which provider or why. */
  SMS_UNAVAILABLE: 'SMS_UNAVAILABLE',
  /** Email cannot be sent right now (no real provider, or it refused). Same rule as SMS. */
  EMAIL_UNAVAILABLE: 'EMAIL_UNAVAILABLE',
  /**
   * A payout's allocations did not add up to the payout. Our own ledger disagreed with itself,
   * so no payout was written.
   *
   * Deliberately its own code rather than INTERNAL: it means something specific and it leads
   * somewhere specific - stop the payout run and reconcile - which a generic internal error
   * does not. It is never the caller's fault and never retryable by them.
   */
  PAYOUT_ALLOCATION_MISMATCH: 'PAYOUT_ALLOCATION_MISMATCH',
  MAINTENANCE_MODE: 'MAINTENANCE_MODE',
  /**
   * The human check (Cloudflare Turnstile, see src/human-check). REQUIRED (428): send the
   * request again with a solved token. FAILED (403): the token proved nothing; solve again.
   * UNAVAILABLE (503): Cloudflare could not answer and this route fails closed.
   */
  HUMAN_CHECK_REQUIRED: 'HUMAN_CHECK_REQUIRED',
  HUMAN_CHECK_FAILED: 'HUMAN_CHECK_FAILED',
  HUMAN_CHECK_UNAVAILABLE: 'HUMAN_CHECK_UNAVAILABLE',
  /** Organizer billing: paid plans are not open in this deployment (BILLING_ENABLED is off). */
  BILLING_NOT_ENABLED: 'BILLING_NOT_ENABLED',
  /** The organization's plan (or an override) does not include this feature. */
  ENTITLEMENT_REQUIRED: 'ENTITLEMENT_REQUIRED',
  /** Using this would go past what the plan and credits allow this period. Nothing was used. */
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  /** A subscription move the lifecycle does not allow from its current state. */
  SUBSCRIPTION_TRANSITION_INVALID: 'SUBSCRIPTION_TRANSITION_INVALID',
  /** A billing provider event whose signature did not verify. Nothing was recorded. */
  BILLING_WEBHOOK_INVALID: 'BILLING_WEBHOOK_INVALID',
  /**
   * The billing provider cannot do what was asked here: not configured for this country, a
   * price not set up with it, or a capability (e.g. UPI Autopay) not enabled on the account.
   */
  BILLING_PROVIDER_UNAVAILABLE: 'BILLING_PROVIDER_UNAVAILABLE',
  /**
   * This deployment does not accept push devices from that provider yet (an APNs token while
   * PUSH_APNS_REGISTRATION_ENABLED is off). Nothing was stored.
   */
  PUSH_PROVIDER_NOT_ENABLED: 'PUSH_PROVIDER_NOT_ENABLED',
  /** Email campaigns are switched off in this deployment (CAMPAIGNS_ENABLED is not "true"). */
  CAMPAIGNS_NOT_ENABLED: 'CAMPAIGNS_NOT_ENABLED',
  /** A campaign move its lifecycle does not allow from its current status. */
  CAMPAIGN_TRANSITION_INVALID: 'CAMPAIGN_TRANSITION_INVALID',
  /**
   * No tax rule (or tax provider) is configured for the organizer's jurisdiction, so a plan or
   * credit pack checkout is refused rather than charged with no tax (fail closed).
   */
  BILLING_TAX_NOT_CONFIGURED: 'BILLING_TAX_NOT_CONFIGURED',
  INTERNAL: 'INTERNAL',
} as const;
