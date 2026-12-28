import { HttpStatus, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import Razorpay from 'razorpay';
import { razorpayFailureReason } from '@eticketsgo/shared-types';
import { AppException, ErrorCodes } from '../../common/errors';
import type {
  CheckoutVerifyInput,
  ConnectedAccountSnapshot,
  CreatePaymentInput,
  HealthCheckResult,
  PaymentEvent,
  PaymentIntent,
  PaymentProvider,
  PaymentStatusResult,
  ProviderOrderRecord,
  ProcessingFeeLookup,
  ProviderRefundRecord,
  RefundInput,
  RefundResult,
  TransferInput,
  TransferOutcome,
  TransferReversalInput,
  ReversalOutcome,
  TransferReversalState,
  WebhookEnvelope,
  WebhookInput,
} from './payment-provider.interface';
import { PaymentMethod, type PaymentProviderCapabilities } from '../domain/payment-capabilities';
import {
  PaymentErrorCode,
  PaymentNotCapturedError,
  PaymentProviderError,
} from '../domain/payment-errors';
import {
  razorpayReversalFailure,
  razorpayTransferFailure,
  redactProviderError,
} from './reversal-outcome';
import {
  onlyCapturedRazorpayPayment,
  razorpayProcessingFee,
  type RazorpayPaymentFee,
} from './processing-fee';
import {
  CEILING_GRACE_MS,
  ceilingTimeout,
  isTimeoutCode,
  providerTimeouts,
  RAZORPAY_NO_ANSWER,
  withDeadline,
  type ProviderTimeouts,
} from './provider-timeouts';
import { logProviderFailure } from './provider-call-log';

/** Which bound a call runs under. See `provider-timeouts.ts`. */
type CallKind = 'order' | 'read' | 'money';

/** Shape of the Razorpay webhook JSON we consume (only the fields we read). */
interface RazorpayWebhookBody {
  event?: string;
  payload?: {
    payment?: {
      entity?: {
        id?: string;
        order_id?: string;
        amount?: number;
        currency?: string;
        notes?: Record<string, string | number> | null;
        error_code?: string | null;
        error_reason?: string | null;
        error_source?: string | null;
        error_step?: string | null;
      };
    };
    order?: {
      entity?: { id?: string; receipt?: string; notes?: Record<string, string | number> | null };
    };
  };
}

/**
 * Razorpay (India) provider. Charges happen client-side via Razorpay Checkout
 * using the Order we create here; settlement is confirmed only via the signed
 * `payment.captured` webhook (never trusted from the browser).
 *
 * Sandbox vs production is purely a matter of test vs live API keys — same code.
 */
export class RazorpayPaymentProvider implements PaymentProvider {
  readonly name = 'razorpay';
  readonly webhookSignatureHeader = 'x-razorpay-signature';
  readonly capabilities: PaymentProviderCapabilities = {
    countries: ['IN'],
    currencies: ['INR'],
    paymentMethods: [
      PaymentMethod.CARD,
      PaymentMethod.UPI,
      PaymentMethod.NETBANKING,
      PaymentMethod.WALLET,
    ],
    supportsPartialRefunds: true,
    supportsMultiplePartialRefunds: true,
    supportsAuthorizeCapture: false,
    supportsVoid: false,
    supportsIdempotentVoid: false,
    supportsPaymentStatusQuery: true,
    supportsFullRefund: true,
    supportsIdempotentRefund: false,
    /*
      FALSE: this adapter implements `refund` and `getPayment`, but no `getRefund`. The
      declaration said otherwise, which the capability-honesty check caught.

      Nothing was broken by it - `payment-refund.executor` guards on BOTH the capability and the
      method, and falls back to manual review - but a capability that overstates its adapter is
      the thing the model exists to prevent, and the next caller might trust it alone.
    */
    supportsRefundStatusQuery: false,
    refundMayBeAsynchronous: true,
    supportsIdempotentTransfer: false,
    supportsTransferStatusQuery: false,
    supportsConnectedAccounts: true,
    supportsApplePay: false,
    supportsGooglePay: true,
    supportsUPI: true,
    supportsNetBanking: true,
    supportsWallets: true,
  };

  /**
   * Three SDK clients, one per bound: the SDK takes no per-request timeout, so the bound lives
   * on each client's axios instance. `client` creates orders (the buyer is waiting).
   */
  private readonly client: Razorpay;
  private readonly readClient: Razorpay;
  private readonly moneyClient: Razorpay;
  private readonly timeouts: ProviderTimeouts;
  private readonly logger = new Logger('RazorpayPaymentProvider');
  private readonly webhookSecret: string;
  private readonly keySecret: string;
  private readonly testMode: boolean;
  private readonly routeEnabled: boolean;

  constructor(config: ConfigService) {
    const keyId = requireKey(config, 'RAZORPAY_KEY_ID');
    this.keySecret = requireKey(config, 'RAZORPAY_KEY_SECRET');
    this.webhookSecret = requireKey(config, 'RAZORPAY_WEBHOOK_SECRET');
    this.testMode = keyId.startsWith('rzp_test_');
    this.routeEnabled = config.get<boolean>('RAZORPAY_ROUTE_ENABLED') ?? false;
    this.timeouts = providerTimeouts(config);
    this.client = boundRazorpayClient(keyId, this.keySecret, this.timeouts.orderMs);
    this.readClient = boundRazorpayClient(keyId, this.keySecret, this.timeouts.readMs);
    this.moneyClient = boundRazorpayClient(keyId, this.keySecret, this.timeouts.moneyMs);
  }

  /**
   * Every SDK call goes through here: the right client for its bound, a hard ceiling in case
   * the SDK never settles, and one sanitized log line when it fails.
   *
   * Nothing here retries. A Razorpay call that timed out may still have acted, and the SDK
   * sends no idempotency key of its own - so an unknown outcome goes back to the caller, which
   * settles it by asking Razorpay (orders by receipt, refunds by payment, transfers by id)
   * before anything is sent again.
   *
   * `log: false` where the caller writes its own line (order creation, with the booking id) or
   * where a failure is an expected answer (the health probe).
   */
  private call<T>(
    kind: CallKind,
    operation: string,
    fn: (client: Razorpay) => Promise<T>,
    opts: { log?: boolean } = {},
  ): Promise<T> {
    const client =
      kind === 'order' ? this.client : kind === 'read' ? this.readClient : this.moneyClient;
    const bound =
      kind === 'order'
        ? this.timeouts.orderMs
        : kind === 'read'
          ? this.timeouts.readMs
          : this.timeouts.moneyMs;
    const ceiling = bound + CEILING_GRACE_MS;
    const startedAt = Date.now();
    return withDeadline(
      Promise.resolve().then(() => fn(client)),
      ceiling,
      () => ceilingTimeout('razorpay', operation, ceiling),
    ).catch((raw: unknown) => {
      const err = noAnswerError(raw, operation) ?? raw;
      if (opts.log !== false) {
        logProviderFailure(this.logger, { provider: 'razorpay', operation, startedAt, error: err });
      }
      throw err;
    });
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const mode = this.testMode ? 'test' : 'live';
    try {
      // A cheap authenticated read; throws on bad credentials/connectivity.
      await this.call('read', 'healthCheck', (c) => c.orders.all({ count: 1 }), { log: false });
      return { healthy: true, mode };
    } catch (err) {
      return { healthy: false, mode, message: err instanceof Error ? err.message : 'unhealthy' };
    }
  }

  async createPayment(input: CreatePaymentInput): Promise<PaymentIntent> {
    // Razorpay amounts are in the currency subunit, same as our amountMinor.
    // `receipt` (bookingId) is our idempotent business key; `notes.bookingId`
    // travels through Checkout onto the payment entity so the webhook can
    // resolve the booking without an extra API round-trip.
    const order = await this.call(
      'order',
      'createOrder',
      (c) =>
        c.orders.create({
          amount: input.amountMinor,
          currency: input.currency,
          receipt: input.bookingId,
          // Safe internal identifiers only — NEVER buyer PII (email/name/phone) in notes.
          notes: {
            bookingId: input.bookingId,
            ...(input.metadata?.eventId ? { eventId: input.metadata.eventId } : {}),
            ...(input.metadata?.organizerId ? { organizerId: input.metadata.organizerId } : {}),
          },
        }),
      // The order service writes the failure line, with the booking id.
      { log: false },
    ).catch((err: unknown) => {
      throw razorpayOrderError(err);
    });

    return {
      // Frontend Razorpay Checkout opens with { key: RAZORPAY_KEY_ID, order_id }.
      providerRef: order.id,
      clientActionUrl: order.id,
      status: 'REQUIRES_PAYMENT',
    };
  }

  async verifyWebhook(input: WebhookInput): Promise<PaymentEvent> {
    // HMAC-SHA256 of the raw body with the webhook secret, timing-safe compared
    // to the x-razorpay-signature header value.
    const expected = createHmac('sha256', this.webhookSecret).update(input.rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(input.signature ?? '');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'Invalid webhook signature.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const body = JSON.parse(input.rawBody) as RazorpayWebhookBody;
    const type = this.mapEventType(body.event);
    const entity = body.payload?.payment?.entity;
    const bookingId = this.resolveBookingId(body);
    const amountMinor = entity?.amount;

    if (!bookingId || typeof amountMinor !== 'number') {
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'Webhook payload is missing bookingId or amount.',
        HttpStatus.BAD_REQUEST,
      );
    }

    return {
      type,
      // The payment id is what refund() needs later, so surface it as providerRef.
      providerRef: entity?.id ?? body.payload?.order?.entity?.id ?? bookingId,
      bookingId,
      amountMinor,
      // Checked against the booking's currency before anything is confirmed.
      ...(typeof entity?.currency === 'string' && entity.currency
        ? { currency: entity.currency }
        : {}),
      ...(type === 'payment.failed'
        ? {
            failure: {
              reason: razorpayFailureReason({
                code: entity?.error_code,
                reason: entity?.error_reason,
                source: entity?.error_source,
                step: entity?.error_step,
              }),
              providerCode: entity?.error_reason ?? entity?.error_code ?? null,
            },
          }
        : {}),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    /*
      The key goes in `receipt` (Razorpay's "unique identifier provided by you", 40 characters at
      most; ours are shorter) and in `notes`, so `findPaymentRefunds` can tell our refund from any
      other on the payment after a lost answer.

      Observed against the real Razorpay TEST API (2026-10-16): a second create with a receipt
      already used is refused, `400 BAD_REQUEST_ERROR "Duplicate receipt found for this refund
      request."`, on the same payment and on any other payment of the account, and of five
      creates sent at the same instant exactly one succeeded. So a resend under the same key
      cannot make a second refund. It is still not the only guard: a NEW key (a new refund row,
      or a new generation) is a new receipt, so the caller asks first and holds what it cannot
      settle. That refusal reaches the caller as a thrown error, which it treats as "unknown"
      and settles by asking - the right reading, since it proves a refund under this key exists.
    */
    const key = input.idempotencyKey?.slice(0, 40);
    const notes: Record<string, string> = {};
    if (input.reason) notes.reason = input.reason;
    if (key) notes.etg_refund_key = key;
    // Sent once. A timeout here is an unknown outcome the caller settles by asking
    // (`findPaymentRefunds`), never by sending again.
    const refund = await this.call('money', 'refund', (c) =>
      c.payments
        .refund(input.providerRef, {
          amount: input.amountMinor,
          notes,
          ...(key ? { receipt: key } : {}),
        })
        .catch(rethrowRazorpay),
    );
    return { providerRef: refund.id, status: razorpayRefundStatus(refund.status) };
  }

  /**
   * Every refund Razorpay holds against a payment - the read that settles a lost refund answer.
   *
   * `payments.fetchMultipleRefund` pages at 100; a ticket payment with more refunds than that is
   * not one we can make, so one page is the whole answer. Errors are NOT swallowed: "Razorpay
   * did not answer" must stay distinguishable from "Razorpay has no refund".
   *
   * ── AN ORDER ID IS NOT A PAYMENT ID ──────────────────────────────────────────────
   * A payment confirmed without Razorpay's payment id keeps the ORDER id as its reference (QA's
   * mock-settled bookings ETG-IND-2026-000013/14/15 did). Razorpay answers a refund lookup by
   * order id with `400 "order_... is not a valid id"`, and the console said the provider "could
   * not be asked" for ever. So an order id is resolved to the order's payments first. An order
   * Razorpay holds no captured payment for has nothing to refund and nothing refunded, and that
   * is said plainly instead of being reported as "no refund", which would invite a resend.
   */
  async findPaymentRefunds(paymentRef: string): Promise<ProviderRefundRecord[]> {
    if (paymentRef.startsWith('order_')) {
      const payments = await this.call('read', 'fetchOrderPayments', (c) =>
        c.orders.fetchPayments(paymentRef).catch(rethrowRazorpay),
      );
      const paid = (payments.items ?? []).filter((p) =>
        ['captured', 'refunded'].includes(String(p.status)),
      );
      if (paid.length === 0) {
        // Its own type, not a generic failure: Razorpay answered, and the answer is "nothing paid".
        throw new PaymentNotCapturedError(
          paymentRef,
          `Razorpay holds no captured payment for order ${paymentRef}: nothing was paid on it, so there is nothing to refund. Do not send this refund; check how the booking was confirmed.`,
        );
      }
      const lists = await Promise.all(paid.map((p) => this.findPaymentRefunds(String(p.id))));
      return lists.flat();
    }
    const page = await this.call('read', 'fetchRefunds', (c) =>
      c.payments.fetchMultipleRefund(paymentRef, { count: 100 }).catch(rethrowRazorpay),
    );
    return (page.items ?? []).map((r) => {
      const noteKey = (r.notes as Record<string, unknown> | undefined)?.etg_refund_key;
      return {
        refundRef: r.id,
        amountMinor: Number(r.amount ?? 0),
        status: razorpayRefundStatus(r.status),
        idempotencyKey:
          (typeof r.receipt === 'string' && r.receipt) ||
          (typeof noteKey === 'string' && noteKey) ||
          null,
        createdAt: typeof r.created_at === 'number' ? new Date(r.created_at * 1000) : null,
      };
    });
  }

  /**
   * Verify a Razorpay Checkout success signature: HMAC-SHA256 of "order_id|payment_id"
   * keyed by the API key secret, timing-safe compared to razorpay_signature. This is the
   * synchronous integrity check; the signed webhook remains the authoritative confirmation.
   */
  verifyCheckoutSignature(input: CheckoutVerifyInput): boolean {
    const expected = createHmac('sha256', this.keySecret)
      .update(`${input.orderId}|${input.paymentId}`)
      .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(input.signature ?? '');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Every payment Razorpay holds against an order — the recovery lookup.
   *
   * `orders.fetchPayments` is answerable from the order id alone, which is all we have
   * before a webhook lands. Errors are deliberately NOT swallowed into an empty list: the
   * caller must be able to tell "Razorpay says nobody paid" from "Razorpay did not answer",
   * and an empty array would make a timeout look like an abandoned cart.
   */
  async findOrderPayments(orderId: string): Promise<PaymentStatusResult[]> {
    const res = await this.call('read', 'fetchOrderPayments', (c) =>
      c.orders.fetchPayments(orderId),
    );
    return (res.items ?? []).map((p) => ({
      providerRef: String(p.id),
      status: mapPaymentStatus(String(p.status)),
      amountMinor: Number(p.amount),
      currency: String(p.currency),
      rawStatus: String(p.status),
      orderId: p.order_id ? String(p.order_id) : null,
      createdAt: typeof p.created_at === 'number' ? new Date(p.created_at * 1000) : null,
    }));
  }

  /**
   * The fee Razorpay kept on a payment, GST included (`fee`; `tax` is the GST part). A READ, used
   * when an organizer cancels a paid show and bears that fee. A ref that is an order is resolved
   * to its one captured payment, the way `findPaymentRefunds` resolves it.
   */
  async getProcessingFee(paymentRef: string): Promise<ProcessingFeeLookup> {
    if (paymentRef.startsWith('order_')) {
      const page = await this.call('read', 'fetchOrderPayments', (c) =>
        c.orders.fetchPayments(paymentRef).catch(rethrowRazorpay),
      );
      const one = onlyCapturedRazorpayPayment(
        paymentRef,
        (page.items ?? []) as unknown as RazorpayPaymentFee[],
      );
      return 'reason' in one ? { kind: 'NOT_YET', reason: one.reason } : razorpayProcessingFee(one);
    }
    const p = await this.call('read', 'fetchPayment', (c) => c.payments.fetch(paymentRef));
    return razorpayProcessingFee(p as unknown as RazorpayPaymentFee);
  }

  /** Fetch a payment's current authoritative state (used by the verify endpoint + reconcile). */
  async getPayment(providerRef: string): Promise<PaymentStatusResult> {
    const p = await this.call('read', 'fetchPayment', (c) => c.payments.fetch(providerRef));
    return {
      providerRef: p.id,
      status: mapPaymentStatus(String(p.status)),
      amountMinor: Number(p.amount),
      currency: String(p.currency),
      rawStatus: String(p.status),
      orderId: p.order_id ? String(p.order_id) : null,
      createdAt: typeof p.created_at === 'number' ? new Date(p.created_at * 1000) : null,
    };
  }

  /**
   * Every order Razorpay holds under this receipt (we set receipt = booking id), newest first.
   *
   * The read that settles an order creation whose answer was lost: if the timed-out call did
   * create an order, a retry finds it here and reuses it instead of opening a second one.
   * Failures are normalized and thrown, never turned into an empty list: "no order" permits a
   * new one, "could not ask" must not.
   */
  async findOrdersByReceipt(receipt: string): Promise<ProviderOrderRecord[]> {
    const page = await this.call('read', 'findOrdersByReceipt', (c) =>
      c.orders.all({ receipt, count: 10 }),
    ).catch((err: unknown) => {
      throw razorpayOrderError(err, 'look up the order');
    });
    const items = ((page as { items?: unknown[] } | undefined)?.items ?? []) as Array<{
      id?: unknown;
      amount?: unknown;
      currency?: unknown;
      status?: unknown;
      receipt?: unknown;
      created_at?: unknown;
    }>;
    return items
      .filter((o) => typeof o.id === 'string' && o.id !== '')
      .map((o) => ({
        orderId: String(o.id),
        amountMinor: Number(o.amount),
        currency: String(o.currency ?? ''),
        status: String(o.status ?? ''),
        receipt: typeof o.receipt === 'string' ? o.receipt : null,
        createdAt: typeof o.created_at === 'number' ? new Date(o.created_at * 1000) : null,
      }))
      .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
  }

  /**
   * Verify the webhook signature against the RAW body and normalize the full event for
   * the durable pipeline. Razorpay bodies carry no globally-unique event id, so `id` is
   * left empty — the ingest service derives a stable dedup key from type + entity + hash.
   */
  verifySignedEnvelope(input: WebhookInput): WebhookEnvelope {
    const expected = createHmac('sha256', this.webhookSecret).update(input.rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(input.signature ?? '');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'Invalid webhook signature.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const body = JSON.parse(input.rawBody) as {
      event?: string;
      created_at?: number;
      payload?: unknown;
      account_id?: string;
    };
    return {
      id: '',
      type: body.event ?? 'unknown',
      createdAt: body.created_at ?? 0,
      account: body.account_id ?? null,
      object: body.payload ?? {},
    };
  }

  // ─── Route (marketplace transfers to Linked Accounts) ───

  async createTransfer(input: TransferInput): Promise<TransferOutcome> {
    if (!this.routeEnabled) {
      throw new AppException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'Razorpay Route is not enabled (RAZORPAY_ROUTE_ENABLED=false).',
        HttpStatus.CONFLICT,
      );
    }
    try {
      // Sent once; a timeout is INDETERMINATE below and is settled by reading, never resent.
      const transfer = await this.call('money', 'createTransfer', (c) =>
        c.transfers.create({
          account: input.destinationAccountId,
          amount: input.amountMinor,
          currency: input.currency.toUpperCase(),
          ...(input.metadata ? { notes: input.metadata } : {}),
        }),
      );
      /*
        ACCEPTED, not COMPLETED. A successful `transfers.create` proves Razorpay took the
        instruction. It does not prove the organizer has the money.
      */
      return { kind: 'ACCEPTED', transferId: transfer.id, raw: { id: transfer.id } };
    } catch (err) {
      /*
        Always INDETERMINATE, and that is a statement about our evidence rather than about
        Razorpay. Its error taxonomy for Route is not evidenced anywhere here, so a refusal and
        a timeout are indistinguishable - and the costs are not symmetric. See
        `razorpayTransferFailure`.
      */
      return razorpayTransferFailure(err);
    }
  }

  /**
   * Route: transfer part of a CAPTURED payment to a linked account, ON HOLD.
   *
   * POST /v1/payments/:id/transfers with `on_hold: true` and no `on_hold_until`, which Razorpay
   * documents as "on hold indefinitely": the money sits with Razorpay, earmarked for the
   * organizer, until `setRouteTransferHold(id, false)` releases it after the event and the
   * holding period. The platform never has to hold the money in its own balance.
   *
   * Every failure is INDETERMINATE for the same reason as `createTransfer`: Razorpay's Route
   * error taxonomy is not evidenced here. One payment has at most one Route transfer (the caller
   * keeps a unique row per payment), so a lost answer is resolved by reading the payment's
   * transfers, never by asking again.
   */
  async createHeldPaymentTransfer(input: {
    paymentRef: string;
    linkedAccountId: string;
    amountMinor: number;
    currency: string;
    notes?: Record<string, string>;
  }): Promise<
    { kind: 'ACCEPTED'; transferId: string; raw: unknown } | { kind: 'INDETERMINATE'; raw: unknown }
  > {
    if (!this.routeEnabled) {
      return { kind: 'INDETERMINATE', raw: { message: 'RAZORPAY_ROUTE_ENABLED is false' } };
    }
    try {
      const res = (await this.call('money', 'createPaymentTransfer', (c) =>
        c.payments.transfer(input.paymentRef, {
          transfers: [
            {
              account: input.linkedAccountId,
              amount: input.amountMinor,
              currency: input.currency.toUpperCase(),
              on_hold: true,
              ...(input.notes ? { notes: input.notes } : {}),
            } as never,
          ],
        }),
      )) as unknown as { items?: Array<{ id?: string }> };
      const id = res?.items?.[0]?.id;
      if (!id) return { kind: 'INDETERMINATE', raw: { message: 'no transfer id in the answer' } };
      return { kind: 'ACCEPTED', transferId: id, raw: { id } };
    } catch (err) {
      return { kind: 'INDETERMINATE', raw: redactProviderError(err) };
    }
  }

  /**
   * Route: release (or re-apply) the settlement hold on a transfer. PATCH /v1/transfers/:id.
   * RELEASED only when Razorpay's answer itself says `on_hold` is now false.
   */
  async setRouteTransferHold(
    transferId: string,
    onHold: boolean,
  ): Promise<{ kind: 'CONFIRMED'; raw: unknown } | { kind: 'INDETERMINATE'; raw: unknown }> {
    try {
      const t = (await this.call('money', 'editTransfer', (c) =>
        c.transfers.edit(transferId, { on_hold: onHold } as never),
      )) as unknown as { on_hold?: boolean | 0 | 1 };
      const nowHeld = t?.on_hold === true || t?.on_hold === 1;
      return nowHeld === onHold
        ? { kind: 'CONFIRMED', raw: { id: transferId, on_hold: nowHeld } }
        : { kind: 'INDETERMINATE', raw: { id: transferId, on_hold: t?.on_hold ?? null } };
    } catch (err) {
      return { kind: 'INDETERMINATE', raw: redactProviderError(err) };
    }
  }

  /** Route: read one transfer's status, hold and settlement state. Read only. */
  async getRouteTransfer(transferId: string): Promise<{
    status: string | null;
    settlementStatus: string | null;
    onHold: boolean | null;
    amountMinor: number | null;
    amountReversedMinor: number | null;
  }> {
    const t = (await this.call('read', 'fetchTransfer', (c) =>
      c.transfers.fetch(transferId),
    )) as unknown as {
      status?: unknown;
      settlement_status?: unknown;
      on_hold?: unknown;
      amount?: unknown;
      amount_reversed?: unknown;
    };
    return {
      status: typeof t?.status === 'string' ? t.status : null,
      settlementStatus: typeof t?.settlement_status === 'string' ? t.settlement_status : null,
      onHold:
        t?.on_hold === true || t?.on_hold === 1
          ? true
          : t?.on_hold === false || t?.on_hold === 0
            ? false
            : null,
      amountMinor: Number.isInteger(t?.amount) ? (t.amount as number) : null,
      amountReversedMinor: Number.isInteger(t?.amount_reversed)
        ? (t.amount_reversed as number)
        : null,
    };
  }

  /**
   * Reverse a transfer, reporting only what Razorpay's answer proves.
   *
   * ── WHY THIS NEVER RETURNS CONFIRMED ───────────────────────────────────────────
   * `RazorpayReversal` carries `id`, `transfer_id`, `amount`, `currency` and `created_at` - and
   * NO status field, and nothing equivalent to Stripe's `balance_transaction`. So a successful
   * call proves Razorpay ACCEPTED the operation and gave us a reference. It does not prove the
   * money came back.
   *
   * This used to return a hardcoded `COMPLETED`, which wrote "money recovered" into the ledger
   * on the strength of a response that cannot say so.
   *
   * Completion arrives later, from the `transfer.reversed` webhook or from reconciliation
   * reading the transfer's cumulative `amount_reversed`, which IS authoritative. That is why not
   * knowing whether Route reversals are synchronous does not block this: we never depended on
   * the synchronous answer to prove completion.
   */
  async reverseTransfer(input: TransferReversalInput): Promise<ReversalOutcome> {
    if (input.amountMinor == null) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Razorpay transfer reversals require an explicit amount.',
        HttpStatus.BAD_REQUEST,
      );
    }
    try {
      // The SDK types reverse() as an overloaded promise|callback signature; cast the result.
      const amount = input.amountMinor;
      const reversal = (await this.call(
        'money',
        'reverseTransfer',
        (c) => c.transfers.reverse(input.transferId, { amount }) as Promise<unknown>,
      )) as { id?: string };
      if (typeof reversal?.id !== 'string' || reversal.id === '') {
        // A 200 with no reference is not acceptance we can act on, or later reconcile by.
        return { kind: 'INDETERMINATE', raw: { reason: 'no reversal id in response' } };
      }
      return { kind: 'ACCEPTED', reversalId: reversal.id, raw: reversal };
    } catch (err) {
      return razorpayReversalFailure(err);
    }
  }

  /**
   * What Razorpay says has been reversed on this transfer, in total.
   *
   * The authoritative figure, and the reason not knowing whether Route reversals are synchronous
   * does not block us: `amount_reversed` is "Amount reversed from this transfer for refunds" and
   * accumulates, while the transfer's own status distinguishes `partially_reversed` from
   * `reversed`. An attempt stuck at UNKNOWN is resolved by reading this, never by asking for the
   * reversal again.
   */
  /**
   * What Razorpay says came back out of one transfer.
   *
   * ── WHY AN UNREADABLE RESPONSE THROWS RATHER THAN READING AS ZERO ─────────────────
   * This used to substitute 0 when `amount_reversed` was missing or not a number. That is a
   * fabricated money fact, and it fails OPEN: the reconciliation engine compares cumulative
   * figures, so a 0 against a record that also says 0 reconciles as AGREES - "the provider
   * confirms nothing was reversed" - when in truth nothing was ever read. If Razorpay changed
   * its response shape, omitted the field, or wrapped the entity, we would record positive
   * confirmation that money had not moved.
   *
   * The engine cannot defend against this: it validates the number it is given, and a plausible
   * 0 passes every check. So the adapter has to refuse instead.
   *
   * Throwing is the safe outcome because the sweeper turns it into PROVIDER_UNREACHABLE, which
   * means "we could not ask" and draws no conclusion at all. A 0 we invented is worse than no
   * answer, and this matters more now that a scheduled worker can ask unattended.
   *
   * Stripe needs none of this - its SDK types `amount_reversed` as a required number. Razorpay's
   * client returns an untyped object and Route is not enabled on our test account, so this
   * response shape has never actually been observed. See the sandbox questions in the reversal
   * documentation.
   */
  async getTransferReversalState(transferId: string): Promise<TransferReversalState> {
    const transfer = (await this.call('read', 'fetchTransfer', (c) =>
      c.transfers.fetch(transferId),
    )) as unknown as {
      amount_reversed?: unknown;
      status?: unknown;
    };
    const reversed = transfer?.amount_reversed;
    if (!Number.isInteger(reversed) || (reversed as number) < 0) {
      throw new AppException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'Razorpay did not report a readable reversed amount for this transfer.',
        HttpStatus.BAD_GATEWAY,
        // The transfer id only. The response may carry account detail that is not ours to log.
        { transferId, field: 'amount_reversed' },
      );
    }
    const status = typeof transfer?.status === 'string' ? transfer.status : null;
    return {
      transferId,
      amountReversedMinor: reversed as number,
      /*
        Razorpay's documented terminal status for a wholly reversed transfer. A partial reversal
        is expected to leave the status alone and move `amount_reversed` only - expected, not
        proven, which is why `fullyReversed` is never the thing the ledger acts on. The amount is.
      */
      fullyReversed: status === 'reversed',
      providerStatusRaw: status,
    };
  }

  // ─── Route linked-account onboarding (v2 API). Errors are rethrown as Razorpay sent them;
  // RazorpayLinkedAccountService turns them into organizer-facing words. ───

  /** POST /v2/accounts (type "route"). Not idempotent on Razorpay's side: see the service. */
  async createLinkedAccount(body: Record<string, unknown>): Promise<RouteAccountAnswer> {
    const a = (await this.call('money', 'createLinkedAccount', (c) =>
      c.accounts.create(body as never),
    )) as unknown as { id?: string; status?: string };
    return { id: String(a?.id ?? ''), status: a?.status ?? null };
  }

  /** PATCH /v2/accounts/:id - correct saved details after Razorpay asked for a clarification. */
  async editLinkedAccount(
    accountId: string,
    body: Record<string, unknown>,
  ): Promise<RouteAccountAnswer> {
    const a = (await this.call('money', 'editLinkedAccount', (c) =>
      c.accounts.edit(accountId, body as never),
    )) as unknown as { id?: string; status?: string };
    return { id: String(a?.id ?? accountId), status: a?.status ?? null };
  }

  /** GET /v2/accounts/:id - the `reference_id` we set at creation (our organization id). */
  async getLinkedAccountReference(accountId: string): Promise<string | null> {
    const a = (await this.call('read', 'fetchLinkedAccount', (c) =>
      c.accounts.fetch(accountId),
    )) as unknown as { reference_id?: unknown };
    return typeof a?.reference_id === 'string' ? a.reference_id : null;
  }

  /** POST /v2/accounts/:id/stakeholders (one per Route account). */
  async createStakeholder(
    accountId: string,
    body: Record<string, unknown>,
  ): Promise<{ id: string }> {
    const st = (await this.call('money', 'createStakeholder', (c) =>
      c.stakeholders.create(accountId, body as never),
    )) as unknown as { id?: string };
    return { id: String(st?.id ?? '') };
  }

  /** PATCH /v2/accounts/:id/stakeholders/:sid */
  async editStakeholder(
    accountId: string,
    stakeholderId: string,
    body: Record<string, unknown>,
  ): Promise<{ id: string }> {
    const st = (await this.call('money', 'editStakeholder', (c) =>
      c.stakeholders.edit(accountId, stakeholderId, body as never),
    )) as unknown as { id?: string };
    return { id: String(st?.id ?? stakeholderId) };
  }

  /** POST /v2/accounts/:id/products {product_name: "route", tnc_accepted: true}. */
  async requestRouteProduct(accountId: string): Promise<RouteProductAnswer> {
    const p = await this.call('money', 'requestRouteProduct', (c) =>
      c.products.requestProductConfiguration(accountId, {
        product_name: 'route',
        tnc_accepted: true,
      } as never),
    );
    return routeProductAnswer(p);
  }

  /** PATCH /v2/accounts/:id/products/:pid - settlement bank details and tnc_accepted. */
  async updateRouteProduct(
    accountId: string,
    productId: string,
    body: Record<string, unknown>,
  ): Promise<RouteProductAnswer> {
    const p = await this.call('money', 'updateRouteProduct', (c) =>
      c.products.edit(accountId, productId, body as never),
    );
    return routeProductAnswer(p);
  }

  /** GET /v2/accounts/:id/products/:pid - activation_status and open requirements. Read only. */
  async getRouteProduct(accountId: string, productId: string): Promise<RouteProductAnswer> {
    const p = await this.call('read', 'fetchRouteProduct', (c) =>
      c.products.fetch(accountId, productId),
    );
    return routeProductAnswer(p);
  }

  /** Fetch a Linked Account and map its KYC/activation state to our snapshot. */
  async getConnectedAccount(accountId: string): Promise<ConnectedAccountSnapshot> {
    const acc = (await this.call('read', 'fetchAccount', (c) =>
      c.accounts.fetch(accountId),
    )) as unknown as {
      id: string;
      status?: string;
      email?: string;
    };
    const activated = acc.status === 'activated';
    return {
      accountId: acc.id,
      // Razorpay Linked Account statuses: created | activated | needs_clarification | suspended.
      detailsSubmitted: acc.status !== 'created',
      chargesEnabled: activated,
      payoutsEnabled: activated,
      requirementsCurrentlyDue: acc.status === 'needs_clarification' ? ['kyc.clarification'] : [],
      disabledReason: acc.status === 'suspended' ? 'suspended' : null,
      defaultCurrency: 'inr',
      country: 'IN',
    };
  }

  /**
   * Map Razorpay event names to our two settlement outcomes. Any other event
   * (e.g. `order.paid`, `refund.processed`) is intentionally rejected with a 4xx
   * so handleWebhook — which only understands succeeded/failed — never mis-routes.
   */
  private mapEventType(event: string | undefined): PaymentEvent['type'] {
    if (event === 'payment.captured') return 'payment.succeeded';
    if (event === 'payment.failed') return 'payment.failed';
    throw new AppException(
      ErrorCodes.PAYMENT_WEBHOOK_INVALID,
      `Unhandled Razorpay event: ${event ?? 'unknown'}.`,
      HttpStatus.BAD_REQUEST,
    );
  }

  private resolveBookingId(body: RazorpayWebhookBody): string | undefined {
    const fromPaymentNotes = body.payload?.payment?.entity?.notes?.bookingId;
    if (fromPaymentNotes != null) return String(fromPaymentNotes);
    const fromOrderNotes = body.payload?.order?.entity?.notes?.bookingId;
    if (fromOrderNotes != null) return String(fromOrderNotes);
    // Order receipt is set to the bookingId at creation time.
    const receipt = body.payload?.order?.entity?.receipt;
    return receipt != null ? String(receipt) : undefined;
  }
}

