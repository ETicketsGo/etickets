/**
 * Provider-agnostic payment abstraction. Adapters (Dummy/Stripe/Razorpay/PayPal/
 * Square) plug in behind this interface without booking logic ever seeing a
 * provider. The core three operations (createPayment/verifyWebhook/refund) are
 * required and unchanged; the richer operations are OPTIONAL so existing adapters
 * remain valid and new capabilities are added incrementally (backward compatible).
 */
import type { PaymentFailureReason } from '@eticketsgo/shared-types';
import type { PaymentProviderCapabilities } from '../domain/payment-capabilities';

export interface CreatePaymentInput {
  bookingId: string;
  amountMinor: number;
  currency: string;
  buyerEmail: string;
  /** Idempotency key so retries never double-charge. */
  idempotencyKey: string;
  /**
   * Marketplace fields (Stripe Connect, Separate Charges & Transfers). Optional so
   * non-marketplace providers ignore them. When present the charge lands on the
   * PLATFORM and is tagged with `transferGroup` so a later transfer can move
   * `amountMinor − platformFeeAmountMinor` to `connectedAccountId`. The transfer is
   * NOT created here — settlement happens after the event.
   */
  connectedAccountId?: string;
  platformFeeAmountMinor?: number;
  transferGroup?: string;
  /** Extra non-sensitive metadata (eventId/organizerId/customerId/environment). */
  metadata?: Record<string, string>;
  /** Human-readable line-item label for the hosted checkout. */
  description?: string;
  /**
   * When the provider's checkout must stop accepting payment. Providers with a floor (Stripe
   * Checkout: 30 minutes) are given a value that already respects it; the hold itself is
   * enforced by closing the checkout when the hold lapses. See payments/checkout-expiry.ts.
   */
  expiresAt?: Date;
  /**
   * The buyer is in the native app: return them through the app-return route rather than
   * leaving them on the website. Never changes what is charged or how payment is confirmed.
   */
  returnToApp?: boolean;
}

export interface PaymentIntent {
  providerRef: string;
  /** URL/redirect or client secret the frontend uses to complete payment. */
  clientActionUrl: string;
  status: 'REQUIRES_PAYMENT';
  /**
   * The provider-side checkout that can be asked about and closed later (a Stripe Checkout
   * Session id). Stored as `Payment.providerOrderId`, which is what lets the hold expiry close
   * and consult the checkout instead of releasing the stock blind.
   */
  providerOrderId?: string;
}

export interface WebhookInput {
  /** Raw request body (string) used for signature verification. */
  rawBody: string;
  signature: string;
}

/** Razorpay Checkout success payload the client returns for synchronous verification. */
export interface CheckoutVerifyInput {
  orderId: string;
  paymentId: string;
  signature: string;
}

export interface PaymentEvent {
  type: 'payment.succeeded' | 'payment.failed';
  providerRef: string;
  bookingId: string;
  amountMinor: number;
  /**
   * ISO-4217 code of the money the provider actually took, when the provider says (Razorpay's
   * `payment.entity.currency`, Stripe's session / PaymentIntent `currency`). The mock and the
   * free and cash paths do not set it, and an absent currency is not checked. When present it
   * must equal the booking's currency, or the booking is not confirmed (PaymentsService.confirm).
   */
  currency?: string;
  /**
   * The checkout this payment was made through, when the provider reports it (Stripe Checkout
   * Session events). Must be the checkout the booking opened (PaymentsService.confirm).
   */
  checkoutSessionId?: string;
  /**
   * Why a `payment.failed` failed, when the provider said. `reason` is ours and is what the
   * buyer is told; `providerCode` is the provider's own token (e.g.
   * `international_transaction_not_allowed`), kept on the attempt for support — never its prose.
   */
  failure?: { reason: PaymentFailureReason; providerCode: string | null };
}

/**
 * A signature-verified provider webhook, normalized so the (provider-neutral)
 * webhook pipeline can persist + dispatch it without importing provider SDK types.
 * `object` is the event's primary object; consumers cast it per `type`.
 */
export interface WebhookEnvelope {
  id: string;
  type: string;
  createdAt: number;
  /** Connect events carry the connected-account id here. */
  account?: string | null;
  object: unknown;
}

