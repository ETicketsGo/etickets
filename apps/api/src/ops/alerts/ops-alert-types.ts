/*
  The shape of an alert, on its own so the renderer (ops-alert-render.ts) and the service can
  both use it without importing each other (the repo forbids import cycles).
*/

/**
 * The money-critical failures somebody must hear about the same day.
 *
 * Each one is a case where a customer's money and our records can disagree, and where the
 * platform already does the right thing (records it, holds stock, files a discrepancy) but
 * until now told nobody. See `docs/incidents/2026-10-06-payment-capture-without-confirmation.md`.
 */
export type OpsAlertKind =
  | 'WEBHOOK_SIGNATURE_REJECTED'
  | 'CAPTURE_NOT_APPLIED'
  | 'EXPIRY_FOUND_CAPTURE'
  /** A late or duplicate capture could not be put right automatically; a person must act. */
  | 'LATE_CAPTURE_ATTENTION'
  /** The daily payment reconciliation found a payment record that disagrees with the provider. */
  | 'PAYMENT_RECONCILIATION'
  | 'FINANCE_DISCREPANCY_OPENED'
  | 'CONFIRMATION_FAILED_AFTER_PAYMENT'
  | 'WEBHOOK_DEAD_LETTERED'
  | 'NOTIFICATION_FAILED'
  | 'PILOT_AUTO_PAUSED'
  /** The daily sign-in-code SMS budget was reached (or neared). See auth/otp-sms-guard.ts. */
  | 'OTP_SMS_BUDGET'
  /*
    Security signals (security-audit-alerts.ts, auth/login-backoff.ts). Not money, but each one
    is a moment where somebody may be inside an account, or changing who holds power, and the
    audit log alone is read only after the fact.
  */
  /** A spent refresh token was presented again: a session secret is in two places. */
  | 'AUTH_REFRESH_TOKEN_REUSE'
  /** A back-office account was locked after too many wrong second-factor codes. */
  | 'ADMIN_MFA_LOCKOUT'
  /** Back-office duties granted, changed or removed, or a back-office account suspended. */
  | 'ADMIN_ACCESS_CHANGED'
  /** Many different accounts started a sign-in wait in one window: password guessing at scale. */
  | 'LOGIN_BACKOFF_BURST'
  /** A plan price in the admin catalogue no longer matches its price at the billing provider. */
  | 'BILLING_PRICE_MISMATCH'
  /*
    Founder-operated payouts (docs/go-live/FOUNDER-OPERATED-CONTROLS.md). Not failures: the
    exception to "the verifier may not pay" is never used without the ops inbox hearing of it,
    and an organizer saying a bank account is not theirs is read the same day.
  */
  /** A payout was recorded paid by the person who verified its bank account. */
  | 'SOLE_OPERATOR_PAYOUT'
  /** An organizer owner disputed a payout bank account: every payout into it is held. */
  | 'PAYOUT_ACCOUNT_DISPUTED'
  /** A payment already made outside the console (UPI, PhonePe, a bank transfer) was recorded. */
  | 'EXTERNAL_PAYOUT_RECORDED'
  /*
    Database backups (ops/backup-alert.service.ts). The monitor decides WHEN to mail from the
    state it records (a change, a daily reminder, a recovery); the throttle is only the backstop.
  */
  /** A local backup or off-platform upload failed, or the newest one is older than allowed. */
  | 'BACKUP_UNHEALTHY'
  /** Every backup problem previously alerted has cleared. */
  | 'BACKUP_RECOVERED'
  /** This environment's Redis holds keys under another environment's namespace. */
  | 'REDIS_FOREIGN_NAMESPACE'
  /**
   * A cancellation processing cost has held its booking out of payouts for more than a day:
   * waiting for the provider's actual fee (the organizer bears it), or for an admin to decide who
   * bears it (UNDECIDED). A person decides, enters the fee or waives it on Cancellation costs.
   */
  | 'CANCELLATION_COST_PENDING'
  /**
   * Refunds of a cancelled show or event are still not paid two days after they were opened
   * (requested, being processed, or failed). The owner rule is that a buyer gets 100% back in
   * every cancellation, whatever the organizer does: an admin approves or retries them.
   */
  | 'CANCELLATION_REFUND_STALE'
  /**
   * The platform earnings sweep could not pay ETicketsGo's own Stripe funds to the company bank
   * (Stripe refused, the bank returned it, or the platform payout schedule is not manual).
   * Organizer money is never part of that payout.
   */
  | 'PLATFORM_PAYOUT_ATTENTION';

/** A fact printed in the alert. Ids, amounts, codes and statuses only - never a person. */
export type OpsAlertFact = string | number | boolean | null | undefined;

export interface OpsAlert {
  kind: OpsAlertKind;
  /**
   * What repeats are grouped by inside one throttle window: the provider for a rejected
   * webhook, the provider reference for a capture, the booking for a failed confirmation.
   * Must not identify a person.
   */
  key: string;
  /** One line. It becomes the email subject. */
  summary: string;
  facts: Record<string, OpsAlertFact>;
  /** Where an operator looks first. */
  where: string;
  /**
   * The headline, when the kind's own title (OPS_ALERT_COPY in ops-alert-render.ts) is not
   * specific enough: "Staff Access Granted" rather than "Staff Access Changed".
   */
  title?: string;
  /**
   * A change to who holds back-office power. Its accounts are looked up and named in the email
   * (name, email, role, duties) because they are staff and the email goes only to the ops
   * inbox; see `staffPerson` below. Never set for a customer.
   */
  access?: {
    /** The audit action that raised it, e.g. ADMIN_ROLE_GRANTED. */
    action: string;
    actorUserId: string | null;
    subjectUserId: string | null;
    added?: string[];
    removed?: string[];
    /**
     * Whether the staff member typed a reason with the change. The text itself never leaves the
     * audit log: free text can hold a customer's name, a card or a password, and no pattern
     * catches all of those. The email says a reason exists and where to read it.
     */
    reasonRecorded?: boolean;
    /** Made by the platform itself (first-administrator bootstrap), not by a person. */
    system?: boolean;
  };
  /** The back-office account the alert is about, when it is not a change (an MFA lockout). */
  staffUserId?: string | null;
}
