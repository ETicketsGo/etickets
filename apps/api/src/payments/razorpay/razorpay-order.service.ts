import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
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
import { RedisService } from '../../redis/redis.service';
import { redisEnvRoot } from '../../common/redis-namespace';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import {
  CEILING_GRACE_MS,
  providerTimeouts,
  type ProviderTimeouts,
} from '../provider/provider-timeouts';
import type { PaymentProvider, ProviderOrderRecord } from '../provider/payment-provider.interface';

/**
 * Where the order service notes that an order creation's answer was lost. Kept in the payment's
 * `metadata` (no schema change); the successful write that follows replaces `metadata` whole,
 * which clears it.
 */
export const ORDER_UNCERTAIN_KEY = 'razorpayOrderUncertainSince';

/**
 * How long after a lost order-creation answer an empty receipt lookup is NOT believed.
 *
 * A timed-out call may still be in flight, and Razorpay's receipt search lags behind order
 * creation: on QA (test mode, 2026-12-04) an order first appeared under its receipt 18.5 s after
 * it was created, and a retry 18 s after a lost answer made a SECOND order with a 6 s window.
 * So for a full minute after a lost answer "no order under this receipt" proves nothing, and the
 * buyer is asked to try again in a minute (the message already says so). Past this window, an
 * empty lookup is believed.
 */
export const UNCERTAIN_SETTLE_EXTRA_MS = 60_000;