export interface RefundInput {
  providerRef: string;
  amountMinor: number;
  reason?: string;
  /**
   * ISO-4217 currency of the original payment. Optional for backward compatibility
   * (Stripe/Razorpay infer it); PayPal/Square require it to format a partial refund.
   */
  currency?: string;
  /**
   * Our stable key for this refund (`etg-rf-<refundId>...`). Optional for backward compatibility.
   *
   * What each adapter does with it differs, and the difference matters:
   *   Stripe    sends it as the `Idempotency-Key` header, so a resend under the same key within
   *             Stripe's 24-hour window returns the first refund instead of making a second one.
   *             It is also written to the refund's `metadata` so a later lookup can match it.
   *   Razorpay  writes it to the refund's `receipt` and `notes`. That lets a lookup MATCH it; it
   *             is not known to make Razorpay refuse a duplicate. Only asking first protects it.
   */
  idempotencyKey?: string;
}

/**
 * One refund the provider holds against a payment, as a lookup returns it.
 *
 * The recovery read for a refund call whose answer was lost: we never learned the provider's
 * refund id, so the only way to find it is to list the payment's refunds and match them by the
 * key we sent, or failing that by amount and time.
 */
export interface ProviderRefundRecord {
  refundRef: string;
  amountMinor: number;
  status: 'COMPLETED' | 'PROCESSING' | 'FAILED';
  /** The key we attached when we created it, read back from the provider; null if none. */
  idempotencyKey: string | null;
  /** When the provider says it was created; null when the provider does not say. */
  createdAt: Date | null;
}

/**
 * What a provider says it charged us to process one payment: the fee it KEEPS, refund or not.
 *
 * KNOWN carries the provider's own figure in the payment's minor units, its tax included
 * (Razorpay's `fee` already includes the GST in `tax`; Stripe's balance-transaction `fee` is the
 * whole charge). NOT_YET is an answer too - the provider has not settled the figure (Razorpay
 * before capture, a Stripe balance transaction not created yet), or it is in another currency -
 * and a caller must wait or ask a person; it must never substitute an estimate.
 */
export type ProcessingFeeLookup =
  | {
      kind: 'KNOWN';
      feeMinor: number;
      /** The part of `feeMinor` that is the provider's tax on its fee; 0 when not stated. */
      taxMinor: number;
      currency: string;
      /** Where the figure came from, for the record. */
      source: string;
      /** How the buyer paid (upi, card, netbanking, wallet, emi, ...), lower case; null when not stated. */
      method?: string | null;
      /** Whether the provider treated the payment as international (a foreign card); null when not stated. */
      international?: boolean | null;
    }
  | { kind: 'NOT_YET'; reason: string };

export interface RefundResult {
  providerRef: string;
  /**
   * PROCESSING: the provider accepted the refund but has not paid it yet (Razorpay `pending`).
   * Its final state arrives later by webhook, so it must not be recorded as COMPLETED.
   */
  status: 'COMPLETED' | 'PROCESSING' | 'FAILED';
}

/** Normalized lifecycle status for a payment, read back from the provider. */
export type PaymentLifecycleStatus =
  | 'REQUIRES_PAYMENT'
  | 'AUTHORIZED'
  | 'CAPTURED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED';

export interface PaymentStatusResult {
  providerRef: string;
  status: PaymentLifecycleStatus;
  amountMinor: number;
  currency: string;
  /**
   * The provider's own status word, where it carries more than `status` can. Razorpay's
   * `created` (a UPI request sent to the buyer's app and not yet answered) maps to
   * REQUIRES_PAYMENT, and the expiry guard needs to tell it apart from no attempt at all.
   */
  rawStatus?: string;
  /** The provider order this payment was made against - proof it belongs to our checkout. */
  orderId?: string | null;
  /** When the provider created the payment attempt. */
  createdAt?: Date | null;
}

/** One provider order, as `findOrdersByReceipt` reports it. Identifiers and money only. */
export interface ProviderOrderRecord {
  orderId: string;
  amountMinor: number;
  currency: string;
  /** The provider's word: Razorpay `created` | `attempted` | `paid`. */
  status: string;
  receipt: string | null;
  createdAt: Date | null;
}