/** The parts of the SDK's axios instance we touch. Absent when the SDK is mocked in a test. */
interface AxiosLike {
  defaults?: { timeout?: number };
  interceptors?: {
    response?: { use?: (ok: undefined, fail: (err: unknown) => Promise<never>) => unknown };
  };
}

/**
 * A Razorpay SDK client whose HTTP calls give up after `timeoutMs`.
 *
 * ── WHY THE SDK NEEDS HELP ───────────────────────────────────────────────────────────
 * The SDK (2.9.x) creates its axios instance with no timeout and offers no option for one, so
 * the bound is set on that instance after construction (`api.rq`, the same instance the SDK
 * calls through).
 *
 * It also cannot report a failure that has no HTTP answer: its `normalizeError` reads
 * `err.response.status` and, with no response, throws a TypeError that has lost the cause. The
 * interceptor runs before that, and gives a no-answer failure a response-shaped wrapper whose
 * error code says which kind it was (timeout or connection). Only the network error CODE
 * survives - never the message, which can carry the request URL.
 */
export function boundRazorpayClient(keyId: string, keySecret: string, timeoutMs: number): Razorpay {
  const client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  const rq = (client as unknown as { api?: { rq?: AxiosLike } }).api?.rq;
  if (rq?.defaults) rq.defaults.timeout = timeoutMs;
  rq?.interceptors?.response?.use?.(undefined, (err: unknown) => Promise.reject(tagNoAnswer(err)));
  return client;
}

