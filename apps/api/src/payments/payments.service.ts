import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import {
  BookingStatus,
  NotificationType,
  PaymentAttemptStatus,
  PaymentStatus,
  TicketStatus,
  computeMarketplaceSplit,
  routeProviderForBooking,
  isSessionOnSale,
  sellsDuringEvent,
} from '@eticketsgo/shared-types';
import { SHOW_ZONE_SCREEN_SELECT, showTimezone } from '../spaces/space-owner';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/inventory.service';
import { AddOnInventoryService } from '../commerce/addon-inventory.service';
import { MockPaymentProvider } from './provider/mock-payment.provider';
import { checkoutExpiry } from './checkout-expiry';
import {
  PAYMENT_PROVIDER,
  type PaymentEvent,
  type PaymentIntent,
  type PaymentProvider,
  type WebhookInput,
} from './provider/payment-provider.interface';
import { PaymentOrchestrator } from './orchestration/payment-orchestrator.service';
import { PaymentProviderResolver } from './provider/payment-provider.resolver';
import { AppException, ErrorCodes } from '../common/errors';
import { isDummyAllowed, resolvePaymentEnv } from './configuration/payment-environment';
import type { RequestUser } from '../common/decorators';
import { MetricsService } from '../metrics/metrics.service';
import { ReceiptsService } from '../receipts/receipts.service';
import { BookingReferenceService } from '../bookings/booking-reference.service';
import { guestAccessLink, issueGuestAccessToken } from '../bookings/guest-access';
import { accountTicketsLink } from '../bookings/account-tickets-link';
import { SettlementService } from './settlement/settlement.service';
import { RazorpayOrderService } from './razorpay/razorpay-order.service';
import {
  OrderAttemptsService,
  outcomeUnknown,
  setupUnconfirmed,
} from './order-attempts/order-attempts.service';
import { CEILING_GRACE_MS, providerTimeouts } from './provider/provider-timeouts';
import { PaymentProviderError } from './domain/payment-errors';
import type { Prisma } from '@prisma/client';
import {
  type DomainEvent,
  bookingConfirmedEvent,
  TransactionalEventPublisher,
} from '../common/domain-events';
import { BookingConfirmationBridge } from '../bookings/orchestration/booking-confirmation-bridge';
import { FinanceReconciliationService } from './finance/finance-reconciliation.service';
import { OpsAlertService } from '../ops/alerts/ops-alert.service';
import { PilotGuardService } from '../pilot/pilot-guard.service';
import { captureNotAppliedAlert, confirmationFailedAlert } from '../ops/alerts/ops-alert-messages';
import { recordLateCapture } from './recovery/late-capture-record';
import { isPublicOrganizer } from '../organizations/public-organizer';
import { checkoutItemName } from './checkout-item-name';

/** Payment statuses that mean a capture has been applied to its booking. */
const APPLIED_PAYMENT_STATUSES: string[] = [
  PaymentStatus.SUCCEEDED,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
];