export interface CaptureInput {
  providerRef: string;
  /** Optional partial capture; omit to capture the full authorized amount. */
  amountMinor?: number;
}

export interface CancelInput {
  providerRef: string;
}

export interface HealthCheckResult {
  healthy: boolean;
  mode: 'dummy' | 'test' | 'live';
  message?: string;
}

export interface ReconcileInput {
  from: Date;
  to: Date;
}

export interface ReconcileResult {
  checked: number;
  matched: number;
  mismatches: { providerRef: string; issue: string }[];
}

// ─── Connect (marketplace) operations ───

export interface CreateConnectedAccountInput {
  organizationId: string;
  /** ISO-3166 alpha-2 country of the organizer's business. */
  country: string;
  email?: string;
}

export interface CreateConnectedAccountResult {
  accountId: string;
}

/** Provider-agnostic snapshot of a connected account's capability state. */
export interface ConnectedAccountSnapshot {
  accountId: string;
  detailsSubmitted: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  /** Field names only (never PII). */
  requirementsCurrentlyDue: string[];
  disabledReason?: string | null;
  defaultCurrency?: string | null;
  country?: string | null;
  /** Stripe: the `transfers` capability is active. Absent when the provider does not say. */
  transfersActive?: boolean | null;
}

export interface OnboardingLinkInput {
  accountId: string;
  refreshUrl: string;
  returnUrl: string;
}

export interface OnboardingLinkResult {
  url: string;
  /** Unix seconds when the link expires (provider-defined). */
  expiresAt?: number;
}

export interface DashboardLinkResult {
  url: string;
}

// ─── Transfers & reversals (settlement money movement) ───

export interface TransferInput {
  amountMinor: number;
  currency: string;
  destinationAccountId: string;
  transferGroup?: string;
  /** Idempotency key so a re-run never creates a duplicate transfer. */
  idempotencyKey: string;
  metadata?: Record<string, string>;
}

/**
 * What a provider's answer to a TRANSFER request actually proves.
 *
 * ── WHY THIS REPLACED `{ transferId, status }` ─────────────────────────────────────
 * The old shape could say COMPLETED or FAILED and nothing else, and both adapters hardcoded
 * COMPLETED on any non-throwing response. Everything else - a timeout, a connection reset, an
 * unreadable body - became a thrown error that the caller recorded as a failure.
 *
 * That is the exact defect `ReversalOutcome` was created to fix, on the side that moves the
 * SMALLER amount back. This is the same union for the side that sends the organizer's whole
 * payout out, and it exists so "I do not know" can be REPORTED rather than inferred.
 *
 * ── WHY THERE IS NO `CONFIRMED` ────────────────────────────────────────────────────
 * A successful `transfers.create` proves the provider ACCEPTED the instruction. Neither adapter
 * reads anything that proves the money has settled with the organizer, so claiming more would be
 * the hardcoded-COMPLETED mistake again in a new shape. A `CONFIRMED` arm belongs here only when
 * an adapter can produce the evidence for it.
 */
export type TransferOutcome =
  /** The provider took the instruction and gave us a reference. Settlement is NOT proven. */
  | {
      kind: 'ACCEPTED';
      transferId: string;
      raw: unknown;
      /**
       * True only when the answer itself PROVES the money moved (Stripe: the transfer carries a
       * balance transaction). Absent means "accepted, confirmation still to come".
       */
      confirmed?: boolean;
    }
  /** The provider refused, authoritatively, without acting. Not a transport failure. */
  | { kind: 'REFUSED'; code: string; message: string; retryable: boolean; raw: unknown }
  /**
   * We cannot say what happened.
   *
   * A timeout, a connection error, or a response we cannot interpret. The provider may have
   * moved money while our answer was lost, so this is NOT a failure and must never be retried
   * blindly - the recovery is to ask the provider what it did.
   */
  | { kind: 'INDETERMINATE'; raw: unknown };

export interface TransferReversalInput {
  transferId: string;
  amountMinor?: number;
  idempotencyKey: string;
}

