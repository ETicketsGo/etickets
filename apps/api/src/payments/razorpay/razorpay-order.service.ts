import { isReservedEmail } from '@eticketsgo/shared-types';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PaymentAttemptStatus,
  PaymentStatus,
  type MarketplaceSplit,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { AppException, ErrorCodes } from '../../common/errors';
import type { RequestUser } from '../../common/decorators';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import { RazorpayMethodsService } from './razorpay-methods.service';
import { checkoutTimeoutSeconds, MIN_CHECKOUT_SECONDS } from './checkout-window';
import { logProviderFailure } from '../provider/provider-call-log';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import {
  CEILING_GRACE_MS,
  providerTimeouts,
  type ProviderTimeouts,
} from '../provider/provider-timeouts';
import type { PaymentProvider, ProviderOrderRecord } from '../provider/payment-provider.interface';
import {
  OrderAttemptsService,
  outcomeUnknown,
  setupUnconfirmed,
  type OrderAttempt,
} from '../order-attempts/order-attempts.service';
import type { Prisma } from '@prisma/client';

/**
 * Where code before the attempt table noted a lost order-creation answer, in the payment's
 * `metadata`. Read only, to adopt such a note as an UNCERTAIN attempt; never written any more.
 */
export const ORDER_UNCERTAIN_KEY = 'razorpayOrderUncertainSince';

/**
 * How far before an attempt was written an order under its receipt may claim to be created and
 * still be its order: Razorpay's clock against ours. Older orders under the same receipt belong
 * to earlier attempts whose orders were stored and later closed.
 */
export const ORDER_CLOCK_SKEW_MS = 120_000;

/** Booking shape the order flow needs (loaded by PaymentsService.createIntent). */
export interface RazorpayBookingContext {
  id: string;
  currency: string;
  totalMinor: number;
  buyerName: string;
  buyerEmail: string;
  userId: string | null;
  /** When the seats stop being held. Sets Checkout's timeout; absent only in older callers. */
  holdExpiresAt?: Date;
}

/** Client-safe Razorpay Checkout payload (NEVER contains the key secret). */
export interface RazorpayCheckoutPayload {
  providerRef: string;
  clientActionUrl: string;
  status: 'REQUIRES_PAYMENT';
  provider: 'razorpay';
  razorpay: {
    keyId: string;
    orderId: string;
    amountMinor: number;
    currency: string;
    name: string;
    description: string;
    prefill: { name: string; email?: string; contact?: string };
    callbackUrl: string;
    /**
     * The account currently offers UPI, so the storefront may lead Checkout with "Pay by any
     * UPI App" (QR on desktop, intent on mobile). False whenever that is not KNOWN to be true.
     */
    upiEnabled: boolean;
    /**
     * Seconds Checkout may stay open: the hold time left, less a safety margin. Passed to
     * Checkout as its `timeout` so the gateway closes before the seats are released.
     */
    timeoutSeconds?: number;
    /** When the seats stop being held, for the countdown beside the payment button. */
    holdExpiresAt?: string;
  };
}

/**
 * India (Razorpay) customer payment flow: create a server-side Order, then verify the
 * synchronous Checkout signature. Charges land on the PLATFORM Razorpay account; the
 * organizer is paid later via Route at settlement (so checkout does NOT require an
 * organizer Linked Account). Tickets are issued ONLY by the authoritative webhook.
 */