/**
 * A no-answer failure (as `tagNoAnswer` shaped it, after the SDK's normalizeError) as the
 * normalized payment error: PROVIDER_TIMEOUT or PROVIDER_UNAVAILABLE. Null for anything else.
 */
function noAnswerError(err: unknown, operation: string): PaymentProviderError | null {
  if (err instanceof Error || !err || typeof err !== 'object') return null;
  const e = err as { statusCode?: unknown; error?: { code?: unknown } };
  if (typeof e.statusCode === 'number') return null;
  if (e.error?.code === RAZORPAY_NO_ANSWER.timeout) {
    return new PaymentProviderError(
      PaymentErrorCode.PROVIDER_TIMEOUT,
      `Razorpay did not answer ${operation} in time.`,
      'razorpay',
      err,
    );
  }
  if (e.error?.code === RAZORPAY_NO_ANSWER.connection) {
    return new PaymentProviderError(
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
      `Razorpay could not be reached for ${operation}.`,
      'razorpay',
      err,
    );
  }
  return null;
}

/** Leave an HTTP answer alone; turn "no answer" into something the SDK can normalize. */
export function tagNoAnswer(err: unknown): unknown {
  const e = err as { response?: unknown; code?: unknown; message?: unknown } | null | undefined;
  if (!e || typeof e !== 'object' || e.response) return err;
  const timedOut =
    isTimeoutCode(e.code) || (typeof e.message === 'string' && /timeout/i.test(e.message));
  const networkCode = typeof e.code === 'string' && /^[A-Z_]{2,40}$/.test(e.code) ? e.code : null;
  return {
    response: {
      status: undefined,
      data: {
        error: {
          code: timedOut ? RAZORPAY_NO_ANSWER.timeout : RAZORPAY_NO_ANSWER.connection,
          description: timedOut
            ? 'No answer from Razorpay within the timeout.'
            : `No answer from Razorpay (${networkCode ?? 'connection failed'}).`,
        },
      },
    },
  };
}