/**
 * What a provider's answer to a reversal request actually proves.
 *
 * ── WHY A UNION AND NOT A STATUS STRING ────────────────────────────────────────────
 * This replaced `{ reversalId, status: 'COMPLETED' | 'FAILED' }`, which had two faults that
 * compounded. Both adapters hardcoded `COMPLETED` without reading any provider evidence, AND the
 * caller never looked at the field anyway - it reacted only to thrown exceptions. So fixing one
 * without the other would have changed nothing.
 *
 * A discriminated union fixes the second fault structurally: the caller must narrow before it
 * can read anything, so a result cannot be discarded by accident. `CONFIRMED` carries
 * `confirmedMinor` as a required field, which makes manufacturing completion without an amount
 * impossible to write rather than merely discouraged.
 *
 * `raw` is always present so the attempt row can keep the provider's own words for diagnosis and
 * reconciliation, rather than only our interpretation of them.
 */
export type ReversalOutcome =
  /** The provider proved the money came back, and for how much. The ONLY outcome that moves money. */
  | { kind: 'CONFIRMED'; reversalId: string; confirmedMinor: number; raw: unknown }
  /** The provider has the operation and gave us a reference. Completion is NOT proven. */
  | { kind: 'ACCEPTED'; reversalId: string; raw: unknown }
  /** The provider refused, authoritatively. Not a transport failure. */
  | { kind: 'REFUSED'; code: string; message: string; retryable: boolean; raw: unknown }
  /**
   * We cannot say what happened.
   *
   * A timeout, a connection error, or a response we cannot interpret. The provider may have
   * moved money while our answer was lost, so this is NOT a failure and must never be retried
   * blindly - the recovery is to ask the provider what it did.
   */
  | { kind: 'INDETERMINATE'; raw: unknown };

/**
 * Everything we hold that might identify a transfer to the provider.
 *
 * ── WHY THIS IS NOT JUST A TRANSFER ID ──────────────────────────────────────
 * A transfer id is what the provider returns when it ANSWERS. The case this lookup exists for is
 * the case where it did not answer - a timeout, a reset, a body we could not read. In that case
 * `providerTransferId` was never written, and asking "what happened to transfer tr_abc" is
 * impossible because we never learned `tr_abc`.
 *
 * So the only identifiers available in the situation that matters are the ones WE chose: the
 * idempotency key, the transfer group, and the metadata we attached. Whether a provider can be
 * searched by any of them is provider-specific and, for Razorpay, unverified - it is the real
 * shape of the open question, which is not "can you query a transfer" but "can you find one by
 * something we supplied".
 *
 * `transferId` is therefore nullable and is the easy case, not the important one.
 */
export interface TransferLookup {
  /** Present only when the provider already answered us once. Usually absent when it matters. */
  transferId: string | null;
  /** Always present. The operation identity we sent, and the only handle we always keep. */
  idempotencyKey: string;
  /** What we asked for, so a provider answer can be compared rather than merely read. */
  amountMinor: number;
  currency: string;
  destinationAccountId: string | null;
  /** Grouping/metadata we attached on the way out, where a provider can search by them. */
  transferGroup?: string;
  metadata?: Record<string, string>;
}

/**
 * What a provider says about a transfer we previously submitted.
 *
 * The recovery path for an `INDETERMINATE` outcome: rather than resend and hope, ask. Only a
 * provider that declares `supportsTransferStatusQuery` can be asked, because an adapter that
 * cannot look a transfer up must not be made to pretend.
 *
 * ── WHY `NOT_FOUND` IS NOT PERMISSION TO SEND AGAIN ────────────────────────────────
 * It is tempting to read "the provider has never heard of it" as "nothing happened, send it".
 * That inference is unsafe in the general case and nothing here makes it: a lookup may be
 * eventually consistent, may be keyed on an identifier the create call never returned, or may
 * scope differently from how we asked. `NOT_FOUND` is therefore evidence requiring
 * provider-specific interpretation, and it resolves nothing on its own.
 *
 * Only `SENT` and `FAILED` are conclusions. `PENDING`, `NOT_FOUND` and `UNKNOWN` all leave the
 * question open, and an open question is answered by a person or by asking again later - never
 * by moving money.
 */