@Injectable()
export class RazorpayOrderService {
  /*
    The only positive record that an order was created.

    Before this, the order service logged nothing at all and the webhook processor logged only
    failures - so the evidence that a real payment had been set up existed solely as database
    rows. Diagnosing a first live transaction meant querying tables and hoping you picked the
    right ones. One line naming the provider order and the booking it belongs to is what turns
    that into a search.
  */
  private readonly logger = new Logger(RazorpayOrderService.name);
  private readonly timeouts: ProviderTimeouts;

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PaymentProviderResolver,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly methods: RazorpayMethodsService,
    private readonly attempts: OrderAttemptsService,
  ) {
    this.timeouts = providerTimeouts(config);
  }

  /** Create (or return the existing pending) Razorpay Order for an INR booking. */
  async createOrder(
    booking: RazorpayBookingContext,
    split: MarketplaceSplit,
    metadata: Record<string, string>,
  ): Promise<RazorpayCheckoutPayload> {
    /*
      Refused before any order exists when there is not time left to pay. An order opened now
      could be paid after the seats are released - Razorpay orders cannot be closed - which is
      the 2026-11-25 incident exactly. See `checkout-window.ts`.
    */
    if (booking.holdExpiresAt && checkoutTimeoutSeconds(booking.holdExpiresAt) === 0) {
      throw new AppException(
        ErrorCodes.BOOKING_EXPIRED,
        `Your seats are held for less than ${MIN_CHECKOUT_SECONDS} more seconds, which is not enough time to pay. Please start again to hold them afresh.`,
        HttpStatus.CONFLICT,
        { bookingId: booking.id },
      );
    }
    const existing = await this.prisma.payment.findUnique({ where: { bookingId: booking.id } });
    // Retry-safe: a pending order already exists -> return it, never a second payable order.
    if (existing?.providerOrderId && existing.status === PaymentStatus.PROCESSING) {
      return this.payload(existing.providerOrderId, booking);
    }
    if (!existing) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Payment not found.', HttpStatus.NOT_FOUND);
    }
    const legacy = uncertainSinceOf(existing.metadata);
    if (legacy !== null) {
      await this.attempts.adoptLegacyNote(existing.id, booking.id, 'razorpay', new Date(legacy));
    }

    /*
      ── ONE ORDER PER ATTEMPT, DECIDED BY THE DATABASE ────────────────────────────────
      See OrderAttemptsService. Two "pay" requests at once cannot both start an attempt; a lost
      answer or a crashed request leaves an UNCERTAIN attempt that blocks any new order until
      Razorpay names the order it made.
    */
    const got = await this.attempts.acquire({
      paymentId: existing.id,
      bookingId: booking.id,
      provider: 'razorpay',
      liveOrderId: () => this.liveOrderId(booking.id),
      leaseMs: this.leaseMs(),
      waitMs: this.leaseMs(),
    });
    if (got.kind === 'stored') {
      const live = await this.liveOrderId(booking.id);
      if (live) return this.payload(live, booking);
      throw setupUnconfirmed(booking.id);
    }
    if (got.kind === 'uncertain') return this.reconcile(got.attempt, booking, split, metadata);

    const provider = this.resolver.get('razorpay');
    const startedAt = Date.now();
    let intent: Awaited<ReturnType<typeof provider.createPayment>>;
    try {
      intent = await provider.createPayment({
        bookingId: booking.id,
        amountMinor: booking.totalMinor,
        currency: booking.currency,
        buyerEmail: booking.buyerEmail,
        idempotencyKey: booking.id,
        metadata: { ...metadata, orderAttemptId: got.attempt.id },
      });
    } catch (err) {
      // Provider, operation, duration and the normalized code; joined to the 5xx by correlation id.
      logProviderFailure(this.logger, {
        provider: 'razorpay',
        operation: 'createOrder',
        startedAt,
        error: err,
        bookingId: booking.id,
      });
      if (outcomeUnknown(err)) {
        await this.attempts.markUncertain(got.attempt, errorCode(err));
        throw setupUnconfirmed(booking.id);
      }
      await this.attempts.markRejected(got.attempt, errorCode(err));
      throw err;
    }
    const orderId = intent.providerRef;
    const stored = await this.attempts.resolveCreated(got.attempt, orderId, 'razorpay', (tx) =>
      this.persistOrder(tx, booking, split, metadata, orderId),
    );
    if (!stored) {
      // Our slow call's lease ran out and another path resolved the attempt first.
      const live = await this.liveOrderId(booking.id);
      if (live) return this.payload(live, booking);
      throw setupUnconfirmed(booking.id);
    }
    return this.payload(orderId, booking);
  }

  /**
   * An earlier attempt's answer was lost. Hand back the order Razorpay names for it, or keep
   * the buyer waiting - NEVER a new order on an empty answer.
   *
   * ── WHY AN EMPTY SEARCH IS NOT "NO ORDER" ─────────────────────────────────────────
   * Razorpay's receipt search lags order creation: on QA (test mode, 2026-12-04) an order first
   * appeared 18.5 s after it was made, and a version of this code that believed an empty answer
   * after 6 s made a second order. Nothing bounds that lag, so no waiting period makes an empty
   * answer proof. The attempt stays UNCERTAIN, the buyer is asked to try again in a minute, and
   * the worker keeps looking (OrderAttemptReconciler).
   */
  private async reconcile(
    attempt: OrderAttempt,
    booking: RazorpayBookingContext,
    split: MarketplaceSplit,
    metadata: Record<string, string>,
  ): Promise<RazorpayCheckoutPayload> {
    let orderId: string | null = attempt.status === 'LOCATED' ? attempt.providerOrderId : null;
    if (!orderId) {
      const found = await this.locate(attempt, {
        bookingId: booking.id,
        amountMinor: booking.totalMinor,
        currency: booking.currency,
      }).catch(() => null);
      if (!found) {
        await this.attempts.noteChecked(attempt);
        throw setupUnconfirmed(booking.id);
      }
      orderId = found.orderId;
    }
    const id = orderId;
    const stored = await this.attempts.resolveCreated(attempt, id, 'razorpay', (tx) =>
      this.persistOrder(tx, booking, split, metadata, id),
    );
    const live = stored ? id : await this.liveOrderId(booking.id);
    if (!live) throw setupUnconfirmed(booking.id);
    this.logger.log(
      `razorpay order reused after a lost answer order=${live} booking=${booking.id} attempt=${attempt.id}`,
    );
    return this.payload(live, booking);
  }

  /**
   * The order Razorpay holds for this attempt, or null when it names none (yet). Throws when
   * Razorpay cannot be asked. Used by the buyer's retry and by the worker.
   */
  async locate(
    attempt: Pick<OrderAttempt, 'paymentId' | 'createdAt'>,
    expected: { bookingId: string; amountMinor: number; currency: string },
  ): Promise<ProviderOrderRecord | null> {
    const provider: PaymentProvider = this.resolver.get('razorpay');
    if (typeof provider.findOrdersByReceipt !== 'function') {
      throw new PaymentProviderError(
        PaymentErrorCode.PROVIDER_UNAVAILABLE,
        'Razorpay cannot be asked for the orders under this booking.',
        'razorpay',
      );
    }
    const orders = await provider.findOrdersByReceipt(expected.bookingId);
    const known = await this.attempts.knownOrderIds(attempt.paymentId);
    const since = attempt.createdAt.getTime() - ORDER_CLOCK_SKEW_MS;
    return (
      orders.find(
        (o) =>
          !known.has(o.orderId) &&
          o.amountMinor === expected.amountMinor &&
          o.currency.toUpperCase() === expected.currency.toUpperCase() &&
          (!o.createdAt || o.createdAt.getTime() >= since),
      ) ?? null
    );
  }

  /** The order the payment holds, while it is the live, payable one. */
  private async liveOrderId(bookingId: string): Promise<string | null> {
    const p = await this.prisma.payment.findUnique({ where: { bookingId } });
    return p?.providerOrderId && p.status === PaymentStatus.PROCESSING ? p.providerOrderId : null;
  }

  private async persistOrder(
    tx: Prisma.TransactionClient,
    booking: RazorpayBookingContext,
    split: MarketplaceSplit,
    metadata: Record<string, string>,
    orderId: string,
  ): Promise<void> {
    await tx.payment.update({
      where: { bookingId: booking.id },
      data: {
        status: PaymentStatus.PROCESSING,
        provider: 'razorpay',
        providerRef: orderId,
        providerOrderId: orderId,
        idempotencyKey: booking.id,
        subtotalMinor: split.subtotalMinor,
        taxMinor: split.taxMinor,
        platformFeeMinor: split.platformFeeMinor,
        organizerNetMinor: split.organizerNetMinor,
        // Replaced whole, which also clears any legacy lost-answer note.
        metadata,
      },
    });
  }

  /** One bounded creation plus margin: past this a silent request is presumed gone. */
  private leaseMs(): number {
    return this.timeouts.orderMs + CEILING_GRACE_MS + 2_000;
  }

  /**
   * Verify the Razorpay Checkout success signature. Confirms the returned order matches
   * our stored order and the signature is valid; records the attempt. Idempotent and it
   * NEVER issues tickets — the signed webhook is the authoritative confirmation.
   */
  async verify(
    bookingId: string,
    body: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string },
    user?: RequestUser,
  ): Promise<{ status: 'processing' | 'confirmed'; bookingId: string }> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { payment: true },
    });
    if (!booking?.payment) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Booking/payment not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    if (booking.userId && user && booking.userId !== user.id) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'You cannot verify this booking.',
        HttpStatus.FORBIDDEN,
      );
    }

    // Idempotent: already confirmed → nothing to do.
    if (booking.status === 'CONFIRMED') return { status: 'confirmed', bookingId };

    // The returned order id MUST match the one we created server-side.
    if (booking.payment.providerOrderId !== body.razorpay_order_id) {
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'Razorpay order id does not match the stored order.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const provider = this.resolver.get('razorpay');
    const ok = provider.verifyCheckoutSignature?.({
      orderId: body.razorpay_order_id,
      paymentId: body.razorpay_payment_id,
      signature: body.razorpay_signature,
    });
    if (!ok) {
      await this.prisma.paymentAttempt.create({
        data: {
          paymentId: booking.payment.id,
          status: PaymentAttemptStatus.FAILED,
          providerRef: body.razorpay_payment_id,
        },
      });
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'Invalid Razorpay payment signature.',
        HttpStatus.BAD_REQUEST,
      );
    }

    // Record the verified payment id (the webhook + refunds use it). Idempotent write.
    await this.prisma.payment.update({
      where: { bookingId },
      data: {
        providerPaymentIntentId: body.razorpay_payment_id,
        providerRef: body.razorpay_payment_id,
      },
    });
    await this.prisma.paymentAttempt.create({
      data: {
        paymentId: booking.payment.id,
        status: PaymentAttemptStatus.CREATED,
        providerRef: body.razorpay_payment_id,
      },
    });
    await this.audit.record({
      organizationId: booking.organizationId,
      action: 'RAZORPAY_CHECKOUT_VERIFIED',
      entityType: 'Payment',
      entityId: booking.payment.id,
      metadata: { orderId: body.razorpay_order_id },
    });

    // Do NOT issue tickets here — the webhook is authoritative.
    return { status: 'processing', bookingId };
  }

  private async payload(
    orderId: string,
    booking: RazorpayBookingContext,
  ): Promise<RazorpayCheckoutPayload> {
    const keyId = this.config.getOrThrow<string>('RAZORPAY_KEY_ID');
    // Resolved first, so a misconfigured environment refuses before any network call.
    const callbackUrl = this.checkoutCallbackUrl();
    // Never rejects, exactly like `upiEnabled` below: a prefill is a convenience, and a
    // convenience must not be able to stop somebody paying.
    const contact = await this.buyerPhone(booking.userId);
    // Never rejects: any failure answers false, and Checkout opens with its default methods.
    const upiEnabled = await this.methods.upiEnabled(keyId, booking.currency);
    /*
      Identifiers and money only. No buyer name, email or phone: this line exists to be
      searched and quoted, and a log line is wherever that log is shipped.
    */
    this.logger.log(
      `razorpay order ready order=${orderId} booking=${booking.id} ` +
        `amountMinor=${booking.totalMinor} currency=${booking.currency}`,
    );
    return {
      providerRef: orderId,
      clientActionUrl: orderId,
      status: 'REQUIRES_PAYMENT',
      provider: 'razorpay',
      razorpay: {
        keyId,
        orderId,
        amountMinor: booking.totalMinor,
        currency: booking.currency,
        name: this.config.get<string>('RAZORPAY_CHECKOUT_NAME') ?? 'ETicketsGo',
        description:
          this.config.get<string>('RAZORPAY_CHECKOUT_DESCRIPTION') ?? 'Event ticket purchase',
        /*
          ── THE PHONE FIELD RAZORPAY INSISTS ON ─────────────────────────────────────
          Razorpay Checkout requires a contact number and an email before it will take a
          payment. That is their rule, not ours - we cannot switch it off - but we were only
          prefilling the name and the email, so every buyer typed their own phone number again
          on a screen they had already given it to us on.

          Filled from the account's VERIFIED phone, which is the only one stored: an unverified
          number is never kept, so anything here has been proved to reach this person. A guest
          has no account and no stored number, so Razorpay asks - which is correct, because
          nobody has told us one.
        */
        prefill: {
          name: booking.buyerName,
          // A phone-only account's placeholder is not an address: leave it out.
          ...(isReservedEmail(booking.buyerEmail) ? {} : { email: booking.buyerEmail }),
          ...(contact ? { contact } : {}),
        },
        callbackUrl,
        upiEnabled,
        ...(booking.holdExpiresAt
          ? {
              timeoutSeconds: checkoutTimeoutSeconds(booking.holdExpiresAt),
              holdExpiresAt: booking.holdExpiresAt.toISOString(),
            }
          : {}),
      },
    };
  }

  /**
   * The buyer's own phone number, when the platform has a proved one.
   *
   * Only ever the account's stored `phone`, which is written only after an OTP has been
   * answered - see the account-integrity rules. Never the booking's contact fields, which a
   * guest can type as anything, and never guessed from anywhere else: prefilling a payment
   * screen with a number somebody has not proved is how a stranger's phone ends up on a
   * payment. Null for a guest, and Razorpay asks them for it.
   *
   * Never throws. Everything this saves the buyer is one field of typing, and the cost of
   * getting it wrong would be a checkout that will not open - so a lookup that fails for any
   * reason answers "we do not know", and Razorpay asks, which is what it did before this existed.
   */
  private async buyerPhone(userId: string | null): Promise<string | undefined> {
    if (!userId) return undefined;
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { phone: true, phoneVerifiedAt: true },
      });
      if (!user?.phone || !user.phoneVerifiedAt) return undefined;
      return user.phone;
    } catch {
      return undefined;
    }
  }

  /**
   * Where Razorpay sends the buyer back after paying.
   *
   * ── WHY THIS IS DERIVED RATHER THAN ITS OWN VARIABLE ──────────────────────────────
   * `RAZORPAY_CALLBACK_URL` defaulted to `http://localhost:3000/checkout/razorpay/callback`,
   * and QA duly handed that to Razorpay the moment real keys were added: a customer who
   * paid would have been redirected to a machine that is not theirs, losing the
   * confirmation after the money moved. It failed silently, because a default is not a
   * missing value.
   *
   * That is the THIRD variable on this platform to ship a localhost default — the invite
   * links and the password-reset link were the first two. The pattern is the bug, so this
   * one is derived from the single place that already knows where the customer site lives,
   * and that one place fails loudly when it is unset. One fewer variable to forget.
   *
   * The explicit override remains for the case the derivation cannot cover: a callback
   * that must land somewhere other than the storefront.
   */
  private checkoutCallbackUrl(): string {
    const explicit = this.config.get<string>('RAZORPAY_CALLBACK_URL')?.trim();
    if (explicit) return explicit;

    const site = this.config.get<string>('CUSTOMER_WEB_URL')?.trim();
    if (site) return `${site.replace(/\/+$/, '')}/checkout/razorpay/callback`;

    const appEnv = this.config.get<string>('APP_ENV') ?? 'LOCAL';
    if (['LOCAL', 'DEV'].includes(appEnv)) {
      return 'http://localhost:3000/checkout/razorpay/callback';
    }
    throw new AppException(
      ErrorCodes.INTERNAL,
      'Cannot start a Razorpay payment: neither CUSTOMER_WEB_URL nor RAZORPAY_CALLBACK_URL is set, so the buyer would be returned to localhost after paying.',
      HttpStatus.INTERNAL_SERVER_ERROR,
      { appEnv },
    );
  }
}

/** The normalized code of a failed call, for the attempt record. Never the provider's text. */
function errorCode(err: unknown): string {
  return err instanceof PaymentProviderError
    ? err.code
    : err instanceof Error
      ? err.name
      : 'UNKNOWN';
}

/** When the lost-answer note was written, or null when there is none. */
function uncertainSinceOf(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const raw = (metadata as Record<string, unknown>)[ORDER_UNCERTAIN_KEY];
  if (typeof raw !== 'string') return null;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : null;
}