/**
 * Rethrow a Razorpay SDK rejection as an Error that says what Razorpay said.
 *
 * The SDK rejects with a plain `{ statusCode, error: { code, description } }` object, not an
 * Error, and on a network failure with a TypeError from reading `err.response.status`. The
 * orchestrator turns a non-Error into `String(err)`, so every Razorpay refusal reached the
 * attempt history and the admin console as "[object Object]".
 */
function rethrowRazorpay(err: unknown): never {
  if (err instanceof Error) throw err;
  // No answer at all: left for `call` to normalize as a timeout or an unreachable provider.
  if (noAnswerError(err, 'call') !== null) throw err;
  const e = err as { statusCode?: unknown; error?: { code?: unknown; description?: unknown } };
  const status = typeof e?.statusCode === 'number' ? e.statusCode : 'error';
  const code = typeof e?.error?.code === 'string' ? e.error.code : 'UNKNOWN';
  const description =
    typeof e?.error?.description === 'string' ? e.error.description : 'no description';
  throw new Error(`Razorpay ${status} ${code}: ${description}`);
}

/**
 * A failed order creation as the normalized payment error every caller already understands.
 *
 * ── THE 500 THIS REMOVES ─────────────────────────────────────────────────────────────
 * `orders.create` was the one Razorpay call with no error handling, and the SDK rejects in two
 * shapes, neither a PaymentProviderError:
 *   - an HTTP answer: a plain `{ statusCode, error: { code, description } }` object;
 *   - NO answer (connection reset, DNS, a dropped keep-alive socket): the SDK's own
 *     `normalizeError` reads `err.response.status` from an axios error that has no response,
 *     and throws `TypeError: Cannot read properties of undefined (reading 'status')`.
 * Either reached the exception filter as an unknown error, so a transient network blip at the
 * moment of "Pay" was a bare 500 "Something went wrong" - with no order recorded, so the
 * buyer's retry simply worked. Normalized, the same blip is a 503 that says to try again, and the
 * normalized code reaches the log and Sentry.
 *
 * The cause is kept for logging only (never serialised to a client).
 */