export interface TransferState {
  /**
   * Null where the provider has one to give but this answer does not carry it - a PENDING or
   * NOT_FOUND reply to a lookup by an identifier WE supplied may legitimately name no transfer.
   */
  transferId: string | null;
  /**
   * What the provider's answer PROVES, not what it said.
   *
   *  SENT       the provider confirms it sent this transfer
   *  FAILED     the provider confirms it did not, authoritatively
   *  PENDING    the provider has it and is still working on it
   *  NOT_FOUND  the provider has no record under this identifier. See above - NOT a clearance
   *  UNKNOWN    the answer could not be read, or the adapter cannot map it to any of the above
   */
  disposition: 'SENT' | 'FAILED' | 'PENDING' | 'NOT_FOUND' | 'UNKNOWN';
  /** What the provider says it sent, where it says so. Compared against what we asked for. */
  amountMinor: number | null;
  currency: string | null;
  /** The provider's own status word, unmapped, for diagnosis. */
  providerStatusRaw: string | null;
}

/**
 * How much of a transfer the provider says has come back, in total.
 *
 * Cumulative, not per-reversal: it is the figure both providers maintain on the transfer itself,
 * and the only one either of them will stand behind.
 */
export interface TransferReversalState {
  transferId: string;
  /** Total reversed so far, across every reversal on this transfer. */
  amountReversedMinor: number;
  /** The provider considers the whole transfer reversed. */
  fullyReversed: boolean;
  /** The provider's own status word, unmapped, for diagnosis. */
  providerStatusRaw: string | null;
}

/**
 * The provider contract. `createPayment`/`verifyWebhook`/`refund` and
 * `capabilities` are required; everything else is OPTIONAL and adapters implement
 * them as the provider supports them (advertised via `capabilities`). This keeps
 * the contract backward compatible while allowing auth/capture, reconciliation,
 * and health checks per provider.
 */
export interface PaymentProvider {
  readonly name: string;
  /**
   * HTTP header the provider signs its webhooks with (verified in verifyWebhook).
   * Examples: dummy → 'x-payment-signature', stripe → 'stripe-signature',
   * razorpay → 'x-razorpay-signature'.
   */
  readonly webhookSignatureHeader: string;
  /** What this provider can do — used by the routing/orchestration layers. */
  readonly capabilities: PaymentProviderCapabilities;

  createPayment(input: CreatePaymentInput): Promise<PaymentIntent>;
  verifyWebhook(input: WebhookInput): Promise<PaymentEvent>;
  refund(input: RefundInput): Promise<RefundResult>;

