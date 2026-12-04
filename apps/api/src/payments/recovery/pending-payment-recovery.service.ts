import { Injectable, Logger, Optional } from '@nestjs/common';
import { PaymentStatus } from '@eticketsgo/shared-types';
import { MetricsService } from '../../metrics/metrics.service';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import { PaymentsService } from '../payments.service';
import {
  lookUpOrderPayments,
  verdictFromOrderPayments,
  type CapturedPaymentVerdict,
} from './captured-payment-verdict';
import { OpsAlertService } from '../../ops/alerts/ops-alert.service';
import { expiryFoundCaptureAlert } from '../../ops/alerts/ops-alert-messages';
import { AppException } from '../../common/errors';
import type { AbandonedCheckoutEvidence } from '../../inventory/expire-pending-booking';

/**
 * What the sweep is allowed to do with a lapsed booking.
 *
 * `release` - give the stock back, the ordinary abandoned cart.
 * `recovered` - the provider had the money; the booking went through the canonical
 *   confirmation path instead of being thrown away.
 * `hold_back` - we could not find out. The stock stays held and the next sweep asks again.
 */
export type ExpiryGuardOutcome = 'release' | 'recovered' | 'hold_back';

/** The booking fields the guard needs; a subset of the sweep's candidate rows. */
export interface GuardableBooking {
  id: string;
  /** When the hold lapsed; bounds how long an in-flight attempt may keep the seats. */
  holdExpiresAt?: Date;
  payment: { provider: string; status: string; providerOrderId: string | null } | null;
}

/**
 * How long past its hold a booking keeps its seats while the provider shows a payment attempt
 * that may still succeed (a UPI request awaiting the buyer, or an authorization awaiting
 * capture).
 *
 * Razorpay marks an unanswered attempt failed after about 10 minutes, and its Checkout closes
 * 30 seconds before the hold (`checkout-window.ts`), so 15 minutes covers a buyer who is
 * mid-approval in their UPI app when the hold runs out. Bounded so one stuck attempt cannot
 * hold stock for ever; a capture that lands later still is handled by `LateCaptureService`,
 * which restores or refunds it.
 */
export const IN_FLIGHT_GRACE_MS = 15 * 60_000;

/**
 * How long a buyer's cancel waits for the provider before treating the answer as unknown.
 *
 * The cancel is a request a person is waiting on, so it must never hang on a slow gateway. An
 * unanswered question is `unverifiable`: the booking is still cancelled, the payment stays
 * open, and `CancelledCheckoutResolverService` asks again.
 */
export const CANCEL_PROVIDER_TIMEOUT_MS = 8_000;

/**
 * What a buyer's cancel may do, once the provider has been asked.
 *
 * `paid` - the provider holds the buyer's money; the booking is NOT cancelled.
 * `cancel` - cancel. `noPayment` is set only when the provider listed the order with nothing
 *   settled, authorized or in progress: the payment closes with the booking. `awaiting` is set
 *   when the payment must stay open for reconciliation (an attempt still running, or no
 *   definite answer). Neither is set when no gateway checkout was ever opened.
 */
export type CancelCheck =
  | { outcome: 'paid'; providerRef: string }
  | {
      outcome: 'cancel';
      noPayment?: AbandonedCheckoutEvidence;
      awaiting?: { verdict: 'in_progress' | 'unverifiable'; reason: string };
    };

/** The payment fields the cancel check needs. */
export interface CancellablePayment {
  provider: string;
  status: string;
  providerOrderId: string | null;
}

