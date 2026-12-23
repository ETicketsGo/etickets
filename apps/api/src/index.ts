// Library entry so sibling apps (e.g. the worker) can reuse the module graph
// and domain services without duplicating business logic.
export { AppModule } from './app.module';
export { BookingsService } from './bookings/bookings.service';
export { LocalBookingOrchestrator } from './bookings/orchestration/local-booking-orchestrator.service';
export { EventsService } from './events/events.service';
// The worker sweeps for listings that became unsellable after they were published.
export { EventSellabilitySweepService } from './events/event-sellability-sweep.service';
export { PrismaService } from './prisma/prisma.service';
export { NotificationService } from './notifications/notification.service';
export { NotificationFallbackService } from './notifications/policy/fallback.service';
// The worker applies delivery callbacks that arrived before their message was recorded.
export { ProviderEventReplayService } from './notifications/delivery/webhook/provider-event-replay.service';
export { ShowCancellationFanoutService } from './notifications/producers/show-cancellation-fanout.service';
export { CancellationRefundsService } from './refunds/cancellation-refunds.service';
export { ShowReminderService } from './notifications/producers/show-reminder.service';
export { FeedbackRequestService } from './retention/feedback-request.service';
export { OrganizerSalesSummaryService } from './reports/organizer-sales-summary.service';
export { FollowerAnnouncementService } from './marketing/follower-announcement.service';
export { AuthService } from './auth/auth.service';
export { AuthRecordRetentionService } from './auth/auth-record-retention.service';
export { ReceiptRetentionService } from './notifications/delivery/receipt-retention.service';
export { FinanceReconciliationService } from './payments/finance/finance-reconciliation.service';
export { StripeWebhookProcessor } from './payments/webhooks/stripe/stripe-webhook.processor';
export { RazorpayWebhookProcessor } from './payments/razorpay/razorpay-webhook.processor';
export { LateCaptureService } from './payments/recovery/late-capture.service';
export { ProcessingFeeRecorderService } from './payments/processing-fee/processing-fee-recorder.service';
export { StuckPaymentReconciliationService } from './payments/recovery/stuck-payment-reconciliation.service';
export { CancelledCheckoutResolverService } from './payments/recovery/cancelled-checkout-resolver.service';
export { SettlementService } from './payments/settlement/settlement.service';
export { AutomaticPayoutService } from './payments/settlement/automatic-payout.service';
export { PlatformEarningsSweepService } from './payments/treasury/platform-earnings-sweep.service';
export { ConnectedPayoutsService } from './payments/treasury/connected-payouts.service';
export { ReversalReconciliationService } from './payments/settlement/reversal-reconciliation.service';
export { OrderAttemptReconciler } from './payments/order-attempts/order-attempt-reconciler.service';
export { PayoutRunService } from './payouts/payout-run.service';
// Exposed for the worker's expiry tick — see apps/worker/src/main.ts.
export { SeatOverridesService } from './shows/seat-overrides.service';
export { SyncEventProcessor } from './inventory/sync/sync-event.processor';
export { SyncPollingService } from './inventory/sync/sync-polling.service';
export { OutboxDispatcher } from './common/domain-events/outbox/outbox-dispatcher.service';
export { OutboxRetentionService } from './common/domain-events/outbox/outbox-retention.service';
// The organizer billing clock (trial/period/grace ends, dunning, webhook retries).
export { BillingSweepService } from './billing/billing-sweep.service';
export { BillingPriceReconcileService } from './billing/billing-price-reconcile.service';
// Database backup failure / staleness / recovery emails (the worker's backup-alert-check job).
export { BackupAlertService } from './ops/backup-alert.service';
// Daily check for another environment's keys in this environment's Redis (worker job).
export { RedisNamespaceMonitorService } from './ops/redis-namespace-monitor.service';
// Startup refusal when APP_ENV disagrees with the platform's environment (api + worker).
export {
  assertEnvironmentConsistency,
  environmentConsistency,
} from './common/environment-consistency';
export { CampaignDispatchService, RetryableSendError } from './campaigns/campaign-dispatch.service';
export { campaignSendingConfig } from './campaigns/campaign-sending-config';
export {
  bullConnectionFromUrl,
  bullPrefix,
  cacheKeyPrefix,
  opsKeyPrefix,
  redisEnvRoot,
} from './common/redis-namespace';
export type { BullConnectionOptions } from './common/redis-namespace';
// One Sentry initialisation and scrub for the api and the worker.
export {
  initSentry,
  captureException,
  captureOperationalEvent,
  scrubSensitiveData,
  scrubBreadcrumb,
} from './observability/sentry';