export function razorpayOrderError(
  err: unknown,
  what: string = 'create the order',
): PaymentProviderError {
  if (err instanceof PaymentProviderError) return err;
  const e = err as { statusCode?: unknown; error?: { code?: unknown } } | null | undefined;
  const status = typeof e?.statusCode === 'number' ? e.statusCode : null;
  if (status === null) {
    /*
      No HTTP answer at all. A timeout (our client's bound fired) is PROVIDER_TIMEOUT: the
      request was sent and Razorpay may have acted on it. Anything else (connection refused or
      reset, DNS) is PROVIDER_UNAVAILABLE. Both are transient, and both leave the outcome
      unknown, so the order service checks for an order under this receipt before making another.
    */
    if (e?.error?.code === RAZORPAY_NO_ANSWER.timeout) {
      return new PaymentProviderError(
        PaymentErrorCode.PROVIDER_TIMEOUT,
        `Razorpay did not answer in time to ${what}.`,
        'razorpay',
        err,
      );
    }
    return new PaymentProviderError(
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
      `Razorpay could not be reached to ${what}.`,
      'razorpay',
      err,
    );
  }
  const providerCode = typeof e?.error?.code === 'string' ? e.error.code : 'UNKNOWN';
  const code =
    status === 401 || status === 403
      ? PaymentErrorCode.AUTHENTICATION_FAILED
      : status === 429 || status >= 500
        ? PaymentErrorCode.PROVIDER_UNAVAILABLE
        : PaymentErrorCode.INVALID_REQUEST;
  // Status and Razorpay's code only: the description can echo what was sent.
  return new PaymentProviderError(
    code,
    `Razorpay refused to ${what} (HTTP ${status} ${providerCode}).`,
    'razorpay',
    err,
  );
}