/**
 * Stops a captured payment being discarded as an abandoned cart.
 *
 * -- THE INCIDENT ---------------------------------------------------------------------
 * A real UPI payment was captured in production and every webhook delivery was rejected,
 * because the webhook secret did not match. Ten minutes later the hold lapsed and the
 * expiry sweep released the inventory: ETicketsGo held the buyer's money, the booking said
 * EXPIRED, no ticket existed and - worst of all - nothing anywhere recorded that money had
 * been taken. See `docs/incidents/2026-10-06-payment-capture-without-confirmation.md`.
 *
 * The sweep's query is the reason. It selects on `status = PENDING_PAYMENT` and a lapsed
 * `holdExpiresAt`, which cannot distinguish "nobody paid" from "somebody paid and we were
 * not told". The platform already had the right safety net for a capture against an
 * unpayable booking - `recordUnappliedCapture` - but it sits BEHIND webhook signature
 * verification, so a rejected webhook never reaches it.
 *
 * -- WHAT THIS DOES -------------------------------------------------------------------
 * Before the stock goes back, ASK THE PROVIDER - but only when the buyer actually opened
 * the gateway. That gate matters for availability as much as for correctness: a cart
 * abandoned before the payment screen has no order to ask about, so the overwhelming
 * majority of sweeps still make no network call at all, and a provider outage cannot
 * freeze inventory platform-wide.
 *
 * -- WHY IT REUSES processVerifiedEvent -----------------------------------------------
 * Recovery deliberately builds the same `payment.succeeded` event a webhook would and
 * hands it to the same entry point. That is not convenience: it is how exactly-once is
 * inherited rather than reimplemented. `confirm` claims the booking with a conditional
 * update on PENDING_PAYMENT, so a webhook and a recovery racing each other produce one
 * confirmation, one ticket and one set of finance rows - and if the booking can no longer
 * be paid, the SAME path records the unapplied capture for a person to refund. A second
 * fulfillment path here would have to re-earn all of that, and would drift from it.
 */
@Injectable()
export class PendingPaymentRecoveryService {
  private readonly logger = new Logger(PendingPaymentRecoveryService.name);

