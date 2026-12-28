import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PendingPaymentRecoveryService } from './recovery/pending-payment-recovery.service';
import { LateCaptureService } from './recovery/late-capture.service';
import { StuckPaymentReconciliationService } from './recovery/stuck-payment-reconciliation.service';
import { CancelledCheckoutResolverService } from './recovery/cancelled-checkout-resolver.service';
import { LateCaptureController } from './recovery/late-capture.controller';
import { MockPaymentProvider } from './provider/mock-payment.provider';
import { PAYMENT_PROVIDER } from './provider/payment-provider.interface';
import { selectPaymentProvider } from './provider/payment-provider.factory';
import { PaymentConfigModule } from './configuration/payment-config.module';
import { PaymentProviderRegistry } from './orchestration/provider-registry';
import { PaymentOrchestrator } from './orchestration/payment-orchestrator.service';
import { PaymentProviderFactory } from './provider/factory/payment-provider.factory';
import { MerchantOnboardingController } from './onboarding/merchant-onboarding.controller';
import { MerchantOnboardingService } from './onboarding/merchant-onboarding.service';
import { PromotionController } from './promotion/promotion.controller';
import { PromotionService } from './promotion/promotion.service';
import { SandboxCertificationService } from './certification/sandbox-certification.service';
import { PaymentLiveReadinessService } from './readiness/payment-live-readiness.service';
import { FinanceReconciliationController } from './finance/finance-reconciliation.controller';
import { FinanceReconciliationService } from './finance/finance-reconciliation.service';
import { PaymentOutageController } from './outage/payment-outage.controller';
import { PaymentOutageService } from './outage/payment-outage.service';
import { LaunchGateService } from './launch/launch-gate.service';
import { OpsModule } from '../ops/ops.module';
import { PaymentAdminController } from './admin/payment-admin.controller';
import { PaymentAdminService } from './admin/payment-admin.service';
import { WebhookRouter } from './webhooks/webhook-router.service';
import { PaymentReconciliationService } from './reconciliation/payment-reconciliation.service';
import { OrganizerConnectController } from './connect/organizer-connect.controller';
import { OrganizerConnectService } from './connect/organizer-connect.service';
import { StripeWebhookController } from './webhooks/stripe/stripe-webhook.controller';
import { StripeWebhookService } from './webhooks/stripe/stripe-webhook.service';
import { StripeWebhookProcessor } from './webhooks/stripe/stripe-webhook.processor';
import { StripeWebhookReviewService } from './webhooks/stripe/stripe-webhook-review.service';
import { SettlementController } from './settlement/settlement.controller';
import { SettlementService } from './settlement/settlement.service';
import { ReconciliationReaderRegistry } from './settlement/reconciliation-reader.registry';
import { ReversalReconciliationService } from './settlement/reversal-reconciliation.service';
import { TransferReconciliationService } from './settlement/transfer-reconciliation.service';
import { TransferObservationWorker } from './settlement/transfer-observation.worker';
import { TransferReaderRegistry } from './settlement/transfer-reader.registry';
import { RouteTransferService } from './settlement/route-transfer.service';
import { AutomaticPayoutService } from './settlement/automatic-payout.service';
import { OrganizerPayoutsService } from './settlement/organizer-payouts.service';
import { OrganizerPayoutsController } from './settlement/organizer-payouts.controller';
import { StripeTreasuryClient } from './treasury/stripe-treasury.client';
import { StripeMoneyPositionService } from './treasury/stripe-money-position.service';
import { PlatformEarningsSweepService } from './treasury/platform-earnings-sweep.service';
import { ConnectedPayoutsService } from './treasury/connected-payouts.service';
import { MoneyPositionController } from './treasury/money-position.controller';
import { PayoutSettingsService } from '../payouts/payout-settings.service';
import { DisputeService } from './dispute/dispute.service';
import { DisputeController } from './dispute/dispute.controller';
import { PaymentProviderResolver } from './provider/payment-provider.resolver';
import { RazorpayOrderService } from './razorpay/razorpay-order.service';
import { OrderAttemptsService } from './order-attempts/order-attempts.service';
import { OrderAttemptReconciler } from './order-attempts/order-attempt-reconciler.service';
import { RazorpayMethodsService } from './razorpay/razorpay-methods.service';
import { RazorpayPaymentController } from './razorpay/razorpay-payment.controller';
import { RazorpayWebhookService } from './razorpay/razorpay-webhook.service';
import { RazorpayWebhookProcessor } from './razorpay/razorpay-webhook.processor';
import { RazorpayWebhookController } from './razorpay/razorpay-webhook.controller';
import { RazorpayConnectService } from './razorpay/razorpay-connect.service';
import { RazorpayLinkedAccountService } from './razorpay/razorpay-linked-account.service';
import { RazorpayConnectController } from './razorpay/razorpay-connect.controller';
import { InventoryModule } from '../inventory/inventory.module';
import { BookingReferenceModule } from '../bookings/booking-reference.module';
import { ReceiptsModule } from '../receipts/receipts.module';
import { CommerceModule } from '../commerce/commerce.module';