  // Optional richer operations (implemented per provider capability):
  authorize?(input: CreatePaymentInput): Promise<PaymentIntent>;
  capture?(input: CaptureInput): Promise<PaymentStatusResult>;
  cancel?(input: CancelInput): Promise<PaymentStatusResult>;
  getPayment?(providerRef: string): Promise<PaymentStatusResult>;
  /**
   * The URL of a checkout that is still open and payable, or null when it is not (completed,
   * expired, unknown). Lets a repeated "pay" resume the same checkout instead of opening a
   * second payable one for the same booking.
   */
  resumeCheckout?(orderId: string): Promise<string | null>;
  /**
   * Close a checkout so it can no longer be paid. `closed`: it was open and is now closed.
   * `not_open`: it had already completed or expired - the caller must look at what happened.
   * Throws when the provider cannot be reached; callers treat that as "unknown".
   */
  closeOrder?(orderId: string): Promise<'closed' | 'not_open'>;
  /**
   * Every payment the provider has recorded against an ORDER.
   *
   * Distinct from `getPayment`, and the distinction is the whole point: before a webhook
   * arrives we know only the order we created, never the payment id the buyer's attempt
   * produced. Without an order-level lookup there is no way to ask "did somebody pay for
   * this?" - which is why a captured payment could be silently discarded as an abandoned
   * cart. Optional: an adapter that cannot answer must leave it undefined rather than
   * return an empty list, because "no" and "I cannot say" must not be confused.
   */
  findOrderPayments?(orderId: string): Promise<PaymentStatusResult[]>;
  /**
   * Every order the provider holds under our receipt (the booking id), newest first.
   *
   * The reconciliation read after an order creation whose answer was lost: the call may have
   * created an order we never heard about, and a retry must reuse it rather than open a second
   * one. Throws when the provider cannot answer - an empty list means "no order", and must never
   * stand in for "could not ask".
   */
  findOrdersByReceipt?(receipt: string): Promise<ProviderOrderRecord[]>;
  getRefund?(refundRef: string): Promise<RefundResult>;
  /**
   * Every refund the provider holds against a payment (`paymentRef` is what `refund` takes).
   *
   * Used to settle a refund call whose answer was lost. It must THROW when it cannot answer -
   * never return an empty list - because "the provider has no refund" lets the refund be sent
   * again and "the provider did not say" must not.
   */
  findPaymentRefunds?(paymentRef: string): Promise<ProviderRefundRecord[]>;
  /**
   * The processing fee the provider kept on one payment (READ only). Throws when the provider
   * cannot be asked; "not settled yet" is the NOT_YET answer, never a guess.
   */
  getProcessingFee?(paymentRef: string): Promise<ProcessingFeeLookup>;
  /** Parse an already-verified webhook body (verifyWebhook does both by default). */
  parseWebhook?(rawBody: string): PaymentEvent;
  /**
   * Verify a webhook signature and return a normalized envelope (id/type/object) for
   * the full range of provider events — used by the durable, async webhook pipeline.
   */
  verifySignedEnvelope?(input: WebhookInput): WebhookEnvelope;
  healthCheck?(): Promise<HealthCheckResult>;
  reconcile?(input: ReconcileInput): Promise<ReconcileResult>;

  // Optional Connect (marketplace) operations — implemented when the provider
  // supports connected accounts (capabilities.supportsConnectedAccounts).
  createConnectedAccount?(
    input: CreateConnectedAccountInput,
  ): Promise<CreateConnectedAccountResult>;
  getConnectedAccount?(accountId: string): Promise<ConnectedAccountSnapshot>;
  createOnboardingLink?(input: OnboardingLinkInput): Promise<OnboardingLinkResult>;
  /** Login/dashboard link — only for account types that support it (e.g. Express). */
  createDashboardLink?(accountId: string): Promise<DashboardLinkResult>;
  /** Move funds to a connected account (settlement). */
  createTransfer?(input: TransferInput): Promise<TransferOutcome>;
  /** Reverse (claw back) a prior transfer, e.g. after a post-transfer refund. */
  reverseTransfer?(input: TransferReversalInput): Promise<ReversalOutcome>;
  /**
   * What the provider says has been reversed on a transfer, in total.
   *
   * ── WHY THE TRANSFER AND NOT THE REVERSAL ───────────────────────────────
   * Neither provider's REVERSAL entity carries a status, so neither can answer "did it work?"
   * about itself. Both providers do carry a cumulative figure on the TRANSFER:
   *
   *   Stripe    Transfer.amount_reversed - "can be less than the amount attribute on the
   *             transfer if a partial reversal was issued" - plus `reversed: boolean`
   *   Razorpay  Transfer.amount_reversed - "Amount reversed from this transfer for refunds" -
   *             plus status 'partially_reversed' | 'reversed'
   *
   * So the same question has the same authoritative answer at both providers, and it is a READ.
   * This is how an attempt stuck at UNKNOWN is resolved: ask what was reversed, never reissue.
   */
  /**
   * Ask what became of a transfer we submitted.
   *
   * Optional, and gated by `supportsTransferStatusQuery`. A provider that cannot be asked simply
   * does not implement it, and the recovery path for an ambiguous transfer on that provider is a
   * person rather than a guess.
   *
   * Takes a REFERENCE rather than a transfer id; see `TransferLookup` for why that distinction
   * is the whole difficulty.
   */
  getTransferState?(lookup: TransferLookup): Promise<TransferState>;

  getTransferReversalState?(transferId: string): Promise<TransferReversalState>;
  /** Razorpay: verify the Checkout success signature (order_id|payment_id, HMAC key secret). */
  verifyCheckoutSignature?(input: CheckoutVerifyInput): boolean;
}

export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');
