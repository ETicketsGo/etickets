import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppException, ErrorCodes } from '../../common/errors';
import type {
  CancelInput,
  CreatePaymentInput,
  HealthCheckResult,
  PaymentEvent,
  PaymentIntent,
  PaymentProvider,
  PaymentStatusResult,
  ProcessingFeeLookup,
  ProviderRefundRecord,
  RefundInput,
  RefundResult,
  WebhookInput,
} from './payment-provider.interface';
import { PaymentMethod, type PaymentProviderCapabilities } from '../domain/payment-capabilities';
import { PaymentNotCapturedError } from '../domain/payment-errors';

/**
 * Local mock provider. Simulates a real gateway: payments complete out-of-band
 * via a signed webhook (never trusted from a browser redirect). The signing
 * secret stands in for the provider's webhook secret.
 */
@Injectable()
export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock';
  readonly webhookSignatureHeader = 'x-payment-signature';
  /** The dummy provider simulates everything, everywhere (local/dev/QA only). */
  readonly capabilities: PaymentProviderCapabilities = {
    countries: ['*'],
    currencies: ['*'],
    paymentMethods: [
      PaymentMethod.CARD,
      PaymentMethod.UPI,
      PaymentMethod.NETBANKING,
      PaymentMethod.WALLET,
      PaymentMethod.APPLE_PAY,
      PaymentMethod.GOOGLE_PAY,
    ],
    supportsPartialRefunds: true,
    supportsMultiplePartialRefunds: true,
    supportsAuthorizeCapture: true,
    supportsVoid: true,
    supportsIdempotentVoid: true,
    supportsPaymentStatusQuery: true,
    supportsFullRefund: true,
    supportsIdempotentRefund: true,
    supportsRefundStatusQuery: true,
    refundMayBeAsynchronous: false,
    /*
      FALSE, because this adapter implements no transfer surface at all - no `createTransfer`,
      no `getTransferState`. Declaring otherwise was a capability claiming something its adapter
      cannot do, which is the exact failure the capability model exists to prevent.
      `adapter-capability-honesty.spec.ts` now checks every adapter against its own methods.
    */
    supportsIdempotentTransfer: false,
    supportsTransferStatusQuery: false,
    supportsConnectedAccounts: false,
    supportsApplePay: true,
    supportsGooglePay: true,
    supportsUPI: true,
    supportsNetBanking: true,
    supportsWallets: true,
  };
  private readonly secret: string;

  constructor(config: ConfigService) {
    this.secret = config.getOrThrow<string>('PAYMENT_WEBHOOK_SECRET');
  }

  async healthCheck(): Promise<HealthCheckResult> {
    return { healthy: true, mode: 'dummy', message: 'dummy provider — no external calls' };
  }

  async createPayment(input: CreatePaymentInput): Promise<PaymentIntent> {
    const providerRef = `mock_pi_${randomBytes(10).toString('hex')}`;
    return {
      providerRef,
      clientActionUrl: `/api/payments/${input.bookingId}/mock-pay`,
      status: 'REQUIRES_PAYMENT',
    };
  }

  /** Produces a signed webhook payload, as a real provider's server would. */
  signEvent(event: PaymentEvent): WebhookInput {
    const rawBody = JSON.stringify(event);
    const signature = createHmac('sha256', this.secret).update(rawBody).digest('hex');
    return { rawBody, signature };
  }

  async verifyWebhook(input: WebhookInput): Promise<PaymentEvent> {
    const expected = createHmac('sha256', this.secret).update(input.rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(input.signature ?? '');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppException(
        ErrorCodes.PAYMENT_WEBHOOK_INVALID,
        'Invalid webhook signature.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return JSON.parse(input.rawBody) as PaymentEvent;
  }

  /**
   * Refunds this process has "made", per payment, so `findPaymentRefunds` can answer the way a
   * real provider's lookup does. In memory: a restart forgets them, as a dev mock may.
   */
  private readonly refunds = new Map<string, ProviderRefundRecord[]>();

  /**
   * Refund — DEV/TEST scenarios (ADR-043 P5.3B Phase 6) encoded in the input providerRef via a
   * `#scenario` suffix: `#refundfail` → FAILED, `#refundambiguous` → throws (the executor
   * recovers via getRefund), `#refundlost` → the refund is made and THEN the call throws (the
   * answer was lost on the way back), `#refundunknown` → throws, and so does the lookup,
   * `#refundunpaid` → throws, and the lookup answers that nothing was ever captured (Razorpay's
   * answer for an order nobody paid). Otherwise COMPLETED. Idempotent: repeating a refund with
   * the same key (or with no key) returns the same COMPLETED result.
   */
  async refund(input: RefundInput): Promise<RefundResult> {
    const scenario = this.scenario(input.providerRef);
    if (scenario === 'refundfail') return { providerRef: input.providerRef, status: 'FAILED' };
    if (
      scenario === 'refundambiguous' ||
      scenario === 'refundunknown' ||
      scenario === 'refundunpaid'
    ) {
      throw new AppException(
        ErrorCodes.INTERNAL,
        'mock refund ambiguous',
        HttpStatus.GATEWAY_TIMEOUT,
      );
    }
    const ref = `mock_rf_${this.hash(
      input.idempotencyKey ? `${input.providerRef}|${input.idempotencyKey}` : input.providerRef,
    )}`;
    const made = this.refunds.get(input.providerRef) ?? [];
    if (!made.some((r) => r.refundRef === ref)) {
      made.push({
        refundRef: ref,
        amountMinor: input.amountMinor,
        status: 'COMPLETED',
        idempotencyKey: input.idempotencyKey ?? null,
        createdAt: new Date(),
      });
      this.refunds.set(input.providerRef, made);
    }
    if (scenario === 'refundlost') {
      throw new AppException(
        ErrorCodes.INTERNAL,
        'mock refund answer lost',
        HttpStatus.GATEWAY_TIMEOUT,
      );
    }
    return { providerRef: ref, status: 'COMPLETED' };
  }

  /** The payment's refunds (dev/test). `#refundunknown` → the lookup cannot answer either. */
  async findPaymentRefunds(paymentRef: string): Promise<ProviderRefundRecord[]> {
    if (this.scenario(paymentRef) === 'refundunpaid') {
      throw new PaymentNotCapturedError(
        paymentRef,
        `The test provider holds no captured payment for ${paymentRef}: nothing was paid on it, so there is nothing to refund.`,
      );
    }
    if (this.scenario(paymentRef) === 'refundunknown') {
      throw new AppException(
        ErrorCodes.INTERNAL,
        'mock refund lookup unavailable',
        HttpStatus.GATEWAY_TIMEOUT,
      );
    }
    return [...(this.refunds.get(paymentRef) ?? [])];
  }

  /**
   * The test provider charges nothing to process a payment, so its fee is a known zero.
   * `#feeunknown` in the ref answers NOT_YET, `#feeerror` cannot be asked: both for tests.
   */
  async getProcessingFee(paymentRef: string): Promise<ProcessingFeeLookup> {
    if (this.scenario(paymentRef) === 'feeerror') {
      throw new AppException(
        ErrorCodes.INTERNAL,
        'mock fee lookup unavailable',
        HttpStatus.GATEWAY_TIMEOUT,
      );
    }
    if (this.scenario(paymentRef) === 'feeunknown') {
      return { kind: 'NOT_YET', reason: 'The test provider has not stated a fee yet.' };
    }
    return { kind: 'KNOWN', feeMinor: 0, taxMinor: 0, currency: '', source: 'mock_no_fee' };
  }

  /** Refund status query (dev/test). `#reffail` → FAILED, otherwise COMPLETED (recovered). */
  async getRefund(refundRef: string): Promise<RefundResult> {
    return {
      providerRef: refundRef,
      status: this.scenario(refundRef) === 'reffail' ? 'FAILED' : 'COMPLETED',
    };
  }

  private hash(s: string): string {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return Math.abs(h).toString(16);
  }

  /**
   * Void (cancel) an authorization — DEV/TEST ONLY (ADR-043 P5.3B Phase 5). Deterministic
   * scenarios encoded in the providerRef via a `#scenario` suffix so tests never rely on
   * randomness: `#captured` → CAPTURED (not voidable), `#ambiguous`/`#voidfail` → throws (the
   * executor recovers via getPayment), otherwise CANCELLED (voided). Idempotent: cancelling an
   * already-cancelled authorization returns CANCELLED again.
   */
  async cancel(input: CancelInput): Promise<PaymentStatusResult> {
    const scenario = this.scenario(input.providerRef);
    if (scenario === 'captured') {
      return {
        providerRef: input.providerRef,
        status: 'CAPTURED',
        amountMinor: 0,
        currency: 'USD',
      };
    }
    if (scenario === 'ambiguous' || scenario === 'voidfail') {
      throw new AppException(
        ErrorCodes.INTERNAL,
        'mock void ambiguous',
        HttpStatus.GATEWAY_TIMEOUT,
      );
    }
    return { providerRef: input.providerRef, status: 'CANCELLED', amountMinor: 0, currency: 'USD' };
  }

  /** Payment status query (dev/test). Recovers ambiguous voids as CANCELLED; `#retry` stays AUTHORIZED. */
  async getPayment(providerRef: string): Promise<PaymentStatusResult> {
    const scenario = this.scenario(providerRef);
    const status =
      scenario === 'captured' ? 'CAPTURED' : scenario === 'retry' ? 'AUTHORIZED' : 'CANCELLED'; // default + ambiguous → recovered as voided
    return { providerRef, status, amountMinor: 0, currency: 'USD' };
  }

  private scenario(ref: string): string {
    const i = ref.indexOf('#');
    return i >= 0 ? ref.slice(i + 1) : '';
  }
}