  constructor(
    private readonly resolver: PaymentProviderResolver,
    private readonly payments: PaymentsService,
    private readonly metrics: MetricsService,
    // Optional so a hand-built service in a unit test needs no alert double.
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  /**
   * Does this booking even need asking about? True only once the buyer opened the gateway
   * and a provider order exists to ask about.
   *
   * Kept separate and synchronous so callers that must not make a network call - booking
   * creation, which runs the sweep inline on the hot path - can still recognise the
   * dangerous set and leave it alone instead of releasing it blind.
   */
  needsProviderCheck(booking: GuardableBooking): boolean {
    const p = booking.payment;
    return !!p && p.status === PaymentStatus.PROCESSING && !!p.providerOrderId;
  }

  /**
   * Ask the provider, and act on the answer.
   *
   * Never throws: a guard that throws would abort the whole sweep and strand every other
   * lapsed booking behind one unreachable gateway. An error becomes `hold_back`, which is
   * the safe answer anyway.
   */
  async guardExpiry(booking: GuardableBooking): Promise<ExpiryGuardOutcome> {
    return (await this.guardExpiryWithEvidence(booking)).outcome;
  }

  /**
   * `guardExpiry`, plus the provider's proof when it says nobody paid.
   *
   * `abandoned` is set ONLY for `release` after the provider listed the order with no payment
   * settled, authorized or in progress. A release past the in-flight grace carries none: an
   * attempt was still open, so the payment stays PROCESSING and the daily reconciliation asks
   * again. A cart that never reached the gateway carries none either: its payment is still
   * REQUIRES_PAYMENT and is closed by the release itself.
   */
  async guardExpiryWithEvidence(
    booking: GuardableBooking,
  ): Promise<{ outcome: ExpiryGuardOutcome; abandoned?: AbandonedCheckoutEvidence }> {
    if (!this.needsProviderCheck(booking)) return { outcome: 'release' };
    const payment = booking.payment as NonNullable<GuardableBooking['payment']>;
    const orderId = payment.providerOrderId as string;
    const checkedAt = new Date();
    const { outcome, noPayment } = await this.decideExpiry(booking);
    if (outcome !== 'release' || !noPayment) return { outcome };
    return {
      outcome,
      abandoned: { provider: payment.provider, providerOrderId: orderId, checkedAt },
    };
  }

  /**
   * Has the buyer reached the gateway, so that cancelling must ask the provider first?
   * PROCESSING (an opened order) or AUTHORIZED, with a provider order to ask about.
   */
  needsCancelCheck(payment: CancellablePayment | null | undefined): boolean {
    return (
      !!payment &&
      (payment.status === PaymentStatus.PROCESSING || payment.status === 'AUTHORIZED') &&
      !!payment.providerOrderId
    );
  }

  /**
   * Ask the provider before a buyer's cancel decides the payment's outcome.
   *
   * A cancel is not a payment failure. The buyer may have paid a moment ago and the webhook
   * not reached us yet, or still be approving a UPI request. So:
   *   - captured: refused (`paid`). The capture is put through the canonical confirmation path
   *     now, exactly as the expiry guard does, so the booking confirms instead of being thrown
   *     away; if that fails, the webhook or the expiry sweep confirms it later.
   *   - none: cancel, and close the payment as CHECKOUT_CANCELLED in the same transaction.
   *   - in_progress / unverifiable (including a timeout): cancel, and leave the payment open
   *     for reconciliation. Never failed on uncertainty.
   *
   * Never throws, and never waits longer than `CANCEL_PROVIDER_TIMEOUT_MS`.
   */
  async checkBeforeCancel(booking: {
    id: string;
    payment: CancellablePayment | null;
  }): Promise<CancelCheck> {
    if (!this.needsCancelCheck(booking.payment)) return { outcome: 'cancel' };
    const payment = booking.payment as CancellablePayment;
    const orderId = payment.providerOrderId as string;
    const checkedAt = new Date();
    const verdict = await this.askProvider(payment.provider, orderId, CANCEL_PROVIDER_TIMEOUT_MS);

    if (verdict.kind === 'none') {
      this.metrics.recordPaymentWebhook?.(payment.provider, 'cancel_no_capture');
      return {
        outcome: 'cancel',
        noPayment: { provider: payment.provider, providerOrderId: orderId, checkedAt },
      };
    }
    if (verdict.kind === 'in_progress' || verdict.kind === 'unverifiable') {
      this.logger.warn(
        `Cancelling booking ${booking.id} with ${payment.provider} order ${orderId} unresolved ` +
          `(${verdict.kind}: ${verdict.reason}). The payment stays open for reconciliation.`,
      );
      this.metrics.recordPaymentWebhook?.(payment.provider, `cancel_${verdict.kind}`);
      return { outcome: 'cancel', awaiting: { verdict: verdict.kind, reason: verdict.reason } };
    }

    // Captured: the buyer has paid. Confirm it now rather than cancel it.
    this.logger.error(
      `Refusing to cancel booking ${booking.id}: ${payment.provider} reports order ${orderId} ` +
        `PAID as ${verdict.providerRef}. Routing through the canonical confirmation path.`,
    );
    this.metrics.recordPaymentWebhook?.(payment.provider, 'cancel_capture_found');
    try {
      await this.payments.processVerifiedEvent({
        type: 'payment.succeeded',
        bookingId: booking.id,
        providerRef: verdict.providerRef,
        amountMinor: verdict.amountMinor,
        currency: verdict.currency,
        checkoutSessionId: orderId,
      });
    } catch (err) {
      // The booking stays PENDING_PAYMENT; the webhook or the expiry guard confirms it later.
      this.logger.error(
        `Confirming booking ${booking.id} after a refused cancel failed; left for the webhook ` +
          `and the expiry guard: ${(err as Error)?.message}`,
      );
    }
    return { outcome: 'paid', providerRef: verdict.providerRef };
  }

  /**
   * Shut the checkout where the provider can, then classify the order: the same two questions
   * the expiry guard asks, bounded by `timeoutMs`. A checkout that cannot be shut, a timeout or
   * any error is `unverifiable`. Never throws.
   *
   * Shutting first matters for Stripe: an open Checkout Session could still be paid, so its
   * lookup refuses to answer until the session is expired. Razorpay has no way to shut an
   * order, and the lookup alone decides.
   */
  async askProvider(
    providerName: string,
    orderId: string,
    timeoutMs: number = CANCEL_PROVIDER_TIMEOUT_MS,
  ): Promise<CapturedPaymentVerdict> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<CapturedPaymentVerdict>((resolve) => {
      timer = setTimeout(
        () =>
          resolve(
            verdictFromOrderPayments(null, `${providerName} did not answer in ${timeoutMs} ms`),
          ),
        timeoutMs,
      );
    });
    const ask = (async (): Promise<CapturedPaymentVerdict> => {
      const closed = await this.closeCheckout(providerName, orderId);
      if (closed !== true) {
        return verdictFromOrderPayments(null, `checkout could not be closed (${closed})`);
      }
      return this.classifyOrder(providerName, orderId);
    })().catch((err: unknown) => verdictFromOrderPayments(null, (err as Error)?.message));
    try {
      return await Promise.race([ask, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async decideExpiry(
    booking: GuardableBooking,
  ): Promise<{ outcome: ExpiryGuardOutcome; noPayment: boolean }> {
    const payment = booking.payment as NonNullable<GuardableBooking['payment']>;
    const orderId = payment.providerOrderId as string;

    /*
      Close the checkout first, then ask what happened on it. A checkout still open after the
      hold lapses can be paid at any moment - including after the seat is resold - so it is
      shut before the seat goes back. If it cannot be shut (the provider is unreachable, or
      refuses because the buyer is mid-payment) nothing is released: the next sweep tries again.
    */
    const closed = await this.closeCheckout(payment.provider, orderId);
    if (closed !== true) {
      this.logger.warn(
        `Holding back expiry of booking ${booking.id}: ${payment.provider} checkout ${orderId} ` +
          `could not be closed (${closed}). Stock stays held; will retry.`,
      );
      this.metrics.recordPaymentWebhook?.(payment.provider, 'expiry_close_failed');
      return { outcome: 'hold_back', noPayment: false };
    }

    const verdict = await this.classifyOrder(payment.provider, orderId);

    if (verdict.kind === 'none') {
      this.metrics.recordPaymentWebhook?.(payment.provider, 'expiry_no_capture');
      return { outcome: 'release', noPayment: true };
    }

    if (verdict.kind === 'in_progress') {
      const lapsed = booking.holdExpiresAt?.getTime() ?? 0;
      if (Date.now() < lapsed + IN_FLIGHT_GRACE_MS) {
        this.logger.warn(
          `Holding back expiry of booking ${booking.id}: ${payment.provider} order ${orderId} ` +
            `has an attempt in flight (${verdict.providerRef}: ${verdict.reason}). Seats stay ` +
            'held so the buyer can finish paying.',
        );
        this.metrics.recordPaymentWebhook?.(payment.provider, 'expiry_attempt_in_flight');
        return { outcome: 'hold_back', noPayment: false };
      }
      /*
        Past the grace: released. If the attempt is captured after all, that capture reaches
        `recordUnappliedCapture` and the late-capture workflow restores or refunds it.
      */
      this.logger.warn(
        `Releasing booking ${booking.id} past its in-flight grace: ${payment.provider} attempt ` +
          `${verdict.providerRef} is still unfinished (${verdict.reason}).`,
      );
      this.metrics.recordPaymentWebhook?.(payment.provider, 'expiry_in_flight_grace_over');
      return { outcome: 'release', noPayment: false };
    }

    if (verdict.kind === 'unverifiable') {
      /*
        The stock stays held. An unreleased seat is an inventory delay a person can fix; a
        released seat whose buyer has paid is money taken for nothing, and is not
        recoverable by anyone. The sweep runs every minute, so this resolves itself as soon
        as the provider answers again.
      */
      this.logger.warn(
        `Holding back expiry of booking ${booking.id}: ${payment.provider} order ${orderId} ` +
          `could not be verified (${verdict.reason}). Stock stays held; will retry.`,
      );
      this.metrics.recordPaymentWebhook?.(payment.provider, 'expiry_unverifiable');
      return { outcome: 'hold_back', noPayment: false };
    }

    // Captured. The money is with the provider and we were never told about it.
    this.logger.error(
      `RECOVERING booking ${booking.id}: ${payment.provider} reports order ${orderId} PAID ` +
        `as ${verdict.providerRef} (${verdict.amountMinor} ${verdict.currency}) but no ` +
        `confirmation was received. Routing through the canonical confirmation path.`,
    );
    this.metrics.recordPaymentWebhook?.(payment.provider, 'expiry_capture_recovered');
    const captured = {
      bookingId: booking.id,
      provider: payment.provider,
      providerOrderId: orderId,
      providerRef: verdict.providerRef,
      amountMinor: verdict.amountMinor,
      currency: verdict.currency,
    };

    try {
      await this.payments.processVerifiedEvent({
        type: 'payment.succeeded',
        bookingId: booking.id,
        providerRef: verdict.providerRef,
        amountMinor: verdict.amountMinor,
        // So the confirm path checks the currency charged, not just the number.
        currency: verdict.currency,
        checkoutSessionId: orderId,
      });
    } catch (err) {
      /*
        Recovery failed - an amount disagreement, a cancelled session, anything the confirm
        path refuses. The booking is STILL not released: we know money was captured, and
        that fact outranks tidying up inventory. Left for the next sweep and for a person.
      */
      this.logger.error(
        `Recovery of booking ${booking.id} failed; stock stays held: ${(err as Error).message}`,
      );
      this.metrics.recordPaymentWebhook?.(payment.provider, 'expiry_recovery_failed');
      void this.alerts?.notify(
        expiryFoundCaptureAlert({
          ...captured,
          outcome: 'recovery_failed',
          errorCode: err instanceof AppException ? err.code : (err as Error)?.name,
        }),
      );
      return { outcome: 'hold_back', noPayment: false };
    }
    /*
      Recovered, and still worth a person's attention: money reached the provider and no
      confirmation reached us, which is how the 2026-10-06 incident looked from the inside.
    */
    void this.alerts?.notify(expiryFoundCaptureAlert({ ...captured, outcome: 'recovered' }));
    return { outcome: 'recovered', noPayment: false };
  }

  /**
   * Shut the provider checkout so it can no longer be paid. `true` when it is shut or was
   * never open; otherwise the reason it could not be. An adapter without `closeOrder` (its
   * orders cannot be paid after the fact, or it has no way to shut them) counts as shut, and
   * the order lookup that follows still decides.
   */
  private async closeCheckout(providerName: string, orderId: string): Promise<true | string> {
    let provider: { closeOrder?: (id: string) => Promise<unknown> };
    try {
      provider = this.resolver.get(providerName) as never;
    } catch {
      return `provider ${providerName} unavailable`;
    }
    if (!provider.closeOrder) return true;
    try {
      await provider.closeOrder(orderId);
      return true;
    } catch (err) {
      return (err as Error)?.message ?? 'unknown error';
    }
  }

  /** The provider question, with every failure mode collapsed to `unverifiable`. */
  private async classifyOrder(
    providerName: string,
    orderId: string,
  ): Promise<CapturedPaymentVerdict> {
    let provider: { findOrderPayments?: (id: string) => Promise<unknown> };
    try {
      provider = this.resolver.get(providerName) as never;
    } catch {
      return verdictFromOrderPayments(null, `provider ${providerName} unavailable`);
    }
    if (!provider.findOrderPayments) {
      // An adapter that cannot look an order up can never clear a booking for release.
      return verdictFromOrderPayments(null, `${providerName} cannot look up order payments`);
    }
    try {
      const payments = await lookUpOrderPayments(() => provider.findOrderPayments!(orderId));
      return verdictFromOrderPayments(payments as never);
    } catch (err) {
      return verdictFromOrderPayments(null, (err as Error).message);
    }
  }
}