/*
  Only `processed` means the money went back. A Razorpay refund is normally `pending` when
  created and is settled later — reported by `refund.processed` or `refund.failed` — so calling
  a pending refund COMPLETED told the customer, the credit note and the books that money had
  moved when Razorpay could still fail it.
*/
function razorpayRefundStatus(status: string): RefundResult['status'] {
  if (status === 'processed') return 'COMPLETED';
  if (status === 'failed') return 'FAILED';
  return 'PROCESSING';
}

/** Map a Razorpay payment.status to our normalized lifecycle status. */
function mapPaymentStatus(status: string): PaymentStatusResult['status'] {
  switch (status) {
    case 'captured':
      return 'CAPTURED';
    case 'authorized':
      return 'AUTHORIZED';
    case 'refunded':
      return 'REFUNDED';
    case 'failed':
      return 'FAILED';
    default:
      return 'REQUIRES_PAYMENT';
  }
}

function requireKey(config: ConfigService, key: string): string {
  const value = config.get<string>(key);
  if (!value) {
    throw new Error(
      `Razorpay requires ${key} to be set. ` +
        `Use Razorpay test keys for sandbox, live keys for production.`,
    );
  }
  return value;
}

export interface RouteAccountAnswer {
  id: string;
  status: string | null;
}

export interface RouteProductAnswer {
  id: string;
  activationStatus: string | null;
  /** Razorpay's requirements[] as sent; the caller keeps field_reference + reason_code only. */
  requirements: unknown[];
}

function routeProductAnswer(raw: unknown): RouteProductAnswer {
  const p = (raw ?? {}) as { id?: unknown; activation_status?: unknown; requirements?: unknown };
  return {
    id: typeof p.id === 'string' ? p.id : '',
    activationStatus: typeof p.activation_status === 'string' ? p.activation_status : null,
    requirements: Array.isArray(p.requirements) ? p.requirements : [],
  };
}