/** Compare-and-delete: only the holder of a claim releases it. */
const RELEASE_CLAIM = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/** How often a second "pay" for the same booking looks again while the first is in flight. */
const CLAIM_POLL_MS = 250;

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
    prefill: { name: string; email: string; contact?: string };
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
  /** Claims held by THIS process, for when Redis cannot be asked. */
  private readonly localClaims = new Map<string, { token: string; expiresAt: number }>();
  /** Overridable in tests. */
  protected sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PaymentProviderResolver,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly methods: RazorpayMethodsService,
    @Optional() private readonly redis?: RedisService,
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
    // Retry-safe: a pending order already exists → return it, never a second payable order.
    if (existing?.providerOrderId && existing.status === PaymentStatus.PROCESSING) {
      return this.payload(existing.providerOrderId, booking);
    }

    /*
      ── ONE ORDER CREATION AT A TIME PER BOOKING ──────────────────────────────────────
      Two "pay" requests for the same booking (a double tap, a retry while the first is still
      waiting on Razorpay, the app and the website) used to both find no order and both create
      one. The first to claim the booking creates (or recovers) the order; the other waits for
      it and hands back the same order. The claim expires on its own, so a crashed request
      cannot block the booking for longer than one bounded provider call.
    */
    const deadline = Date.now() + this.claimTtlMs();
    for (;;) {
      const release = await this.claim(booking.id);
      if (release) {
        try {
          return await this.createOrReuse(booking, split, metadata);
        } finally {
          await release();
        }
      }
      const now = await this.prisma.payment.findUnique({ where: { bookingId: booking.id } });
      if (now?.providerOrderId && now.status === PaymentStatus.PROCESSING) {
        return this.payload(now.providerOrderId, booking);
      }
      if (Date.now() >= deadline) {
        throw new PaymentProviderError(
          PaymentErrorCode.PROVIDER_TIMEOUT,
          'Another request for this booking is still waiting on Razorpay.',
          'razorpay',
        );
      }
      await this.sleep(CLAIM_POLL_MS);
    }
  }

  /**
   * Holding the booking's claim: reuse the order a lost answer may have created, or create one.
   *
   * ── NEVER A BLIND SECOND ORDER ────────────────────────────────────────────────────
   * An order creation that timed out, lost its connection or met a Razorpay 5xx may have
   * created the order anyway. That failure is noted on the payment; the next attempt asks
   * Razorpay for orders under our receipt (the booking id) and reuses a matching one. If
   * Razorpay cannot be asked, or the lost call may still be in flight, nothing is created and
   * the buyer is asked to try again in a minute.
   */
  private async createOrReuse(
    booking: RazorpayBookingContext,
    split: MarketplaceSplit,
    metadata: Record<string, string>,
  ): Promise<RazorpayCheckoutPayload> {
    // Re-read inside the claim: the request that held it before us may have stored an order.
    const current = await this.prisma.payment.findUnique({ where: { bookingId: booking.id } });
    if (current?.providerOrderId && current.status === PaymentStatus.PROCESSING) {
      return this.payload(current.providerOrderId, booking);
    }
    const provider = this.resolver.get('razorpay');

    const uncertainSince = uncertainSinceOf(current?.metadata);
    if (uncertainSince !== null) {
      const recovered = await this.recoverOrder(provider, booking, uncertainSince);
      if (recovered) {
        await this.persistOrder(booking, split, metadata, recovered.orderId);
        this.logger.log(
          `razorpay order reused after a lost answer order=${recovered.orderId} booking=${booking.id} status=${recovered.status}`,
        );
        return this.payload(recovered.orderId, booking);
      }
    }

    const startedAt = Date.now();
    let intent: Awaited<ReturnType<typeof provider.createPayment>>;
    try {
      intent = await provider.createPayment({
        bookingId: booking.id,
        amountMinor: booking.totalMinor,
        currency: booking.currency,
        buyerEmail: booking.buyerEmail,
        idempotencyKey: booking.id,
        metadata,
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
      if (outcomeUnknown(err)) await this.markUncertain(booking.id, current?.metadata);
      throw err;
    }
    const orderId = intent.providerRef;
    await this.persistOrder(booking, split, metadata, orderId);
    return this.payload(orderId, booking);
  }

  /**
   * The order an earlier, unanswered creation made for this booking, or null when Razorpay
   * shows none. Throws (503, nothing created) when Razorpay cannot be asked, or when it shows
   * none but the lost call may still be in flight.
   */
  private async recoverOrder(
    provider: PaymentProvider,
    booking: RazorpayBookingContext,
    uncertainSince: number,
  ): Promise<ProviderOrderRecord | null> {
    if (typeof provider.findOrdersByReceipt !== 'function') {
      throw new PaymentProviderError(
        PaymentErrorCode.PROVIDER_UNAVAILABLE,
        'Razorpay cannot be asked for the orders under this booking.',
        'razorpay',
      );
    }
    // Throws a normalized, retryable error when Razorpay cannot answer: never "no order".
    const orders = await provider.findOrdersByReceipt(booking.id);
    const match = orders.find(
      (o) =>
        o.amountMinor === booking.totalMinor &&
        o.currency.toUpperCase() === booking.currency.toUpperCase(),
    );
    if (match) return match;
    const settleMs = this.timeouts.orderMs + CEILING_GRACE_MS + UNCERTAIN_SETTLE_EXTRA_MS;
    if (Date.now() - uncertainSince < settleMs) {
      throw new PaymentProviderError(
        PaymentErrorCode.PROVIDER_TIMEOUT,
        'Razorpay does not list the order yet; the unanswered call may still be in flight.',
        'razorpay',
      );
    }
    return null;
  }

  private async persistOrder(
    booking: RazorpayBookingContext,
    split: MarketplaceSplit,
    metadata: Record<string, string>,
    orderId: string,
  ): Promise<void> {
    await this.prisma.payment.update({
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
        // Replaced whole, which also clears the lost-answer note.
        metadata,
      },
    });
  }

  /** Note that an order creation's outcome is unknown. Never throws: the caller is failing already. */
  private async markUncertain(bookingId: string, previous: unknown): Promise<void> {
    const base =
      previous && typeof previous === 'object' && !Array.isArray(previous)
        ? (previous as Record<string, unknown>)
        : {};
    try {
      await this.prisma.payment.update({
        where: { bookingId },
        data: { metadata: { ...base, [ORDER_UNCERTAIN_KEY]: new Date().toISOString() } as never },
      });
    } catch (err) {
      this.logger.warn(
        `razorpay order outcome unknown and not recorded booking=${bookingId}: ${
          err instanceof Error ? err.name : 'error'
        }`,
      );
    }
  }

  /** Long enough to cover one bounded creation plus one bounded recovery lookup. */
  private claimTtlMs(): number {
    return this.timeouts.orderMs + this.timeouts.readMs + 2 * CEILING_GRACE_MS + 2_000;
  }

  /**
   * Claim the right to create this booking's order. Returns the release, or null when another
   * request holds it. Shared across replicas through Redis; per process when Redis cannot be
   * asked, which still stops the double tap that lands on one replica.
   */
  private async claim(bookingId: string): Promise<(() => Promise<void>) | null> {
    const ttl = this.claimTtlMs();
    const token = randomUUID();
    const key = `${redisEnvRoot(this.config.get<string>('APP_ENV'))}:payorder:${bookingId}`;
    const redis = this.redis?.client;
    if (redis) {
      try {
        const ok = await redis.set(key, token, 'PX', ttl, 'NX');
        if (ok !== 'OK') return null;
        return async () => {
          await redis.eval(RELEASE_CLAIM, 1, key, token).catch(() => undefined);
        };
      } catch {
        // Redis unavailable: fall back to this process only.
      }
    }
    const now = Date.now();
    const held = this.localClaims.get(key);
    if (held && held.expiresAt > now) return null;
    this.localClaims.set(key, { token, expiresAt: now + ttl });
    return async () => {
      if (this.localClaims.get(key)?.token === token) this.localClaims.delete(key);
    };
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
          email: booking.buyerEmail,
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

/**
 * Whether a failed order creation may have created the order anyway: a timeout, no answer, a
 * Razorpay 5xx / 429, or an error nobody normalized. A refusal Razorpay made before acting
 * (bad credentials, an invalid request) is a definite "no order" and needs no recovery.
 */
function outcomeUnknown(err: unknown): boolean {
  if (!(err instanceof PaymentProviderError)) return true;
  return (
    err.code === PaymentErrorCode.PROVIDER_TIMEOUT ||
    err.code === PaymentErrorCode.PROVIDER_UNAVAILABLE ||
    err.code === PaymentErrorCode.UNKNOWN
  );
}

/** When the lost-answer note was written, or null when there is none. */
function uncertainSinceOf(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const raw = (metadata as Record<string, unknown>)[ORDER_UNCERTAIN_KEY];
  if (typeof raw !== 'string') return null;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : null;
}
