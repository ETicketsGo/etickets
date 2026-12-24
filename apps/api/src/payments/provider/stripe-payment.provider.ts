import { isReservedEmail } from '@eticketsgo/shared-types';
import { HttpStatus, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import {
  stripeProcessingFee,
  type StripeBalanceTransactionFee,
  type StripeChargeMethod,
} from './processing-fee';
import { AppException, ErrorCodes } from '../../common/errors';
import { redirectUrl } from '../../common/console-urls';
import { stripeReversalFailure } from './reversal-outcome';
import { stripeTransferFailure } from './reversal-outcome';
import type {
  ConnectedAccountSnapshot,
  CreateConnectedAccountInput,
  CreateConnectedAccountResult,
  CreatePaymentInput,
  DashboardLinkResult,
  HealthCheckResult,
  OnboardingLinkInput,
  OnboardingLinkResult,
  PaymentEvent,
  PaymentIntent,
  PaymentProvider,
  PaymentStatusResult,
  ProcessingFeeLookup,
  ProviderRefundRecord,
  RefundInput,
  RefundResult,
  TransferInput,
  TransferLookup,
  TransferState,
  TransferOutcome,
  TransferReversalInput,
  ReversalOutcome,
  TransferReversalState,
  WebhookEnvelope,
  WebhookInput,
} from './payment-provider.interface';
import { PaymentMethod, type PaymentProviderCapabilities } from '../domain/payment-capabilities';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import {
  CEILING_GRACE_MS,
  ceilingTimeout,
  providerTimeouts,
  withDeadline,
  type ProviderTimeouts,
} from './provider-timeouts';
import { logProviderFailure } from './provider-call-log';

/** Which bound a call runs under. See `provider-timeouts.ts`. */
type CallKind = 'order' | 'read' | 'money';

/** Room for the Stripe SDK's backoff between its own retries (it waits 0.5 s, then up to 2 s). */
const STRIPE_RETRY_BACKOFF_ALLOWANCE_MS = 2_000;

/**
 * Turn a `constructEvent` failure into the right refusal.
 *
 * Two very different failures used to produce the same sentence. The SDK throws a
 * StripeSignatureVerificationError when the signature is wrong — a stale secret, or
 * somebody forging events. It throws a PLAIN error when the body is not a webhook payload
 * at all, and for a "thin" event destination its message is precise and useful:
 * *"You passed an event notification to stripe.webhooks.constructEvent, which expects a
 * webhook payload."*
 *
 * Reporting that as "Invalid webhook signature" sends whoever is debugging to check the
 * signing secret, which is fine, while the actual problem is a payload-style setting on the
 * destination. Both are 400 — the request is intelligible and unacceptable either way — but
 * they are not the same 400.
 *
 * Identified by the error's own type rather than `instanceof`: a bundler or a duplicated
 * `stripe` in the tree gives two distinct class objects, and `instanceof` then quietly
 * answers false for a genuine signature failure, relabelling every forged event as a
 * payload-style problem. The string is part of the SDK's public error contract.
 */
function webhookRejection(err: unknown): AppException {
  const kind = (err as { type?: string; name?: string })?.type ?? (err as Error)?.name;
  if (kind === 'StripeSignatureVerificationError') {
    return new AppException(
      ErrorCodes.PAYMENT_WEBHOOK_INVALID,
      'Invalid webhook signature.',
      HttpStatus.BAD_REQUEST,
    );
  }
  return new AppException(
    ErrorCodes.PAYMENT_WEBHOOK_INVALID,
    'This is not a Stripe webhook payload. A destination set to the "thin" payload style ' +
      'sends event notifications rather than events; set it to "snapshot", or delete it. ' +
      `(${err instanceof Error ? err.message.slice(0, 160) : 'unknown'})`,
    HttpStatus.BAD_REQUEST,
  );
}

/**
 * Stripe (global) provider. Buyers pay via a hosted Stripe Checkout Session
 * (we return its URL as clientActionUrl); settlement is confirmed only via the
 * signature-verified webhook, never from the browser redirect.
 *
 * Sandbox vs production is purely a matter of test vs live API keys — same code.
 */
export class StripePaymentProvider implements PaymentProvider {
  readonly name = 'stripe';
  readonly webhookSignatureHeader = 'stripe-signature';
  readonly capabilities: PaymentProviderCapabilities = {
    countries: ['US', 'CA', 'GB', 'AU', 'AE', 'SG', 'IE', 'NZ', 'DE', 'FR'],
    currencies: ['USD', 'CAD', 'GBP', 'AUD', 'AED', 'SGD', 'EUR', 'NZD'],
    paymentMethods: [PaymentMethod.CARD, PaymentMethod.APPLE_PAY, PaymentMethod.GOOGLE_PAY],
    supportsPartialRefunds: true,
    supportsMultiplePartialRefunds: true,
    supportsAuthorizeCapture: true,
    supportsVoid: false,
    supportsIdempotentVoid: false,
    supportsPaymentStatusQuery: false,
    supportsFullRefund: true,
    supportsIdempotentRefund: false,
    supportsRefundStatusQuery: false,
    refundMayBeAsynchronous: false,
    supportsIdempotentTransfer: true,
    supportsTransferStatusQuery: true,
    supportsConnectedAccounts: true,
    supportsApplePay: true,
    supportsGooglePay: true,
    supportsUPI: false,
    supportsNetBanking: false,
    supportsWallets: true,
  };

  /**
   * One SDK client per bound (READ, ORDER, MONEY), each with its own `timeout` and
   * `maxNetworkRetries`. `client` is the READ client and also verifies webhooks (no network).
   */
  private readonly client: Stripe;
  private readonly orderClient: Stripe;
  private readonly moneyClient: Stripe;
  private readonly timeouts: ProviderTimeouts;
  private readonly logger = new Logger('StripePaymentProvider');
  private readonly webhookSecret: string;
  /**
   * Signing secret of the CONNECT webhook endpoint (events from connected accounts, such as an
   * organizer's bank payout). A Connect endpoint has its own secret; optional.
   */
  private readonly connectWebhookSecret: string | null;
  private readonly successUrl: string;
  private readonly cancelUrl: string;
  private readonly testMode: boolean;
  /** Connected-account type for organizer onboarding (express | standard | custom). */
  private readonly connectAccountType: string;

  constructor(config: ConfigService) {
    const secretKey = requireKey(config, 'STRIPE_SECRET_KEY');
    this.webhookSecret = requireKey(config, 'STRIPE_WEBHOOK_SECRET');
    this.connectWebhookSecret = config.get<string>('STRIPE_CONNECT_WEBHOOK_SECRET') || null;
    /*
      Derived from where the storefront actually is, not from a localhost default.

      Resolved in the CONSTRUCTOR rather than per payment, so a misconfigured environment
      fails when the adapter is first built — at the first attempt to pay, with a message
      naming the missing variable — instead of quietly handing Stripe a localhost redirect
      and losing the customer after the charge.
    */
    this.successUrl = redirectUrl(config, {
      overrideVariable: 'STRIPE_SUCCESS_URL',
      site: 'customer',
      path: '/checkout/success',
      // Stripe substitutes this placeholder itself; it must survive verbatim.
      query: 'session_id={CHECKOUT_SESSION_ID}',
      purpose: 'Stripe Checkout success',
    });
    this.cancelUrl = redirectUrl(config, {
      overrideVariable: 'STRIPE_CANCEL_URL',
      site: 'customer',
      path: '/checkout/cancel',
      purpose: 'Stripe Checkout cancel',
    });
    this.connectAccountType = config.get<string>('STRIPE_CONNECT_ACCOUNT_TYPE') ?? 'express';
    this.testMode = secretKey.startsWith('sk_test_');
    // Pin the API version when configured so dashboard/SDK upgrades are deliberate;
    // otherwise use the installed SDK's pinned default.
    const apiVersion = config.get<string>('STRIPE_API_VERSION');
    this.timeouts = providerTimeouts(config);
    /*
      Bounded, where the SDK default was 80 s per attempt with two retries. The SDK's own retries
      are safe - it sends one idempotency key across them, ours when we pass one - but they
      multiply the wait, so order creation gets none: the orchestrator retries it under the same
      key, inside its own time limit, and a buyer is never held past the bound.
    */
    const make = (timeout: number, maxNetworkRetries: number) =>
      new Stripe(secretKey, {
        typescript: true,
        timeout,
        maxNetworkRetries,
        ...(apiVersion ? { apiVersion: apiVersion as Stripe.StripeConfig['apiVersion'] } : {}),
      });
    const retries = this.timeouts.stripeMaxNetworkRetries;
    this.client = make(this.timeouts.readMs, retries);
    this.orderClient = make(this.timeouts.orderMs, 0);
    this.moneyClient = make(this.timeouts.moneyMs, retries);
  }

  /**
   * Every API call goes through here: the right client for its bound, a hard ceiling in case
   * the SDK never settles, and one sanitized log line when it fails. SDK errors are passed
   * through untouched, so the transfer and reversal classifiers still see Stripe's own types;
   * only the ceiling adds an error of ours (PROVIDER_TIMEOUT, read everywhere as "unknown").
   */
  private call<T>(
    kind: CallKind,
    operation: string,
    fn: (client: Stripe) => Promise<T>,
    opts: { log?: boolean } = {},
  ): Promise<T> {
    const client =
      kind === 'order' ? this.orderClient : kind === 'read' ? this.client : this.moneyClient;
    const bound =
      kind === 'order'
        ? this.timeouts.orderMs
        : kind === 'read'
          ? this.timeouts.readMs
          : this.timeouts.moneyMs;
    const retries = kind === 'order' ? 0 : this.timeouts.stripeMaxNetworkRetries;
    const ceiling =
      bound * (retries + 1) + STRIPE_RETRY_BACKOFF_ALLOWANCE_MS * retries + CEILING_GRACE_MS;
    const startedAt = Date.now();
    return withDeadline(
      Promise.resolve().then(() => fn(client)),
      ceiling,
      () => ceilingTimeout('stripe', operation, ceiling),
    ).catch((err: unknown) => {
      if (opts.log !== false) {
        logProviderFailure(this.logger, { provider: 'stripe', operation, startedAt, error: err });
      }
      throw err;
    });
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const mode = this.testMode ? 'test' : 'live';
    try {
      await this.call('read', 'healthCheck', (c) => c.balance.retrieve(), { log: false });
      return { healthy: true, mode };
    } catch (err) {
      return { healthy: false, mode, message: err instanceof Error ? err.message : 'unhealthy' };
    }
  }

  async createPayment(input: CreatePaymentInput): Promise<PaymentIntent> {
    // Non-sensitive metadata only (bookingId + eventId/organizerId/customerId/env).
    const metadata: Record<string, string> = {
      bookingId: input.bookingId,
      ...(input.metadata ?? {}),
    };
    // Separate Charges & Transfers: the charge lands on the PLATFORM (no transfer_data
    // / application_fee / on_behalf_of here). We tag it with transfer_group so a later
    // authorised transfer can move the organizer's proceeds after the event.
    const paymentIntentData: Stripe.Checkout.SessionCreateParams.PaymentIntentData = {
      metadata,
      ...(input.transferGroup ? { transfer_group: input.transferGroup } : {}),
    };
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: 'payment',
      // A phone-only account's placeholder is not an address; Stripe asks for one instead.
      ...(isReservedEmail(input.buyerEmail) ? {} : { customer_email: input.buyerEmail }),
      client_reference_id: input.bookingId,
      metadata,
      // Propagate metadata onto the PaymentIntent so payment_intent.* webhooks
      // can resolve the booking too (session metadata is not copied automatically).
      payment_intent_data: paymentIntentData,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: input.currency,
            unit_amount: input.amountMinor,
            // The event's name, never our internal booking id (that is client_reference_id
            // and metadata.bookingId above, where support and reconciliation read it).
            product_data: { name: input.description?.trim() || 'ETicketsGo tickets' },
          },
        },
      ],
      // Carry the booking id back so the success page can poll our status (the
      // redirect itself is NEVER treated as proof of payment — the webhook is). A buyer in
      // the native app is marked `via=app`, which the web return page hands back to the app.
      success_url: returnUrl(this.successUrl, input.bookingId, input.returnToApp),
      cancel_url: returnUrl(this.cancelUrl, input.bookingId, input.returnToApp),
      // The shortest deadline Stripe accepts (30 minutes) that still covers the hold; the hold
      // itself is enforced by closing this session when it lapses (see checkout-expiry.ts).
      ...(input.expiresAt ? { expires_at: Math.floor(input.expiresAt.getTime() / 1000) } : {}),
    };
    /*
      Idempotency: the same booking, deadline and return target give Stripe the same key
      and identical parameters, so a retried "pay" gets the same Session back. The deadline
      is part of the key because Stripe rejects a key reused with different parameters. That is
      what makes a retry after a timeout safe: it returns the Session the lost call made.
    */
    const idempotencyKey = stripeIdempotencyKey(input);
    const session = await this.call(
      'order',
      'createCheckoutSession',
      (c) => c.checkout.sessions.create(params, { idempotencyKey }),
      // The orchestrator writes the failure line, with the booking id.
      { log: false },
    ).catch((err: unknown) => {
      throw stripeCheckoutError(err);
    });

    if (!session.url) {
      throw new AppException(
        ErrorCodes.INTERNAL,
        'Stripe did not return a Checkout URL.',
        HttpStatus.BAD_GATEWAY,
      );
    }

    return {
      providerRef: typeof session.payment_intent === 'string' ? session.payment_intent : session.id,
      clientActionUrl: session.url,
      status: 'REQUIRES_PAYMENT',
      providerOrderId: session.id,
    };
  }

  async resumeCheckout(sessionId: string): Promise<string | null> {
    const session = await this.call('read', 'retrieveCheckoutSession', (c) =>
      c.checkout.sessions.retrieve(sessionId),
    );
    return session.status === 'open' && session.url ? session.url : null;
  }

  /**
   * Expire an open Checkout Session so it can no longer be paid. Stripe refuses to expire a
   * session that is not open; that refusal is read back as `not_open` only after re-reading
   * the session, so a network failure is never mistaken for "already closed".
   */
  async closeOrder(sessionId: string): Promise<'closed' | 'not_open'> {
    try {
      await this.call('read', 'expireCheckoutSession', (c) =>
        c.checkout.sessions.expire(sessionId),
      );
      return 'closed';
    } catch (err) {
      // Stripe's refusal (a 4xx about the session); anything else - network, auth, 5xx - throws.
      if ((err as { type?: string })?.type !== 'StripeInvalidRequestError') throw err;
      const session = await this.call('read', 'retrieveCheckoutSession', (c) =>
        c.checkout.sessions.retrieve(sessionId),
      );
      if (session.status === 'open') throw err;
      return 'not_open';
    }
  }

  /**
   * What was paid through one Checkout Session, for the expiry guard.
   *
   * Throws (→ "unverifiable", stock stays held) unless the answer is definite: a session that
   * is still open could yet be paid, and a completed session whose payment is still processing
   * (a delayed method) may yet succeed. Only an expired session, or a paid one, is an answer.
   */
  async findOrderPayments(sessionId: string): Promise<PaymentStatusResult[]> {
    const session = await this.call('read', 'retrieveCheckoutSession', (c) =>
      c.checkout.sessions.retrieve(sessionId),
    );
    if (session.payment_status === 'paid') {
      return [
        {
          providerRef:
            typeof session.payment_intent === 'string'
              ? session.payment_intent
              : (session.payment_intent?.id ?? session.id),
          status: 'SUCCEEDED',
          amountMinor: session.amount_total ?? 0,
          currency: (session.currency ?? '').toUpperCase(),
        },
      ];
    }
    if (session.status === 'expired') return [];
    throw new Error(
      `Checkout Session ${sessionId} is ${session.status} with payment ${session.payment_status}; not yet final.`,
    );
  }

  async verifyWebhook(input: WebhookInput): Promise<PaymentEvent> {
    let event: Stripe.Event;
    try {
      event = this.client.webhooks.constructEvent(
        input.rawBody,
        input.signature,
        this.webhookSecret,
      );
    } catch (err) {
      throw webhookRejection(err);
    }

    switch (event.type) {
      case 'checkout.session.completed':
        return this.fromSession(event.data.object, 'payment.succeeded');
      case 'checkout.session.async_payment_failed':
        return this.fromSession(event.data.object, 'payment.failed');
      case 'payment_intent.succeeded':
        return this.fromPaymentIntent(event.data.object, 'payment.succeeded');
      case 'payment_intent.payment_failed':
        return this.fromPaymentIntent(event.data.object, 'payment.failed');
      default:
        // handleWebhook only understands succeeded/failed; reject anything else
        // with a 4xx rather than mis-routing it.
        throw new AppException(
          ErrorCodes.PAYMENT_WEBHOOK_INVALID,
          `Unhandled Stripe event: ${event.type}.`,
          HttpStatus.BAD_REQUEST,
        );
    }
  }

  /**
   * Verify a Stripe webhook signature and normalize it for the durable webhook
   * pipeline. Unlike verifyWebhook (which only understands succeeded/failed), this
   * returns the full event so refunds, disputes, transfers, payouts and
   * account.updated can be dispatched.
   */
  verifySignedEnvelope(input: WebhookInput): WebhookEnvelope {
    let event: Stripe.Event;
    try {
      event = this.client.webhooks.constructEvent(
        input.rawBody,
        input.signature,
        this.webhookSecret,
      );
    } catch (err) {
      // The same URL serves the Connect endpoint, which signs with its own secret.
      if (!this.connectWebhookSecret) throw webhookRejection(err);
      try {
        event = this.client.webhooks.constructEvent(
          input.rawBody,
          input.signature,
          this.connectWebhookSecret,
        );
      } catch {
        throw webhookRejection(err);
      }
      // A Connect endpoint only delivers events of connected accounts, which always name one.
      // Without it the event would read as the platform's own, so it is refused.
      if (!event.account) throw webhookRejection(err);
    }
    /*
      Stripe has two payload styles and this adapter understands one of them.

      A "snapshot" event carries the full object under `data.object` — what every handler
      here reads. A "thin" event (the v2 event-destination format) carries only ids under
      `related_object`, and has no `data` at all, so reading `event.data.object` throws a
      TypeError: the endpoint answers 500, Stripe records a failed delivery and retries it
      on a backoff, and the dashboard's error rate climbs for a reason no log explains.

      This is not hypothetical — a thin destination was created against the QA endpoint
      alongside the snapshot one. Refusing it by name costs one branch and turns an hour of
      confused debugging into a message that says exactly which dashboard setting is wrong.

      A 400 rather than a 500 because the request is intelligible and unacceptable, not
      broken: nothing here will succeed on retry until somebody changes the destination.
    */
    const object = (event as { data?: { object?: unknown } }).data?.object;
    if (object === undefined) {
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'This endpoint accepts Stripe "snapshot" events only. The destination sending this ' +
          'event is configured with the "thin" payload style, which carries ids instead of ' +
          'the object. Change the payload style on the destination, or delete it.',
        HttpStatus.BAD_REQUEST,
        { eventType: event.type },
      );
    }

    return {
      id: event.id,
      type: event.type,
      createdAt: event.created,
      account: event.account ?? null,
      object,
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    /*
      The key is sent as Stripe's Idempotency-Key, so a resend after a lost answer returns the
      refund the first call made rather than a second one (Stripe keeps keys for 24 hours). It is
      also put in `metadata`, so `findPaymentRefunds` can match the refund after that window.
    */
    const params: Stripe.RefundCreateParams = {
      payment_intent: input.providerRef,
      amount: input.amountMinor,
      reason: input.reason === 'requested_by_customer' ? 'requested_by_customer' : undefined,
    };
    // Sent once by us. The SDK's own retries reuse one idempotency key, so they cannot refund
    // twice; a timeout past them is an unknown outcome the caller settles by asking.
    const key = input.idempotencyKey;
    const refund = key
      ? await this.call('money', 'refund', (c) =>
          c.refunds.create(
            { ...params, metadata: { etg_refund_key: key } },
            { idempotencyKey: key },
          ),
        )
      : await this.call('money', 'refund', (c) => c.refunds.create(params));
    return { providerRef: refund.id, status: stripeRefundStatus(refund.status) };
  }

  /**
   * Every refund Stripe holds against a PaymentIntent - the read that settles a lost answer.
   * Errors are NOT swallowed: "Stripe did not answer" must not read as "Stripe has no refund".
   */
  async findPaymentRefunds(paymentRef: string): Promise<ProviderRefundRecord[]> {
    const list = await this.call('read', 'listRefunds', (c) =>
      c.refunds.list({ payment_intent: paymentRef, limit: 100 }),
    );
    return list.data.map((r) => ({
      refundRef: r.id,
      amountMinor: r.amount,
      status: stripeRefundStatus(r.status),
      idempotencyKey: r.metadata?.etg_refund_key || null,
      createdAt: typeof r.created === 'number' ? new Date(r.created * 1000) : null,
    }));
  }

  /**
   * The fee Stripe kept on a payment: the `fee` on its charge's balance transaction, which Stripe
   * does not return on a refund. A READ, used when an organizer cancels a paid show and bears
   * that fee. A Checkout Session ref is resolved to its PaymentIntent first.
   */
  async getProcessingFee(paymentRef: string): Promise<ProcessingFeeLookup> {
    let pi = paymentRef;
    if (paymentRef.startsWith('cs_')) {
      const session = await this.call('read', 'retrieveCheckoutSession', (c) =>
        c.checkout.sessions.retrieve(paymentRef),
      );
      const ref =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : (session.payment_intent?.id ?? null);
      if (!ref) {
        return {
          kind: 'NOT_YET',
          reason: `Checkout Session ${paymentRef} has no payment yet.`,
        };
      }
      pi = ref;
    }
    const intent = await this.call('read', 'retrievePaymentIntentFee', (c) =>
      c.paymentIntents.retrieve(pi, { expand: ['latest_charge.balance_transaction'] }),
    );
    const charge = intent.latest_charge;
    if (!charge || typeof charge === 'string') {
      return { kind: 'NOT_YET', reason: `PaymentIntent ${pi} has no charge yet.` };
    }
    return stripeProcessingFee(
      charge.balance_transaction as StripeBalanceTransactionFee | string | null,
      charge as unknown as StripeChargeMethod,
    );
  }

  // ─── Connect (marketplace) ───

  async createConnectedAccount(
    input: CreateConnectedAccountInput,
  ): Promise<CreateConnectedAccountResult> {
    const account = await this.call('money', 'createAccount', (c) =>
      c.accounts.create({
        type: this.connectAccountType as Stripe.AccountCreateParams.Type,
        country: input.country,
        ...(input.email ? { email: input.email } : {}),
        // Request only the capabilities a ticketing marketplace needs.
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
        // Link back to the organization; never store PII in metadata.
        metadata: { organizationId: input.organizationId },
      }),
    );
    return { accountId: account.id };
  }

  async getConnectedAccount(accountId: string): Promise<ConnectedAccountSnapshot> {
    const a = await this.call('read', 'retrieveAccount', (c) => c.accounts.retrieve(accountId));
    return {
      accountId: a.id,
      detailsSubmitted: a.details_submitted ?? false,
      chargesEnabled: a.charges_enabled ?? false,
      payoutsEnabled: a.payouts_enabled ?? false,
      requirementsCurrentlyDue: a.requirements?.currently_due ?? [],
      disabledReason: a.requirements?.disabled_reason ?? null,
      defaultCurrency: a.default_currency ?? null,
      country: a.country ?? null,
      transfersActive: a.capabilities?.transfers === 'active',
    };
  }

  async createOnboardingLink(input: OnboardingLinkInput): Promise<OnboardingLinkResult> {
    const link = await this.call('read', 'createAccountLink', (c) =>
      c.accountLinks.create({
        account: input.accountId,
        refresh_url: input.refreshUrl,
        return_url: input.returnUrl,
        type: 'account_onboarding',
      }),
    );
    return { url: link.url, expiresAt: link.expires_at };
  }

  async createDashboardLink(accountId: string): Promise<DashboardLinkResult> {
    // Login links exist only for accounts where Stripe hosts the dashboard (Express/
    // Custom). Standard accounts use their own full Stripe dashboard — no login link.
    if (this.connectAccountType === 'standard') {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Dashboard login links are not available for Standard connected accounts.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const link = await this.call('read', 'createLoginLink', (c) =>
      c.accounts.createLoginLink(accountId),
    );
    return { url: link.url };
  }

  async createTransfer(input: TransferInput): Promise<TransferOutcome> {
    try {
      const transfer = await this.call('money', 'createTransfer', (c) =>
        c.transfers.create(
          {
            amount: input.amountMinor,
            currency: input.currency,
            destination: input.destinationAccountId,
            ...(input.transferGroup ? { transfer_group: input.transferGroup } : {}),
            ...(input.metadata ? { metadata: input.metadata } : {}),
          },
          // Idempotency: a re-run of the same settlement never double-transfers.
          { idempotencyKey: input.idempotencyKey },
        ),
      );
      /*
        ACCEPTED, not COMPLETED. Stripe took the instruction and gave us a reference; nothing
        here proves the money has settled with the organizer.
      */
      /*
        A Stripe transfer moves money between Stripe balances at once; `balance_transaction` is
        the record of that movement on the platform balance. Present = the money is in the
        connected account. Absent = not proven; the webhook or reconciliation confirms later.
      */
      return {
        kind: 'ACCEPTED',
        transferId: transfer.id,
        raw: { id: transfer.id },
        confirmed: transfer.balance_transaction != null,
      };
    } catch (err) {
      /*
        Reported, not thrown. The caller must be able to tell a refusal Stripe made BEFORE
        acting from a timeout where it may have acted anyway, and an exception collapses both
        into "something went wrong". Same classification as the reversal side, deliberately.
      */
      return stripeTransferFailure(err);
    }
  }

  /**
   * Reverse a transfer, reporting only what Stripe's answer proves.
   *
   * ── WHAT PROVES COMPLETION ─────────────────────────────────────────────────────
   * `TransferReversal` has NO status field. What it has is `balance_transaction`, which Stripe
   * documents as "Balance transaction that describes the impact on your account balance" - so a
   * non-null value is evidence the money movement was recorded, and a null one is not.
   *
   * This used to return a hardcoded `COMPLETED` for any response at all, which is why a reversal
   * that had not settled - or had not happened - was written into the ledger as money recovered.
   */
  async reverseTransfer(input: TransferReversalInput): Promise<ReversalOutcome> {
    try {
      const reversal = await this.call('money', 'reverseTransfer', (c) =>
        c.transfers.createReversal(
          input.transferId,
          { ...(input.amountMinor != null ? { amount: input.amountMinor } : {}) },
          { idempotencyKey: input.idempotencyKey },
        ),
      );
      if (reversal.balance_transaction != null) {
        // The amount is Stripe's, not ours: it may confirm less than we asked for.
        return {
          kind: 'CONFIRMED',
          reversalId: reversal.id,
          confirmedMinor: reversal.amount,
          raw: reversal,
        };
      }
      // Stripe has it and gave us a reference, but the balance impact is not recorded yet.
      return { kind: 'ACCEPTED', reversalId: reversal.id, raw: reversal };
    } catch (err) {
      return stripeReversalFailure(err);
    }
  }

  /**
   * What Stripe says became of a transfer we asked for.
   *
   * By id when we have one; otherwise by the transfer group and destination we sent, matched on
   * the settlement id in its metadata AND the amount (a different amount is a different request).
   * SENT only when Stripe shows the balance movement; a found transfer without one is PENDING.
   * Nothing found is NOT_FOUND, which (see `TransferState`) is never a clearance to send again.
   */
  async getTransferState(lookup: TransferLookup): Promise<TransferState> {
    type T = {
      id: string;
      amount: number;
      currency: string;
      balance_transaction: unknown;
      metadata?: Record<string, string> | null;
    };
    const describe = (t: T): TransferState => ({
      transferId: t.id,
      disposition: t.balance_transaction != null ? 'SENT' : 'PENDING',
      amountMinor: t.amount,
      currency: t.currency,
      providerStatusRaw:
        t.balance_transaction != null ? 'balance_transaction' : 'no_balance_transaction',
    });
    try {
      if (lookup.transferId) {
        const t = (await this.call('read', 'retrieveTransfer', (c) =>
          c.transfers.retrieve(lookup.transferId!),
        )) as unknown as T;
        return describe(t);
      }
      if (!lookup.transferGroup || !lookup.destinationAccountId) {
        return {
          transferId: null,
          disposition: 'UNKNOWN',
          amountMinor: null,
          currency: null,
          providerStatusRaw: null,
        };
      }
      const page = (await this.call('read', 'listTransfers', (c) =>
        c.transfers.list({
          transfer_group: lookup.transferGroup!,
          destination: lookup.destinationAccountId!,
          limit: 100,
        }),
      )) as unknown as { data: T[] };
      const settlementId = lookup.metadata?.settlementId;
      const match = page.data.find(
        (t) =>
          t.amount === lookup.amountMinor &&
          (!settlementId || t.metadata?.settlementId === settlementId),
      );
      if (!match) {
        return {
          transferId: null,
          disposition: 'NOT_FOUND',
          amountMinor: null,
          currency: null,
          providerStatusRaw: null,
        };
      }
      return describe(match);
    } catch {
      return {
        transferId: lookup.transferId,
        disposition: 'UNKNOWN',
        amountMinor: null,
        currency: null,
        providerStatusRaw: null,
      };
    }
  }

  /**
   * What Stripe says has been reversed on this transfer, in total.
   *
   * `amount_reversed` is documented as "can be less than the amount attribute on the transfer if
   * a partial reversal was issued", so it is cumulative across every reversal - which is exactly
   * what reconciliation needs and what no individual reversal object can report.
   */
  async getTransferReversalState(transferId: string): Promise<TransferReversalState> {
    const transfer = await this.call('read', 'retrieveTransfer', (c) =>
      c.transfers.retrieve(transferId),
    );
    return {
      transferId,
      amountReversedMinor: transfer.amount_reversed,
      fullyReversed: transfer.reversed,
      providerStatusRaw: transfer.reversed ? 'reversed' : null,
    };
  }

  private fromSession(session: Stripe.Checkout.Session, type: PaymentEvent['type']): PaymentEvent {
    const bookingId = session.metadata?.bookingId ?? session.client_reference_id ?? undefined;
    const amountMinor = session.amount_total;
    if (!bookingId || typeof amountMinor !== 'number') {
      throw this.missingFields();
    }
    const providerRef =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : (session.payment_intent?.id ?? session.id);
    return {
      type,
      providerRef,
      bookingId,
      amountMinor,
      ...(session.currency ? { currency: session.currency.toUpperCase() } : {}),
      checkoutSessionId: session.id,
    };
  }

  private fromPaymentIntent(pi: Stripe.PaymentIntent, type: PaymentEvent['type']): PaymentEvent {
    const bookingId = pi.metadata?.bookingId;
    const amountMinor = pi.amount_received || pi.amount;
    if (!bookingId || typeof amountMinor !== 'number') {
      throw this.missingFields();
    }
    return {
      type,
      providerRef: pi.id,
      bookingId,
      amountMinor,
      ...(pi.currency ? { currency: pi.currency.toUpperCase() } : {}),
    };
  }

  private missingFields(): AppException {
    return new AppException(
      ErrorCodes.PAYMENT_WEBHOOK_INVALID,
      'Webhook payload is missing bookingId or amount.',
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * A failed Checkout Session creation as the normalized payment error, for the cases that
 * matter to a waiting buyer.
 *
 * Transport failures and Stripe's own 5xx / rate limits are transient and RETRYABLE: the
 * orchestrator resends under the same idempotency key, and Stripe answers a resend with the
 * Session the first call made (or makes it once), so a retry cannot open a second Session.
 * `idempotency_key_in_use` means our earlier call with this key is still running at Stripe:
 * also retryable, for the same reason. Every other error is passed through unchanged, exactly
 * as before (the orchestrator treats an unknown error as terminal).
 */
export function stripeCheckoutError(err: unknown): unknown {
  if (err instanceof PaymentProviderError) return err;
  const e = (err ?? {}) as {
    type?: unknown;
    code?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  const type = typeof e.type === 'string' ? e.type : '';
  if (type === 'StripeConnectionError') {
    const timedOut = typeof e.message === 'string' && /timeout/i.test(e.message);
    return new PaymentProviderError(
      timedOut ? PaymentErrorCode.PROVIDER_TIMEOUT : PaymentErrorCode.PROVIDER_UNAVAILABLE,
      timedOut
        ? 'Stripe did not answer in time to create the checkout.'
        : 'Stripe could not be reached to create the checkout.',
      'stripe',
      err,
    );
  }
  const status = typeof e.statusCode === 'number' ? e.statusCode : null;
  if (
    type === 'StripeAPIError' ||
    type === 'StripeRateLimitError' ||
    (type === 'StripeIdempotencyError' && e.code === 'idempotency_key_in_use') ||
    (status !== null && status >= 500)
  ) {
    return new PaymentProviderError(
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
      'Stripe could not create the checkout right now.',
      'stripe',
      err,
    );
  }
  /*
    A key Stripe has already seen with DIFFERENT parameters: a request under it did run, so a
    Session may exist. Never "nothing created" - the attempt stays uncertain.
  */
  if (type === 'StripeIdempotencyError') {
    return new PaymentProviderError(
      PaymentErrorCode.DUPLICATE,
      'Stripe already holds a different request under this checkout key.',
      'stripe',
      err,
    );
  }
  /*
    Any other 4xx is Stripe refusing the request before acting (validation, permissions,
    credentials): provably no Session. Said so explicitly, so the attempt is closed as REJECTED
    instead of being held as an unknown outcome.
  */
  if (status !== null && status >= 400 && status < 500) {
    return new PaymentProviderError(
      status === 401 || status === 403
        ? PaymentErrorCode.AUTHENTICATION_FAILED
        : PaymentErrorCode.INVALID_REQUEST,
      'Stripe refused to create the checkout.',
      'stripe',
      err,
    );
  }
  return err;
}

/** The booking's return URL; `via=app` only when the buyer is in the native app. */
function returnUrl(base: string, bookingId: string, toApp?: boolean): string {
  const withBooking = appendParam(base, 'booking', bookingId);
  return toApp ? appendParam(withBooking, 'via', 'app') : withBooking;
}

/** Same booking + deadline + return target → same key → Stripe replays the same Session. */
export function stripeIdempotencyKey(input: CreatePaymentInput): string {
  const deadline = input.expiresAt ? `:${Math.floor(input.expiresAt.getTime() / 1000)}` : '';
  return `${input.idempotencyKey}${deadline}${input.returnToApp ? ':app' : ''}`;
}

/** Append a query param to a URL string, preserving any existing query (incl. Stripe's
 * {CHECKOUT_SESSION_ID} placeholder). */
function appendParam(url: string, key: string, value: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}${key}=${encodeURIComponent(value)}`;
}

/** Unchanged from before the lookup existed: only failed/canceled is a refusal. */
function stripeRefundStatus(status: string | null): RefundResult['status'] {
  return status === 'failed' || status === 'canceled' ? 'FAILED' : 'COMPLETED';
}

function requireKey(config: ConfigService, key: string): string {
  const value = config.get<string>(key);
  if (!value) {
    throw new Error(
      `PAYMENT_PROVIDER_NAME=stripe requires ${key} to be set. ` +
        `Use Stripe test keys for sandbox, live keys for production.`,
    );
  }
  return value;
}