const serial = () => `TKT-${randomBytes(6).toString('hex').toUpperCase()}`;
const nonce = () => randomBytes(8).toString('hex');

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    // The selected gateway (mock | razorpay | stripe) for real charge/verify/refund.
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    // The mock is used only by the dev-only mockPay() path to sign a test event.
    private readonly mockProvider: MockPaymentProvider,
    // Routes + fails over across configured providers (resilient createPayment).
    private readonly orchestrator: PaymentOrchestrator,
    // Resolves an adapter BY NAME. The marketplace gate needs the provider this booking
    // will actually use, which the globally injected one above is not.
    private readonly resolver: PaymentProviderResolver,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly inventory: InventoryService,
    private readonly addOnInventory: AddOnInventoryService,
    private readonly metrics: MetricsService,
    private readonly bookingReference: BookingReferenceService,
    private readonly receipts: ReceiptsService,
    private readonly config: ConfigService,
    private readonly settlements: SettlementService,
    private readonly razorpayOrders: RazorpayOrderService,
    // Transaction-aware publisher (ADR-038/041). In outbox mode it records the
    // BookingConfirmed fact durably inside the confirm transaction; in in_process mode
    // it delivers post-commit. This is the single domain-event path for confirmation.
    private readonly eventPublisher: TransactionalEventPublisher,
    // One-way bridge to the booking orchestrator (ADR-042 P5.2A). After a confirmed
    // webhook commits, advances the durable BookingWorkflow. No-op unless a workflow
    // exists (active mode); never affects the confirmation result.
    private readonly bookingBridge: BookingConfirmationBridge,
    // Where money that arrived but could not be applied is filed for a person to refund.
    @Optional() private readonly finance?: FinanceReconciliationService,
    // Tells a person when money and records disagree. Never awaited, never changes a result.
    @Optional() private readonly alerts?: OpsAlertService,
    // The controlled India pilot's limits, asked once more at payment start. Absent or off: no-op.
    @Optional() private readonly pilot?: PilotGuardService,
    // Write-ahead record of every checkout request (one checkout per attempt). Always injected
    // by Nest; optional only so hand-built unit tests of unrelated paths need not supply it.
    @Optional() private readonly orderAttempts?: OrderAttemptsService,
  ) {}

  private readonly logger = new Logger(PaymentsService.name);

  /**
   * Whether the provider THIS BOOKING will use is a Connect marketplace.
   *
   * ── WHY THIS TAKES A BOOKING AND NOT NOTHING ───────────────────────────────────────
   * It used to ask the globally configured provider, which is `mock` in every environment
   * that has not set the global switch. So the marketplace gate below — the one refusing a
   * paid booking whose organizer has no charges-enabled account — was skipped entirely,
   * and a USD booking would have gone to Stripe with no `connectedAccountId` and no
   * `transferGroup`. The charge would succeed and land on the platform with nothing tying
   * it to the organizer it was collected for, which is the sort of thing discovered at
   * settlement.
   *
   * Routing is per booking, from its currency. USD goes to Stripe whatever the global
   * switch says, so the capability question has to be asked of the provider that will
   * actually take the money.
   */
  /** The named adapter, when it can resume an open checkout; otherwise null. */
  private resumableProvider(name: string): PaymentProvider | null {
    try {
      const adapter = this.resolver.get(name) as PaymentProvider;
      return typeof adapter.resumeCheckout === 'function' ? adapter : null;
    } catch {
      return null;
    }
  }

  /** `returnTo: 'app'` is honoured only where an environment opts in; off unless set. */
  private appReturnEnabled(): boolean {
    return this.config.get<string>('APP_CHECKOUT_RETURN_ENABLED') === 'true';
  }

  private marketplaceProviderFor(booking: {
    currency: string;
    event?: { venue?: { country?: string | null } | null } | null;
  }): { name: string; provider: PaymentProvider } | null {
    const name = routeProviderForBooking({
      currency: booking.currency,
      country: booking.event?.venue?.country,
    });
    if (!name) return null;
    let provider: PaymentProvider;
    try {
      provider = this.resolver.get(name);
    } catch {
      // Not configured in this environment — the orchestrator below will decide what to do
      // about that, and it gives a better message than a capability check can.
      return null;
    }
    return typeof provider.createTransfer === 'function' ? { name, provider } : null;
  }

  /**
   * Issue a provider refund for a captured payment. Routed through the orchestrator for
   * timeout/circuit protection (a refund call is never retried there); `provider` (when known)
   * keeps the refund on the gateway that took the payment.
   */
  refundPayment(
    providerRef: string,
    amountMinor: number,
    reason?: string,
    provider?: string,
    currency?: string,
    // The refund's stable key; see `RefundInput.idempotencyKey` for what each provider does.
    idempotencyKey?: string,
  ) {
    return this.orchestrator.refund(
      { providerRef, amountMinor, reason, currency, idempotencyKey },
      { provider },
    );
  }

  /**
   * The refunds the provider holds against a payment: how a refund call whose answer was lost
   * is settled. Throws when the provider cannot say.
   */
  findProviderRefunds(providerRef: string, provider?: string) {
    return this.orchestrator.findPaymentRefunds(providerRef, { provider });
  }

  /** The processing fee the provider kept on a payment (a read; throws when it cannot be asked). */
  providerProcessingFee(
    providerRef: string,
    provider?: string,
    bounds: { timeoutMs?: number; maxRetries?: number } = {},
  ) {
    return this.orchestrator.getProcessingFee(providerRef, { provider, ...bounds });
  }

  /**
   * Whether the mock "simulate payment" path is allowed.
   *
   * ── WHY NOT NODE_ENV ──────────────────────────────────────────────────────────────
   * This used to read `NODE_ENV !== 'production'`, which conflates "built for production"
   * with "IS the production environment". Every deployed environment runs a production
   * build, so QA — which deliberately runs the simulated gateway — had mock payments
   * refused. Checkout handed the browser a `mock-pay` URL and the server then answered 403
   * "Mock payments are disabled in this environment": NO booking could be paid on QA at
   * all, and the buyer was told "Payment could not be completed. Please try again."
   *
   * `APP_ENV` is the question actually being asked, and `isDummyAllowed` already answers it
   * for the rest of the payment module (LOCAL/DEV/QA). Using it here means one source of
   * truth rather than two that disagree.
   *
   * ── STILL FAIL-CLOSED ─────────────────────────────────────────────────────────────
   * Both conditions must hold, so this is TIGHTER than the old check, not looser:
   *   - the environment permits a simulated gateway at all, and
   *   - the active gateway really is the mock.
   * A production box that forgot to set APP_ENV would fall back to LOCAL on the first
   * condition, but its PAYMENT_PROVIDER_NAME is a real gateway, so the second still refuses.
   * `PAYMENTS_MOCK_ENABLED=false` remains an explicit kill switch.
   */
  private readonly mockEnabled =
    process.env.PAYMENTS_MOCK_ENABLED !== 'false' &&
    isDummyAllowed(resolvePaymentEnv(process.env.APP_ENV)) &&
    (process.env.PAYMENT_PROVIDER_NAME ?? 'mock') === 'mock';

  /**
   * Whether this booking could be paid for right now, and if not, why - asked BEFORE the buyer
   * presses Pay. The same gates `createIntent` applies, in the same order, with nothing created.
   *
   * ── WHY ──────────────────────────────────────────────────────────────────────────────
   * The checkout learned that payments were unavailable only from a refused Pay: it then showed
   * "Online payment is being activated" beside a Pay button that was still enabled, so a buyer
   * could press it again and again. Asked up front, the page can disable the button and say
   * which of three different things is true.
   *
   * Returns no buyer or organizer data, only a reason code: the booking id is an unguessable
   * cuid, and whether an organizer can take card payments is shown to every buyer anyway.
   */
  async paymentAvailability(bookingId: string): Promise<{
    available: boolean;
    reason?: 'platform_not_configured' | 'organizer_not_onboarded' | 'not_payable';
    provider?: string;
  }> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        status: true,
        totalMinor: true,
        currency: true,
        paymentMethod: true,
        event: { select: { organizationId: true, venue: { select: { country: true } } } },
      },
    });
    if (!booking || booking.status !== BookingStatus.PENDING_PAYMENT || booking.totalMinor <= 0) {
      return { available: false, reason: 'not_payable' };
    }
    const country = booking.event?.venue?.country ?? undefined;
    // India: Razorpay is used when it is routed and configured, exactly as in createIntent.
    if (
      routeProviderForBooking({ currency: booking.currency, country }) === 'razorpay' &&
      this.config.get<string>('RAZORPAY_KEY_ID')
    ) {
      return { available: true, provider: 'razorpay' };
    }
    const marketplace = this.marketplaceProviderFor(booking);
    const organizationId = booking.event?.organizationId;
    if (marketplace && organizationId) {
      const account = await this.prisma.organizerPaymentAccount.findUnique({
        where: { organizationId_provider: { organizationId, provider: marketplace.name } },
        select: { providerAccountId: true, chargesEnabled: true },
      });
      if (!account?.providerAccountId || !account.chargesEnabled) {
        return { available: false, reason: 'organizer_not_onboarded' };
      }
    }
    const routed = await this.orchestrator.providerAvailable({
      currency: booking.currency,
      country,
    });
    return routed.available
      ? { available: true, provider: routed.provider }
      : { available: false, reason: 'platform_not_configured' };
  }

  /** Create a payment intent for a pending booking (the buyer only). */
  async createIntent(
    bookingId: string,
    user?: RequestUser,
    options: { returnToApp?: boolean } = {},
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        payment: true,
        // organizationId → connected account; country feeds payment routing.
        event: {
          select: {
            organizationId: true,
            isFree: true,
            // The buyer-facing name on a hosted checkout page (Stripe line item).
            title: true,
            venue: { select: { country: true } },
            // Read by the pilot guard only: whether the event is still on sale, and is a film.
            status: true,
            experienceType: true,
            // Whether sales run past the start (events/sales-window.ts).
            sellDuringEvent: true,
            sellDuringEventStopMinutes: true,
            // Whether the organizer may still sell (organizations/public-organizer.ts).
            organization: { select: { status: true, name: true } },
          },
        },
        eventSession: { select: { status: true, startsAt: true, endsAt: true } },
      },
    });
    if (!booking)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    // Ownership: an authenticated user may only pay their own booking (guest
    // bookings have no owner and are paid via the unguessable booking id).
    if (booking.userId) {
      /*
        A booking that belongs to an account is paid by that account.

        The check used to run only when a user was passed, and the guest pay route passes none
        — so anybody holding a signed-in customer's booking id could open a payment for it
        through the guest path. Answered as not found, like any booking the caller cannot see.
      */
      if (!user) {
        throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
      }
      // The buyer only: paying is the buyer's act, and staff have no payment-on-behalf route.
      if (booking.userId !== user.id) {
        throw new AppException(
          ErrorCodes.FORBIDDEN,
          'You cannot pay for this booking.',
          HttpStatus.FORBIDDEN,
        );
      }
    }
    if (booking.status !== BookingStatus.PENDING_PAYMENT) {
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        'This booking is not awaiting payment.',
        HttpStatus.CONFLICT,
      );
    }
    if (booking.holdExpiresAt < new Date()) {
      throw new AppException(
        ErrorCodes.BOOKING_EXPIRED,
        'This booking hold has expired.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      A free event never reaches a payment provider, and this is where that is made structural
      rather than merely true by convention.

      The booking path confirms free bookings on the spot, so in practice one is CONFIRMED
      before anything could call this and the check above already refused it. This is the
      backstop for the case that survives a partial failure: a free booking left PENDING_PAYMENT
      because confirmation errored. Without this it would fall through to the routing below and
      open a zero-rupee Razorpay order — the exact call the whole feature exists to avoid.
    */
    if (booking.event?.isFree) {
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        'This event is free. There is nothing to pay.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      The show must still be on, and not yet under way.

      A hold outlives a cancellation: the booking stays PENDING_PAYMENT with an unexpired hold
      after the organizer cancels the show, and nothing here looked at the show, so the buyer
      could still open a gateway order and pay for something that is not happening. Booking
      creation already refuses a session that has started; paying is held to the same line.
    */
    if (booking.eventSession?.status !== 'SCHEDULED') {
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        'This show is no longer on sale, so this booking cannot be paid for.',
        HttpStatus.CONFLICT,
      );
    }
    // The same line booking creation draws: the start, or later for an event that keeps
    // selling while it runs.
    if (!isSessionOnSale(booking.eventSession, booking.event)) {
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        sellsDuringEvent(booking.event)
          ? 'Ticket sales for this show have closed, so this booking can no longer be paid for.'
          : 'This show has already started, so this booking can no longer be paid for.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      ── NO PAYMENT FOR AN ORGANIZER WHO HAS STOPPED SELLING ─────────────────────────
      A hold taken before an organizer was suspended outlives the suspension: the booking stays
      PENDING_PAYMENT with an unexpired hold, and "Pay" (or resuming a payment already opened)
      came here and opened a gateway order. Refused before any provider is called, so nobody is
      charged and the hold simply runs out. The same code the booking path refuses with.

      Nothing else changes for a suspended organizer's customers: a booking already PAID is
      never sent here, and its tickets, receipt and refund route are untouched.
    */
    const sellerStatus = booking.event?.organization?.status;
    if (sellerStatus != null && !isPublicOrganizer(sellerStatus)) {
      throw new AppException(
        ErrorCodes.ORGANIZER_NOT_SELLING,
        `${booking.event?.organization?.name ?? 'This organizer'} is not selling tickets at the moment, so this booking cannot be paid for. You have not been charged.`,
        HttpStatus.CONFLICT,
      );
    }

    /*
      The pilot's limits, before any gateway order exists. Refused here, nothing has been sent
      to a provider and the hold simply runs out. See PilotGuardService.assertPaymentStart.
    */
    if (this.pilot?.active() && booking.event) {
      this.pilot.assertPaymentStart({
        organizationId: booking.event.organizationId,
        eventStatus: booking.event.status,
        seatBased: booking.seatBased,
        cinema: booking.event.experienceType === 'MOVIE',
        currency: booking.currency,
        totalMinor: booking.totalMinor,
        paymentMethod: booking.paymentMethod === 'CASH' ? 'CASH' : 'ONLINE',
        buyerEmails: [booking.buyerEmail, ...(user ? [user.email] : [])],
      });
    }

    // Marketplace split (integer minor units) from the booking's snapshot. The customer
    // pays booking.totalMinor; the organizer's proceeds and ETicketsGo's platform fee are
    // recorded now and settled after the event (Separate Charges & Transfers).
    const split = computeMarketplaceSplit({
      subtotalMinor: booking.subtotalMinor,
      organizerFeeMinor: booking.organizerFeeMinor,
      discountMinor: booking.discountMinor,
      totalMinor: booking.totalMinor,
    });
    const organizationId = booking.event?.organizationId;

    // Safe, non-sensitive metadata only.
    const metadata: Record<string, string> = {
      eventId: booking.eventId,
      organizerId: organizationId ?? '',
      customerId: booking.userId ?? 'guest',
      environment: this.config.get<string>('APP_ENV') ?? 'LOCAL',
    };

    // ─── India (Razorpay) branch ───
    // Route by TRUSTED business data (currency), never a client-supplied provider. When
    // INR is routed to Razorpay AND Razorpay is configured, delegate to the Order flow
    // (client-side Checkout). The Stripe/mock path below is left EXACTLY as-is otherwise,
    // so dev/e2e (INR + mock, no Razorpay keys) and the US Stripe flow are unaffected.
    if (
      routeProviderForBooking({
        currency: booking.currency,
        country: booking.event?.venue?.country,
      }) === 'razorpay' &&
      this.config.get<string>('RAZORPAY_KEY_ID')
    ) {
      return this.razorpayOrders.createOrder(
        {
          id: booking.id,
          currency: booking.currency,
          totalMinor: booking.totalMinor,
          buyerName: booking.buyerName,
          buyerEmail: booking.buyerEmail,
          userId: booking.userId,
          holdExpiresAt: booking.holdExpiresAt,
        },
        split,
        metadata,
      );
    }

    // For a Connect provider (Stripe) a paid booking requires the organizer to have a
    // charges-enabled connected account — otherwise there is nowhere to settle proceeds.
    // Non-Connect providers (mock/dev) skip this gate, preserving the existing flow.
    /*
      ── ONE PAYABLE CHECKOUT PER BOOKING ───────────────────────────────────────────────
      A second "pay" (a retry, a second tab, the app and the website) must not open a second
      payable checkout for the same hold: two open sessions are two ways to be charged once
      each. When the booking already has a checkout the provider can resume, and it is still
      open, the same one is handed back. If the provider cannot be asked, nothing new is
      opened either - the buyer retries in a moment rather than risk a duplicate.
    */
    const existingOrder = booking.payment?.providerOrderId;
    if (existingOrder && booking.payment?.status === PaymentStatus.PROCESSING) {
      const adapter = this.resumableProvider(booking.payment.provider);
      if (adapter) {
        let url: string | null;
        try {
          url = await adapter.resumeCheckout!(existingOrder);
        } catch {
          // Not "payments unavailable" (which the storefront answers by disabling Pay): the
          // checkout exists, the provider just did not answer. Pay again shortly.
          throw setupUnconfirmed(bookingId);
        }
        if (url) {
          return {
            providerRef: booking.payment.providerRef ?? existingOrder,
            clientActionUrl: url,
            status: 'REQUIRES_PAYMENT' as const,
            providerOrderId: existingOrder,
          };
        }
      }
    }

    let connectedAccountId: string | undefined;
    const marketplace = this.marketplaceProviderFor(booking);
    if (marketplace && booking.totalMinor > 0 && organizationId) {
      const account = await this.prisma.organizerPaymentAccount.findUnique({
        // Keyed on the provider that will TAKE this payment, not on whichever one is
        // globally configured — an account onboarded with Stripe is not a Razorpay account.
        where: { organizationId_provider: { organizationId, provider: marketplace.name } },
      });
      if (!account?.providerAccountId || !account.chargesEnabled) {
        throw new AppException(
          ErrorCodes.ORGANIZER_PAYMENTS_NOT_READY,
          'This organizer has not finished payment setup yet and cannot accept payments.',
          HttpStatus.CONFLICT,
          { organizationId },
        );
      }
      connectedAccountId = account.providerAccountId;
    }

    // Route through the orchestrator: it resolves the configured provider chain for
    // this currency and fails over across constructed adapters. In local/dev (dummy
    // only) it resolves to the mock, preserving the existing flow exactly.
    const request = (attemptKey: string, expiresAt: Date, returnToApp: boolean) => ({
      bookingId,
      amountMinor: booking.totalMinor,
      currency: booking.currency,
      buyerEmail: booking.buyerEmail,
      idempotencyKey: attemptKey,
      // Marketplace (ignored by non-Connect providers). The charge stays on the
      // platform; transferGroup links it to the post-event settlement transfer.
      ...(connectedAccountId
        ? {
            connectedAccountId,
            platformFeeAmountMinor: split.platformFeeMinor,
            transferGroup: `etg_event_${booking.eventId}`,
          }
        : {}),
      metadata,
      // What the buyer is paying for, on the hosted checkout page: the event, not our booking
      // id. The id still travels as client_reference_id and metadata.bookingId (Stripe), which
      // is what support and reconciliation look up.
      description: checkoutItemName(booking.event?.title),
      // The shortest checkout lifetime the provider accepts that still covers the hold; the
      // hold itself is enforced by closing the checkout at expiry (checkout-expiry.ts).
      expiresAt,
      // App return only where the environment opts in (APP_CHECKOUT_RETURN_ENABLED).
      returnToApp,
    });
    const store = (tx: Prisma.TransactionClient, intent: PaymentIntent, provider: string) =>
      tx.payment.update({
        where: { bookingId },
        data: {
          status: PaymentStatus.PROCESSING,
          providerRef: intent.providerRef,
          // Record which gateway actually handled the intent (default 'mock').
          ...(provider ? { provider } : {}),
          // Snapshot the split + Connect linkage for reconciliation and settlement.
          providerPaymentIntentId: intent.providerRef,
          // The checkout to close and consult when the hold lapses (Stripe: the Session id).
          ...(intent.providerOrderId ? { providerOrderId: intent.providerOrderId } : {}),
          connectedAccountId: connectedAccountId ?? null,
          idempotencyKey: booking.id,
          subtotalMinor: split.subtotalMinor,
          taxMinor: split.taxMinor,
          platformFeeMinor: split.platformFeeMinor,
          organizerNetMinor: split.organizerNetMinor,
          metadata,
        },
      });
    const context = {
      currency: booking.currency,
      country: booking.event?.venue?.country ?? undefined,
    };

    /*
      ── ONE CHECKOUT PER ATTEMPT, DECIDED BY THE DATABASE ─────────────────────────────
      See OrderAttemptsService. Each attempt carries its own idempotency key and the deadline
      it was first sent with, so a retry after a lost answer replays EXACTLY the same request
      and Stripe hands back the Session the lost call made (Stripe keeps a key's result for 24
      hours). Before this, the key was the booking id plus a 5-minute deadline bucket, and a
      retry that crossed a bucket opened a second Session.
    */
    const paymentId = booking.payment?.id;
    if (!this.orderAttempts || !paymentId) {
      // Only reachable in unit tests that build the service by hand; Nest always injects it.
      const { intent, provider } = await this.orchestrator.createPayment(
        context,
        request(
          booking.id,
          checkoutExpiry(booking.holdExpiresAt),
          options.returnToApp === true && this.appReturnEnabled(),
        ),
      );
      await store(this.prisma, intent, provider);
      return { ...intent, provider: provider ?? 'mock' };
    }
    const attempts = this.orderAttempts;
    const closedOrderId = existingOrder ?? null;
    const liveOrderId = async () => {
      const p = await this.prisma.payment.findUnique({ where: { bookingId } });
      return p?.providerOrderId &&
        p.status === PaymentStatus.PROCESSING &&
        p.providerOrderId !== closedOrderId
        ? p.providerOrderId
        : null;
    };
    const send = async (attempt: {
      id: string;
      idempotencyKey: string;
      requestExpiresAt: Date | null;
      returnToApp: boolean;
    }) => {
      const { intent, provider } = await this.orchestrator.createPayment(
        context,
        request(
          attempt.idempotencyKey,
          attempt.requestExpiresAt ?? checkoutExpiry(booking.holdExpiresAt),
          attempt.returnToApp,
        ),
      );
      const used = provider || 'mock';
      const stored = await attempts.resolveCreated(
        attempt,
        intent.providerOrderId ?? intent.providerRef,
        used,
        (tx) => store(tx, intent, used),
      );
      if (!stored) throw setupUnconfirmed(bookingId);
      return { ...intent, provider: used };
    };

    for (let round = 0; round < 2; round++) {
      const got = await attempts.acquire({
        paymentId,
        bookingId,
        provider: marketplace?.name ?? null,
        liveOrderId,
        leaseMs: this.checkoutLeaseMs(),
        waitMs: Math.min(this.checkoutLeaseMs(), 15_000),
        requestExpiresAt: checkoutExpiry(booking.holdExpiresAt),
        returnToApp: options.returnToApp === true && this.appReturnEnabled(),
      });
      if (got.kind === 'stored') {
        // Another request opened it while this one waited: hand back the same checkout.
        const live = await this.prisma.payment.findUnique({ where: { bookingId } });
        const adapter = live ? this.resumableProvider(live.provider) : null;
        const url =
          live?.providerOrderId && adapter
            ? await adapter.resumeCheckout!(live.providerOrderId).catch(() => null)
            : null;
        if (!live?.providerOrderId || !url) throw setupUnconfirmed(bookingId);
        return {
          providerRef: live.providerRef ?? live.providerOrderId,
          clientActionUrl: url,
          status: 'REQUIRES_PAYMENT' as const,
          providerOrderId: live.providerOrderId,
          provider: live.provider,
        };
      }
      try {
        // Fresh: the first send under this key. Uncertain: the SAME request replayed, which the
        // provider answers with what the lost call made (or makes it once, if it never arrived).
        return await send(got.attempt);
      } catch (err) {
        if (err instanceof AppException && err.code === ErrorCodes.PAYMENT_SETUP_UNCONFIRMED) {
          throw err;
        }
        if (outcomeUnknown(err)) {
          if (got.kind === 'fresh')
            await attempts.markUncertain(got.attempt, attemptErrorCode(err));
          else await attempts.noteChecked(got.attempt);
          throw setupUnconfirmed(bookingId);
        }
        // Refused before acting. Under a replayed key that proves the first call never ran
        // (the provider would have returned its saved result), so one fresh attempt may follow.
        await attempts.markRejected(got.attempt, attemptErrorCode(err));
        if (got.kind === 'fresh') throw err;
      }
    }
    throw setupUnconfirmed(bookingId);
  }

  /**
   * How long one orchestrated checkout creation may take (each provider call bounded, retried up
   * to twice), plus margin. Past it a silent request is presumed gone and its attempt UNCERTAIN.
   */
  private checkoutLeaseMs(): number {
    return 3 * (providerTimeouts(this.config).orderMs + CEILING_GRACE_MS) + 3_000;
  }

  /**
   * Simulates the payment provider completing (or failing) a charge and calling
   * our webhook. Payment is NEVER confirmed from the browser redirect directly.
   */
  async mockPay(bookingId: string, outcome: 'succeeded' | 'failed') {
    if (!this.mockEnabled) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'Mock payments are disabled in this environment.',
        HttpStatus.FORBIDDEN,
      );
    }
    const payment = await this.prisma.payment.findUnique({ where: { bookingId } });
    if (!payment)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Payment not found.', HttpStatus.NOT_FOUND);

    /*
      A payment settled by the mock IS a mock payment, whatever gateway the order was opened on.

      Found by QA: a booking routed to Razorpay and then settled here kept `provider: razorpay`
      with only an unpaid order id. Refunds now go to the provider the payment names — never the
      default — so Razorpay was asked to refund money it never captured, and every organizer
      refund on QA failed. Recording the provider that actually settled it routes the refund to
      the mock, which is what this dev-only path exists to exercise.
    */
    if (outcome === 'succeeded' && payment.provider !== 'mock') {
      await this.prisma.payment.update({ where: { bookingId }, data: { provider: 'mock' } });
    }

    const event: PaymentEvent = {
      type: outcome === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
      providerRef: payment.providerRef ?? `mock_pi_${randomBytes(8).toString('hex')}`,
      bookingId,
      amountMinor: payment.amountMinor,
    };
    // Dev-only: sign a synthetic event with the mock secret and feed it through
    // the normal webhook path. Guarded by mockEnabled above.
    const signed = this.mockProvider.signEvent(event);
    return this.handleWebhook(signed);
  }

  /** Public webhook entry point — verifies signature with the active provider. */
  async handleWebhook(input: WebhookInput) {
    const event = await this.provider.verifyWebhook(input);
    return this.processVerifiedEvent(event);
  }

  /**
   * Process an already-verified payment event (succeeded → confirm, else fail).
   * Used by the multi-provider webhook router after a provider-specific adapter
   * has verified the signature.
   */
  async processVerifiedEvent(event: PaymentEvent) {
    if (event.type === 'payment.succeeded') {
      try {
        return await this.processSucceeded(event);
      } catch (err) {
        /*
          The provider has the customer's money and we could not confirm the booking. The
          error is rethrown untouched, so the webhook retries and dead-letters exactly as
          before; the only addition is that somebody is told the first time it happens.
        */
        void this.alerts?.notify(
          confirmationFailedAlert({
            bookingId: event.bookingId,
            providerRef: event.providerRef,
            amountMinor: event.amountMinor,
            error: err,
          }),
        );
        throw err;
      }
    }
    return this.fail(event);
  }

  private async processSucceeded(event: PaymentEvent) {
    // ADR-042 §10 (P5.2B S3): give a PROVIDER_AUTHORITATIVE workflow the chance to own
    // confirmation (provider-confirm BEFORE local-confirm). If it handles the event, the
    // default local confirm below is skipped. Local/allocated bookings decline and proceed
    // unchanged. Flag-off ⇒ no handler ⇒ unchanged behaviour.
    const pre = await this.bookingBridge.preConfirm({
      bookingId: event.bookingId,
      providerRef: event.providerRef,
      amountMinor: event.amountMinor,
    });
    if (pre.handled) return pre.result;

    const result = await this.confirm(event);
    // ADR-042 P5.2A: reconcile the durable booking workflow to CONFIRMED (active mode
    // only — no-op when no workflow exists). Runs AFTER the atomic confirm commits and
    // never changes the confirmation result.
    const status = (result as { status?: string }).status;
    if (status === 'confirmed' || status === 'already_confirmed') {
      await this.bookingBridge.onConfirmed(event.bookingId);
    }
    return result;
  }

  /**
   * The atomic local confirmation (inventory settle + booking confirm + outbox), reused by
   * the provider-authoritative flow AFTER external provider confirmation succeeds (ADR-042
   * §10). Identical semantics + `alreadyConfirmed` idempotency to the webhook path; it does
   * NOT re-run the provider pre-confirm hook, so there is no recursion.
   */
  confirmVerifiedLocal(event: PaymentEvent) {
    return this.confirm(event);
  }

  /**
   * Confirm a booking that costs nothing, without involving a payment provider.
   *
   * ── WHY NOT A ZERO-AMOUNT CHARGE ───────────────────────────────────────────────
   * Sending a gateway a request to collect ₹0 is a support ticket waiting to happen: some
   * providers reject it, some accept and settle nothing, all of them put a row in a
   * reconciliation report that will never balance against anything. A free event has no
   * money in it, so it has no payment in it either — no Payment row, no REQUIRES_PAYMENT
   * state, no provider call.
   *
   * ── THE GUARD THAT MATTERS ─────────────────────────────────────────────────────
   * This method confirms a booking WITHOUT anybody paying, so the one thing it must never
   * do is confirm a booking that somebody owes money on. The total is re-read from the
   * database — not taken from the caller — and anything but zero is refused outright. A
   * bug elsewhere that routed a priced booking here would otherwise hand out free tickets.
   */
  /**
   * Record that cash was handed over at the venue, and confirm the booking.
   *
   * ── WHY THIS IS A SEPARATE ENTRY POINT ─────────────────────────────────────────────
   * Every other confirmation is caused by a provider telling us money moved. This one is
   * caused by a person saying so. There is no webhook to verify, no signature, and no way
   * to check the claim afterwards — which is exactly why it is deliberately narrow: it
   * confirms the FULL amount the booking already says is owed, it records WHO said so, and
   * it refuses anything that is not a cash booking awaiting collection.
   *
   * The amount is not a parameter. Letting the caller pass one would make partial payment
   * expressible, and a half-paid booking is a state with no defined meaning here — the
   * ticket either admits somebody or it does not.
   */
  async collectCash(bookingId: string, collectorUserId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        status: true,
        paymentMethod: true,
        totalMinor: true,
        organizationId: true,
        cashCollectedAt: true,
      },
    });
    if (!booking) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    }
    if (booking.paymentMethod !== 'CASH') {
      /*
        Refused rather than quietly allowed. Marking an ONLINE booking as cash-collected
        would confirm a ticket nobody paid for through any channel we can see, and it would
        be invisible afterwards because there is no provider record to contradict it.
      */
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        'This booking is not a cash booking. It is paid online.',
        HttpStatus.CONFLICT,
      );
    }
    if (booking.status === 'CONFIRMED' && booking.cashCollectedAt) {
      // Idempotent: two staff pressing the same button must not double-issue tickets.
      return { status: 'already_collected' as const, bookingId };
    }
    if (booking.status !== 'PENDING_PAYMENT') {
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        `This booking is ${booking.status.toLowerCase().replace(/_/g, ' ')} and cannot be collected.`,
        HttpStatus.CONFLICT,
      );
    }

    /*
      Stamped INSIDE the confirmation, by the same update that claims PENDING_PAYMENT →
      CONFIRMED.

      It used to be stamped first, on its own. If confirming then failed — the hold had lapsed,
      inventory could not settle — the stamp stayed, every retry answered "already collected",
      and the tickets were never issued for money the customer had handed over. Now the stamp
      and the confirmation commit or roll back together.

      The claim is still the race winner's proof: two people pressing Collect at once both
      reach it, and only one flips the booking. The other sees "already confirmed", which here
      means somebody else collected it.
    */
    const result = await this.confirm(
      {
        type: 'payment.succeeded',
        // The amount check stays on. `providerRef` records how this was confirmed so a later
        // reader of the Booking is never left guessing why there is no provider reference.
        providerRef: `cash:${bookingId}`,
        bookingId,
        amountMinor: booking.totalMinor,
      },
      { withoutPayment: true, cashCollectedByUserId: collectorUserId },
    );
    if (result.status !== 'confirmed') {
      return { status: 'already_collected' as const, bookingId };
    }

    await this.audit.record({
      actorUserId: collectorUserId,
      organizationId: booking.organizationId,
      action: 'CASH_COLLECTED',
      entityType: 'Booking',
      entityId: booking.id,
      metadata: { amountMinor: booking.totalMinor },
    });
    return result;
  }

  async confirmFreeBooking(bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, totalMinor: true, organizationId: true },
    });
    if (!booking) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    }
    if (booking.totalMinor !== 0) {
      await this.audit.record({
        organizationId: booking.organizationId,
        action: 'FREE_CONFIRM_REFUSED',
        entityType: 'Booking',
        entityId: booking.id,
        metadata: { totalMinor: booking.totalMinor },
      });
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        'This booking has an amount to pay and cannot be confirmed as free.',
        HttpStatus.CONFLICT,
        { totalMinor: booking.totalMinor },
      );
    }
    return this.confirm(
      { type: 'payment.succeeded', providerRef: `free:${bookingId}`, bookingId, amountMinor: 0 },
      { withoutPayment: true, skipAmountCheck: true },
    );
  }

  /**
   * @param options.withoutPayment A booking with NO Payment row: nothing to settle, and
   *   no provider amount to reconcile against. True for two quite different cases — a free
   *   booking, where no money exists, and a cash booking, where money exists but never
   *   passed through the platform. Everything else — the reference, the receipt, inventory
   *   settlement, ticket issue, the domain event, the notification — is identical, because
   *   none of it is about who held the money.
   * @param options.skipAmountCheck Only for free bookings, where there is no provider
   *   figure to agree with. Cash deliberately keeps the check: the collector confirms a
   *   specific amount, and it must equal what the booking says is owed.
   * @param options.cashCollectedByUserId Cash only: who took the money. Stamped by the same
   *   update that confirms the booking, so a failed confirmation leaves no stamp behind.
   */
  private async confirm(
    event: PaymentEvent,
    options: {
      withoutPayment?: boolean;
      skipAmountCheck?: boolean;
      cashCollectedByUserId?: string;
    } = {},
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: event.bookingId },
      include: {
        items: true,
        // `title` and the session start are read only so the confirmation notification can
        // name what the customer is going to, instead of quoting a database id at them.
        event: {
          select: {
            title: true,
            experienceType: true,
            venue: { select: { country: true, timezone: true } },
          },
        },
        // A showtime means the time AT THE VENUE, so that is what a confirmation has to
        // quote - not the server's zone and not the reader's. `showTimezone` reads these.
        eventSession: {
          select: {
            startsAt: true,
            status: true,
            screen: { select: SHOW_ZONE_SCREEN_SELECT },
          },
        },
        // The checkout this booking opened, to tie a provider event to it (below).
        payment: { select: { providerOrderId: true } },
      },
    });
    if (!booking)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);

    // Idempotent: a re-delivered webhook must not double-confirm or double-issue.
    if (booking.status === BookingStatus.CONFIRMED) {
      // ...but a capture under a DIFFERENT reference is a second charge, not a redelivery.
      if (!options.withoutPayment) await this.recordUnappliedCapture(booking, event);
      return { status: 'already_confirmed', bookingId: booking.id };
    }
    if (booking.status !== BookingStatus.PENDING_PAYMENT) {
      /*
        The provider took money for a booking that can no longer be paid — the hold expired
        while the buyer was still at the gateway, or the booking was cancelled.

        This threw, the webhook retried six times and dead-lettered, and nothing anywhere said
        that a customer's money had been captured. Throwing cannot un-capture it, so it is
        recorded instead — the attempt on the payment, a finance discrepancy for a person to
        refund, an audit entry — and the event completes. Nothing is refunded automatically:
        whether to refund or to honour the booking is a decision about a real customer.
      */
      if (!options.withoutPayment) {
        const outcome = await this.recordUnappliedCapture(booking, event);
        if (outcome === 'recorded') {
          return { status: 'captured_on_unpayable_booking', bookingId: booking.id };
        }
        // The capture this booking already applied, redelivered after a refund or dispute.
        if (outcome === 'applied') return { status: 'already_settled', bookingId: booking.id };
      }
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        `Booking cannot be confirmed from status ${booking.status}.`,
        HttpStatus.CONFLICT,
      );
    }

    /*
      The show must still be on when the money lands, not only when the payment was opened.

      A cancellation can arrive between the buyer opening the gateway and the capture reaching
      us, before anything has expired the pending booking. Confirming then issued tickets to a
      show that is not happening. A captured payment is recorded exactly as a late capture is —
      the money is real and somebody has to refund it — and a cash or free confirmation is
      refused.
    */
    const sessionStatus = booking.eventSession?.status;
    if (sessionStatus && sessionStatus !== 'SCHEDULED') {
      if (!options.withoutPayment) {
        const outcome = await this.recordUnappliedCapture(
          booking,
          event,
          `its show is ${sessionStatus}`,
        );
        if (outcome === 'recorded') {
          return { status: 'captured_on_unpayable_booking', bookingId: booking.id };
        }
      }
      throw new AppException(
        ErrorCodes.BOOKING_NOT_PAYABLE,
        `This show is ${sessionStatus.toLowerCase()}, so the booking cannot be confirmed.`,
        HttpStatus.CONFLICT,
      );
    }

    // Security: the browser redirect is never trusted, and even a signed webhook must
    // pay the exact booked amount. If the provider-reported amount does not match the
    // server-side total, refuse to issue tickets and flag it for reconciliation.
    //
    // A free booking has no provider to disagree with. Its equivalent guard already ran in
    // `confirmFreeBooking`, which re-read the total from the database and refuses anything
    // but zero — so the money check has been made, just not against a gateway.
    if (!options.skipAmountCheck && event.amountMinor !== booking.totalMinor) {
      await this.audit.record({
        organizationId: booking.organizationId,
        action: 'PAYMENT_AMOUNT_MISMATCH',
        entityType: 'Booking',
        entityId: booking.id,
        metadata: {
          expectedMinor: booking.totalMinor,
          receivedMinor: event.amountMinor,
          providerRef: event.providerRef,
        },
      });
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        `Paid amount ${event.amountMinor} does not match booking total ${booking.totalMinor}.`,
        HttpStatus.CONFLICT,
        { bookingId: booking.id },
      );
    }

    /*
      The same check for the currency. Razorpay reports the currency it charged in, and the
      amount check alone would accept 50000 of the wrong currency as 50000 paise. A route or
      order bug that opened a USD order for an INR booking would then confirm it. Refused
      exactly like an amount mismatch: an audit entry, no tickets, and the webhook fails, so it
      retries, dead-letters and raises CONFIRMATION_FAILED_AFTER_PAYMENT for a person to settle.
      A provider that does not report a currency (the mock, cash and free) is unchecked,
      as before.
    */
    if (
      !options.skipAmountCheck &&
      event.currency &&
      event.currency.toUpperCase() !== booking.currency.toUpperCase()
    ) {
      await this.audit.record({
        organizationId: booking.organizationId,
        action: 'PAYMENT_CURRENCY_MISMATCH',
        entityType: 'Booking',
        entityId: booking.id,
        metadata: {
          expectedCurrency: booking.currency,
          receivedCurrency: event.currency,
          amountMinor: event.amountMinor,
          providerRef: event.providerRef,
        },
      });
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        `Paid currency ${event.currency} does not match booking currency ${booking.currency}.`,
        HttpStatus.CONFLICT,
        { bookingId: booking.id },
      );
    }

    /*
      And the checkout. The booking id in a session's metadata is set by us, but a payment
      for a checkout this booking did not open (a stale session from a replaced attempt, or
      metadata copied onto another session) must not confirm it. Refused like a currency
      mismatch. Only checked when both sides know the session: a provider that reports none
      (the mock, Razorpay, a bare payment_intent event) is unchecked, as before.
    */
    const ownOrder = booking.payment?.providerOrderId;
    if (
      !options.withoutPayment &&
      event.checkoutSessionId &&
      ownOrder &&
      event.checkoutSessionId !== ownOrder
    ) {
      await this.audit.record({
        organizationId: booking.organizationId,
        action: 'PAYMENT_SESSION_MISMATCH',
        entityType: 'Booking',
        entityId: booking.id,
        metadata: {
          expectedSession: ownOrder,
          receivedSession: event.checkoutSessionId,
          amountMinor: event.amountMinor,
          providerRef: event.providerRef,
        },
      });
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'Payment belongs to a different checkout than this booking opened.',
        HttpStatus.CONFLICT,
        { bookingId: booking.id },
      );
    }

    /*
      The booking's OWN seating, not its event's kind.

      Confirmation has to settle inventory the same way the hold took it. Re-deriving that
      from the experience type would settle a seated concert as a counter — and re-deriving
      it from the session would follow the session if it were ever edited afterwards, which
      is why the decision is stored on the booking when it is made.
    */
    const strategy = this.inventory.forSeating(booking.seatBased);
    // Only ticket-bearing lines issue tickets & settle ticket stock; add-on lines
    // (v1.3) settle their own inventory and never mint tickets.
    const ticketItems = booking.items.filter((i) => i.ticketTypeId);
    const addOnItems = booking.items.filter((i) => i.addOnId);
    const expectedUnits = ticketItems.reduce((s, i) => s + i.quantity, 0);
    const ticketCount = booking.items.reduce((s, i) => s + i.quantity, 0);
    let alreadyConfirmed = false;
    // Collected as the tickets are minted, rather than read back afterwards: the seat labels
    // are already in hand at that point, and a second query would be asking the database to
    // repeat something this method just decided.
    let issuedSeatLabels: string[] = [];
    // The BookingConfirmed fact, built + durably recorded inside the confirm tx (ADR-041).
    let confirmedEvent: DomainEvent | null = null;
    // Set when the coupon was already at its limit by the time this booking was paid.
    let couponOverLimit = false;

    await this.prisma.$transaction(async (tx) => {
      // Atomic idempotency guard: only the delivery that flips PENDING_PAYMENT →
      // CONFIRMED issues tickets. Concurrent re-deliveries see count 0 and no-op,
      // so tickets can never be double-issued.
      const claim = await tx.booking.updateMany({
        where: { id: booking.id, status: BookingStatus.PENDING_PAYMENT },
        data: {
          status: BookingStatus.CONFIRMED,
          confirmedAt: new Date(),
          ...(options.cashCollectedByUserId
            ? { cashCollectedAt: new Date(), cashCollectedByUserId: options.cashCollectedByUserId }
            : {}),
        },
      });
      if (claim.count !== 1) {
        alreadyConfirmed = true;
        return;
      }

      // Assign the immutable public reference in the same atomic step that flips
      // the booking to CONFIRMED — only ever the first delivery reaches here.
      const reference = await this.bookingReference.assign(tx, {
        country: booking.event.venue?.country,
        at: new Date(),
      });
      await tx.booking.update({ where: { id: booking.id }, data: { reference } });

      // Issue the receipt (or tax invoice) in the SAME transaction that confirms the
      // booking, so "the customer was charged" and "the customer has a document for it"
      // cannot come apart. Issuing afterwards would leave a window — and, on a crash, a
      // permanent gap — where money moved and nothing recorded it.
      await this.receipts.issueForBooking(tx, booking.id);

      // Settle inventory (held → sold) via the experience's strategy, which returns
      // the exact tickets to issue (one per unit, or one per seat). See ADR-010/013.
      const specs = await strategy.confirm(tx, {
        eventSessionId: booking.eventSessionId,
        bookingId: booking.id,
        holdExpiresAt: booking.holdExpiresAt,
        lines: ticketItems.map((i) => ({
          ticketTypeId: i.ticketTypeId as string,
          quantity: i.quantity,
        })),
      });
      // Guard the "charged but hold expired → zero tickets" case: if the strategy
      // could not settle every booked unit, roll the whole confirm back.
      if (specs.length !== expectedUnits) {
        throw new AppException(
          ErrorCodes.BOOKING_INVENTORY_UNAVAILABLE,
          'This booking hold expired before payment settled and needs reconciliation.',
          HttpStatus.CONFLICT,
          { bookingId: booking.id },
        );
      }
      issuedSeatLabels = specs
        .map((spec) => spec.seatLabel)
        .filter((l): l is string => Boolean(l))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

      for (const spec of specs) {
        await tx.ticket.create({
          data: {
            bookingId: booking.id,
            ticketTypeId: spec.ticketTypeId,
            eventSessionId: booking.eventSessionId,
            organizationId: booking.organizationId,
            serial: serial(),
            nonce: nonce(),
            status: TicketStatus.ACTIVE,
            seatId: spec.seatId ?? null,
            seatLabel: spec.seatLabel ?? null,
            holderName: booking.buyerName,
            holderEmail: booking.buyerEmail,
          },
        });
      }
      // Settle add-on stock (held → sold) for this booking's add-on lines (v1.3).
      if (addOnItems.length > 0) {
        await this.addOnInventory.confirm(
          tx,
          addOnItems.map((i) => ({ addOnId: i.addOnId as string, quantity: i.quantity })),
        );
      }
      /*
        A free or cash booking has no Payment row to settle, and must not acquire one.

        Writing a zero-amount SUCCEEDED payment would put a line in every reconciliation,
        settlement and payout report that can never balance against a bank statement,
        because no bank was involved. `where: { bookingId }` would fail outright anyway —
        the row was never created.
      */
      if (!options.withoutPayment) {
        await tx.payment.update({
          where: { bookingId: booking.id },
          data: {
            status: PaymentStatus.SUCCEEDED,
            providerRef: event.providerRef,
            providerPaymentIntentId: event.providerRef,
            paidAt: new Date(),
          },
        });
        await tx.paymentAttempt.create({
          data: {
            payment: { connect: { bookingId: booking.id } },
            status: PaymentAttemptStatus.SUCCEEDED,
            providerRef: event.providerRef,
            rawEvent: event as unknown as object,
          },
        });
      }
      if (booking.couponId) {
        /*
          Counted only while the coupon is under its limit.

          The limit is checked when a booking is created, but many bookings can be pending on
          the same coupon at once, and the increment here was unconditional — so parallel
          checkouts took a 100-use coupon past 100. The compare-and-increment is one statement,
          so two confirmations cannot both take the last use.

          Losing that race does NOT fail the booking: the customer has already paid the
          discounted price, and refusing their tickets now would be the platform keeping money
          for its own counting error. It is audited after the commit instead.
        */
        const redeemed = await tx.coupon.updateMany({
          where: {
            id: booking.couponId,
            OR: [
              { maxRedemptions: null },
              { redemptions: { lt: tx.coupon.fields.maxRedemptions } },
            ],
          },
          data: { redemptions: { increment: 1 } },
        });
        couponOverLimit = redeemed.count === 0;
      }

      // ADR-041 proof slice: build the BookingConfirmed fact and record it DURABLY in
      // the SAME transaction (outbox modes). Only the first delivery reaches here, so
      // exactly one outbox row is ever written. In in_process mode this is a no-op and
      // delivery stays post-commit (unchanged P2 behaviour). If the outbox insert fails
      // the whole confirm transaction rolls back (required-event semantics).
      confirmedEvent = bookingConfirmedEvent({
        bookingId: booking.id,
        userId: booking.userId ?? 'guest',
        experienceId: booking.eventId,
        showId: booking.eventSessionId,
        amount: String(booking.totalMinor),
        currency: booking.currency,
        ticketCount,
        confirmedAt: new Date().toISOString(),
      });
      await this.eventPublisher.recordInTransaction(tx, [confirmedEvent]);

      /*
        ── THE ONE THING A GUEST HAS NO OTHER WAY TO GET ───────────────────────────────
        Somebody who bought without an account has exactly one durable handle on this booking:
        this email. Their checkout session lives in one browser's memory and is gone with the
        tab. So for a guest — and ONLY for a guest — the confirmation carries a link back in,
        minted in this same transaction so a committed booking and a working link are one fact
        rather than two that can disagree.

        An account booking gets no credential. Its owner signs in, and mailing them a
        password-free credential to the same tickets would weaken what they already have. It
        gets a plain link to its tickets page instead (see `accountTicketsLink`), which asks
        for that sign-in before it shows anything.
      */
      const guestAccess = booking.userId
        ? null
        : await issueGuestAccessToken(tx, {
            bookingId: booking.id,
            showStartsAt: booking.eventSession?.startsAt ?? null,
          });
      let guestLink: string | undefined;
      if (guestAccess) {
        try {
          guestLink = guestAccessLink(this.config, guestAccess.token);
        } catch (err) {
          /*
            `redirectUrl` refuses to invent an origin, and refusing is right — but not here,
            and not like this. This is inside the transaction that confirms a paid booking, so
            letting a missing CUSTOMER_WEB_URL out would roll the confirmation back: the money
            is captured, the webhook retries, and a deployment's misconfiguration becomes a
            customer with no tickets. The link is the better email; the email is the ticket.

            So the confirmation goes out without it, loudly. The row that was written is
            unreachable and expires on its own, and the sentence the customer reads is the one
            this platform sent before guest links existed.
          */
          this.logger.error(
            `Guest access link could not be built for booking ${booking.id}; the confirmation ` +
              `was sent without it. ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      /*
        The account holder's way to their tickets. Reported by the owner: the confirmation
        carried a reference and nothing to press, so the buyer had to go and find the page.
        A missing CUSTOMER_WEB_URL costs the button and never the confirmation, for exactly
        the reason the guest link above gives.
      */
      let accountLink: string | undefined;
      if (booking.userId) {
        try {
          accountLink = accountTicketsLink(this.config, booking.id);
        } catch (err) {
          this.logger.error(
            `Tickets link could not be built for booking ${booking.id}; the confirmation ` +
              `was sent without it. ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      /*
        What the customer is actually told, written in the SAME transaction that confirms
        the booking -- for exactly the reason the receipt above is.

        Enqueued after the commit, there is a window between "the money is taken and the
        booking is confirmed" and "the confirmation exists": a crash in it loses the message
        permanently, because nothing recorded that it was owed. Rare, and unrecoverable, on
        the one message that carries somebody's ticket.

        This writes rows and nothing else. No provider is touched here, so the transaction
        never waits on a network call and an SES outage still cannot roll back a payment.

        Reported from QA: the confirmation read "Your booking cmt83vftr007l912we33eldkp is
        confirmed for 2 ticket(s)." A cuid is a database identity; it means nothing to the
        person who bought the ticket, cannot be read aloud to support, and is not what is
        printed on their receipt. So the payload carries the things a human recognises.
      */
      await this.notifications.sendCritical(tx, {
        type: NotificationType.BOOKING_CONFIRMED,
        userId: booking.userId,
        toEmail: booking.buyerEmail,
        payload: {
          bookingId: booking.id,
          reference,
          /*
            The guest's access link, or the account holder's tickets page. Undefined, not an
            empty string, when neither could be built: the template omits an absent fragment
            and prints an empty one. Undefined is also what every notification queued before
            this field existed carries, so those still render as a sentence.
          */
          link: guestLink ?? accountLink,
          /*
            Which of the two `link` is, because the sentence differs: a guest is told no
            account is needed, an account holder is told the page is in their account. Set
            only for the account link, so a guest's payload is exactly what it was.
          */
          ...(accountLink ? { linkTo: 'ACCOUNT_TICKETS' } : {}),
          eventTitle: booking.event?.title ?? '',
          startsAt: booking.eventSession?.startsAt?.toISOString() ?? '',
          // The venue's clock (`showTimezone`), the same answer the ticket gives. Empty only
          // when nobody knows; the template then says UTC rather than guessing.
          timeZone: showTimezone(booking.eventSession?.screen, booking.event?.venue) ?? '',
          seats: issuedSeatLabels.join(', '),
          tickets: ticketCount,
          /*
            The booking's currency, so the email footer names the company that took the
            payment (INR the Indian company, USD the US one). Not printed in the message.
          */
          currency: booking.currency,
        },
      });
    });

    if (alreadyConfirmed) {
      // Lost the claim: another delivery confirmed it, or the booking expired meanwhile. Either
      // way, a capture that is not the one applied must not vanish.
      if (!options.withoutPayment) await this.recordUnappliedCapture(booking, event);
      return { status: 'already_confirmed', bookingId: booking.id };
    }

    await this.audit.record({
      organizationId: booking.organizationId,
      action: 'BOOKING_CONFIRMED',
      entityType: 'Booking',
      entityId: booking.id,
      metadata: { providerRef: event.providerRef },
    });
    if (couponOverLimit && booking.couponId) {
      await this.audit.record({
        organizationId: booking.organizationId,
        action: 'COUPON_REDEEMED_OVER_LIMIT',
        entityType: 'Coupon',
        entityId: booking.couponId,
        metadata: { bookingId: booking.id, discountMinor: booking.discountMinor },
      });
    }
    this.metrics.recordBookingConfirmed();
    this.metrics.recordPaymentSucceeded();
    this.metrics.recordGmv(booking.totalMinor);
    // Accrue the organizer's proceeds into the event's settlement ledger (best-effort;
    // the event-completion sweep and admin view both re-sync).
    void this.settlements.onPaymentSucceeded(booking.eventId);

    // Deliver the BookingConfirmed fact AFTER commit (ADR-041). Mode-aware: in_process
    // and dual_write_shadow publish directly (unchanged P2 behaviour); outbox mode is a
    // no-op here because the durable row recorded in-tx is delivered by the dispatcher —
    // exactly one production delivery path. Fully isolated from booking correctness.
    if (confirmedEvent) {
      try {
        await this.eventPublisher.deliverAfterCommit([confirmedEvent]);
      } catch {
        this.logger.error(`BookingConfirmed domain event delivery failed for ${booking.id}`);
      }
    }
    return { status: 'confirmed', bookingId: booking.id, tickets: ticketCount };
  }

  /**
   * A provider reports a successful capture that this booking has not applied.
   *
   * Two cases, one treatment: the booking can no longer be paid (expired, cancelled), or it
   * is already paid under a different provider reference (the buyer paid twice). The money is
   * real either way and the platform is holding it. What an operator sees:
   *
   *   - a SUCCEEDED PaymentAttempt on the booking's payment, carrying the provider reference;
   *   - for an unpayable booking, the Payment row's `providerStatus` = 'captured' and
   *     `failureCode` = 'CAPTURED_ON_UNPAYABLE_BOOKING' (its status is left alone, so the money
   *     never counts towards a settlement or payout);
   *   - an OPEN finance discrepancy — PAYMENT_MISSING_INTERNALLY for an unpayable booking,
   *     DUPLICATE_CAPTURE for a second charge — keyed on the provider reference, with the amount,
   *     currency and booking in its detail, in the finance reconciliation queue;
   *   - an audit entry, and an error in the log.
   *
   * Redeliveries do not repeat the attempt, the audit entry or the discrepancy.
   *
   * @returns 'applied' when this IS the capture the booking recorded (a redelivery),
   *   'simulated' for the mock gateway (no money exists, so the caller keeps its old refusal),
   *   'recorded' otherwise.
   */
  private async recordUnappliedCapture(
    booking: { id: string; status: string; organizationId: string; currency: string },
    event: PaymentEvent,
    /** Why the booking cannot take the money, when it is not the booking's own status. */
    reason?: string,
  ): Promise<'applied' | 'simulated' | 'recorded'> {
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId: booking.id },
      select: {
        id: true,
        provider: true,
        status: true,
        providerRef: true,
        providerPaymentIntentId: true,
        providerOrderId: true,
      },
    });
    const applied = !!payment && APPLIED_PAYMENT_STATUSES.includes(payment.status);
    const sameCapture =
      !event.providerRef ||
      (!!payment &&
        [payment.providerRef, payment.providerPaymentIntentId, payment.providerOrderId].includes(
          event.providerRef,
        ));
    if (applied && sameCapture) return 'applied';
    if (payment?.provider === 'mock') return 'simulated';

    const unpayable = !applied;
    const seen = payment
      ? await this.prisma.paymentAttempt.findFirst({
          where: {
            paymentId: payment.id,
            providerRef: event.providerRef,
            status: PaymentAttemptStatus.SUCCEEDED,
          },
          select: { id: true },
        })
      : null;
    if (seen) return 'recorded';

    const detail = unpayable
      ? `Provider captured ${event.amountMinor} ${booking.currency} (${event.providerRef}) for booking ` +
        `${booking.id} (${reason ?? `status ${booking.status}`}), which cannot be paid. No tickets ` +
        'were issued. The late-payment workflow verifies it with the provider, then restores the ' +
        'booking or refunds the customer in full; this item resolves itself with that evidence.'
      : `Provider captured ${event.amountMinor} ${booking.currency} (${event.providerRef}) for booking ` +
        `${booking.id}, which was already paid under ${payment?.providerRef ?? 'another reference'}. ` +
        'The customer was charged twice; the late-payment workflow verifies it and refunds this ' +
        'capture in full, and this item resolves itself with that evidence.';

    if (payment) {
      await this.prisma.paymentAttempt.create({
        data: {
          paymentId: payment.id,
          status: PaymentAttemptStatus.SUCCEEDED,
          providerRef: event.providerRef,
          rawEvent: event as unknown as object,
        },
      });
      if (unpayable) {
        await this.prisma.payment.update({
          where: { id: payment.id },
          data: {
            providerStatus: 'captured',
            failureCode: 'CAPTURED_ON_UNPAYABLE_BOOKING',
            failureMessage: detail.slice(0, 500),
          },
        });
      }
    }
    await this.finance?.fileDiscrepancy({
      type: unpayable ? 'PAYMENT_MISSING_INTERNALLY' : 'DUPLICATE_CAPTURE',
      provider: payment?.provider ?? 'unknown',
      entityRef: event.providerRef || booking.id,
      amountMinor: event.amountMinor,
      currency: booking.currency,
      detail,
    });
    /*
      The durable record the worker puts right: verified with the provider, then the booking
      restored or the money refunded in full, and the refund followed to completion
      (`LateCaptureService`). Before 2026-11-25 the discrepancy above was the whole response,
      and pressing Resolve on it closed the item with the customer's money still held.

      Only with a real provider payment id (a refund needs one) and unless switched OFF. Never
      allowed to fail the webhook: the discrepancy and audit entry already record the money.
    */
    if (
      payment &&
      event.providerRef &&
      !event.providerRef.startsWith('order_') &&
      this.lateCaptureMode() !== 'OFF'
    ) {
      try {
        const discrepancy = await this.prisma.reconciliationDiscrepancy.findFirst({
          where: {
            entityRef: event.providerRef,
            type: unpayable ? 'PAYMENT_MISSING_INTERNALLY' : 'DUPLICATE_CAPTURE',
            status: { in: ['OPEN', 'ASSIGNED'] },
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
        await recordLateCapture(this.prisma, {
          env: resolvePaymentEnv(this.config.get<string>('APP_ENV')),
          kind: unpayable ? 'UNPAYABLE_BOOKING' : 'DUPLICATE_CAPTURE',
          provider: payment.provider,
          providerPaymentId: event.providerRef,
          providerOrderId: event.checkoutSessionId ?? payment.providerOrderId ?? null,
          bookingId: booking.id,
          organizationId: booking.organizationId,
          amountMinor: event.amountMinor,
          currency: event.currency ?? booking.currency,
          discrepancyId: discrepancy?.id ?? null,
        });
      } catch (err) {
        this.logger.error(
          `Late capture ${event.providerRef} could not be recorded for recovery; the finance ` +
            `discrepancy stands. ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await this.audit.record({
      organizationId: booking.organizationId,
      action: unpayable ? 'PAYMENT_CAPTURED_ON_UNPAYABLE_BOOKING' : 'PAYMENT_DUPLICATE_CAPTURE',
      entityType: 'Booking',
      entityId: booking.id,
      metadata: {
        providerRef: event.providerRef,
        amountMinor: event.amountMinor,
        currency: booking.currency,
        bookingStatus: booking.status,
        ...(reason ? { reason } : {}),
      },
    });
    this.logger.error(detail);
    void this.alerts?.notify(
      captureNotAppliedAlert({
        bookingId: booking.id,
        paymentId: payment?.id ?? null,
        provider: payment?.provider ?? 'unknown',
        providerRef: event.providerRef,
        amountMinor: event.amountMinor,
        currency: booking.currency,
        bookingStatus: booking.status,
        duplicate: !unpayable,
        reason,
      }),
    );
    return 'recorded';
  }

  /** See `LATE_CAPTURE_MODE` in configuration.ts. */
  private lateCaptureMode(): 'AUTO' | 'MANUAL' | 'OFF' {
    const v = this.config.get<string>('LATE_CAPTURE_MODE');
    return v === 'AUTO' || v === 'OFF' ? v : 'MANUAL';
  }

  private async fail(event: PaymentEvent) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: event.bookingId },
      include: {
        event: { select: { title: true, venue: { select: { timezone: true, country: true } } } },
        eventSession: {
          select: {
            startsAt: true,
            screen: { select: SHOW_ZONE_SCREEN_SELECT },
          },
        },
      },
    });
    if (!booking)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);

    /*
      A failed attempt on a booking that is ALREADY paid.

      The buyer tried a card that was refused, then paid with net banking; the refusal's
      webhook can land after the success. Marking the payment FAILED would contradict a
      confirmed booking, and a "payment failed" notification would tell somebody holding a
      ticket that they do not have one. The attempt is still recorded; nothing else changes.
    */
    const alreadyPaid = booking.status === BookingStatus.CONFIRMED;
    if (!alreadyPaid) {
      await this.prisma.payment.update({
        where: { bookingId: booking.id },
        data: { status: PaymentStatus.FAILED },
      });
    }
    await this.prisma.paymentAttempt.create({
      data: {
        payment: { connect: { bookingId: booking.id } },
        status: PaymentAttemptStatus.FAILED,
        providerRef: event.providerRef,
        rawEvent: event as unknown as object,
      },
    });
    if (!alreadyPaid) {
      /*
        What the buyer needs to act, and nothing they do not.

        It said "We could not process the payment for booking cmtwoqn9g000aediehsf66ngg" -- a
        database id, because a booking has no public reference until it is paid -- with no
        event, no amount, no reason and no hint of what to do. It now names the event and
        time, the amount, why it failed, and how long the seats are held.

        One per booking: a buyer retrying at the checkout is already looking at the reason on
        screen, and a notification per attempt fills their inbox with the same news.
      */
      await this.notifications.send({
        type: NotificationType.PAYMENT_FAILED,
        userId: booking.userId,
        toEmail: booking.buyerEmail,
        intentKey: `payment-failed:${booking.id}`,
        payload: {
          bookingId: booking.id,
          reference: booking.reference ?? '',
          eventTitle: booking.event?.title ?? '',
          startsAt: booking.eventSession?.startsAt?.toISOString() ?? '',
          timeZone: showTimezone(booking.eventSession?.screen, booking.event?.venue) ?? '',
          amountMinor: booking.totalMinor,
          currency: booking.currency,
          reason: event.failure?.reason ?? '',
          heldUntil: booking.holdExpiresAt?.toISOString() ?? '',
        },
      });
    }
    this.metrics.recordPaymentFailed();
    // The inventory hold stays until it expires, allowing the buyer to retry.
    return { status: 'failed', bookingId: booking.id };
  }
}

/** The normalized code of a failed call, for the attempt record. Never the provider's text. */
function attemptErrorCode(err: unknown): string {
  return err instanceof PaymentProviderError
    ? err.code
    : err instanceof Error
      ? err.name
      : 'UNKNOWN';
}