@Module({
  imports: [
    InventoryModule,
    PaymentConfigModule,
    OpsModule,
    BookingReferenceModule,
    CommerceModule,
    ReceiptsModule,
  ],
  controllers: [
    OrganizerPayoutsController,
    PaymentsController,
    LateCaptureController,
    PaymentAdminController,
    MerchantOnboardingController,
    PromotionController,
    FinanceReconciliationController,
    MoneyPositionController,
    PaymentOutageController,
    OrganizerConnectController,
    StripeWebhookController,
    SettlementController,
    DisputeController,
    RazorpayPaymentController,
    RazorpayWebhookController,
    RazorpayConnectController,
  ],
  providers: [
    PendingPaymentRecoveryService,
    LateCaptureService,
    StuckPaymentReconciliationService,
    CancelledCheckoutResolverService,
    PaymentsService,
    // Mock stays registered (default provider + PaymentsService's dev mock-pay path).
    MockPaymentProvider,
    // Active provider, keyed on PAYMENT_PROVIDER_NAME (default 'mock'). Only the
    // selected provider is constructed, so Stripe/Razorpay keys are never required
    // unless that provider is chosen.
    {
      provide: PAYMENT_PROVIDER,
      inject: [ConfigService, MockPaymentProvider],
      useFactory: selectPaymentProvider,
    },
    // Orchestration: routes + fails over across constructed provider adapters.
    PaymentProviderRegistry,
    PaymentOrchestrator,
    // Production binding: builds provider instances from config + secret manager.
    PaymentProviderFactory,
    // Merchant onboarding workflow.
    MerchantOnboardingService,
    // Environment promotion (validate → approve → apply).
    PromotionService,
    // Sandbox certification (10-step evidence run).
    SandboxCertificationService,
    // Production safety controls: payment-live readiness checklist.
    PaymentLiveReadinessService,
    // Finance reconciliation + discrepancy queue.
    FinanceReconciliationService,
    // Provider outage operations (suspensions + failover controls).
    PaymentOutageService,
    // Final launch gate (matrices + GO/NO-GO aggregation).
    LaunchGateService,
    // Admin console backend for runtime payment configuration.
    PaymentAdminService,
    // Multi-provider webhook routing + reconciliation/settlement.
    WebhookRouter,
    PaymentReconciliationService,
    // Organizer Stripe Connect onboarding (marketplace, US).
    OrganizerConnectService,
    // Durable, idempotent Stripe webhook pipeline (ingest + async processor).
    StripeWebhookService,
    StripeWebhookProcessor,
    StripeWebhookReviewService,
    // Marketplace settlement lifecycle + transfers.
    SettlementService,
    ReconciliationReaderRegistry,
    ReversalReconciliationService,
    TransferReconciliationService,
    TransferObservationWorker,
    TransferReaderRegistry,
    // Automatic organizer payouts (India Route held transfers; the release job).
    RouteTransferService,
    AutomaticPayoutService,
    OrganizerPayoutsService,
    // Platform earnings sweep + organizer bank payouts (Stripe).
    StripeTreasuryClient,
    StripeMoneyPositionService,
    PlatformEarningsSweepService,
    ConnectedPayoutsService,
    // The holding period terms, read by the release job (stateless; also provided by PayoutsModule).
    PayoutSettingsService,
    // Dispute (chargeback) synchronisation.
    DisputeService,
    // Multi-provider resolver (US→Stripe, IN→Razorpay; lazy construct + register).
    PaymentProviderResolver,
    // India (Razorpay) order/verify flow + durable webhook pipeline.
    RazorpayOrderService,
    OrderAttemptsService,
    OrderAttemptReconciler,
    // Asks the account whether UPI is on, so Checkout only leads with UPI QR when it is.
    RazorpayMethodsService,
    RazorpayWebhookService,
    RazorpayWebhookProcessor,
    // Organizer India (Razorpay Route) payout account onboarding.
    RazorpayConnectService,
    RazorpayLinkedAccountService,
  ],
  exports: [
    PaymentsService,
    // Exported so the booking expiry sweep can ask the provider before releasing stock.
    PendingPaymentRecoveryService,
    LateCaptureService,
    StuckPaymentReconciliationService,
    // The worker's minute sweep settles payments left open when a buyer cancelled mid-checkout.
    CancelledCheckoutResolverService,
    // The active provider (ADR-043 Phase 5) — the compensation void executor injects it.
    PAYMENT_PROVIDER,
    PaymentProviderFactory,
    PaymentProviderRegistry,
    FinanceReconciliationService,
    OrganizerConnectService,
    // Exported so the worker's sweep job can drive processPending().
    StripeWebhookProcessor,
    // Exported so the worker can promote completed-event settlements to ELIGIBLE.
    SettlementService,
    ReversalReconciliationService,
    TransferReconciliationService,
    TransferObservationWorker,
    TransferReaderRegistry,
    // Exported so the worker runs the automatic payout job.
    AutomaticPayoutService,
    RouteTransferService,
    // Exported so the worker runs the earnings sweep and the bank-payout reconciliation.
    PlatformEarningsSweepService,
    ConnectedPayoutsService,
    // Exported so the worker's sweep also drains Razorpay webhooks.
    RazorpayWebhookProcessor,
  ],
})
export class PaymentsModule {}
