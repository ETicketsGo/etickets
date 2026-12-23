import 'reflect-metadata';
import { createServer } from 'node:http';
import { NestFactory } from '@nestjs/core';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import {
  AppModule,
  AuthService,
  AuthRecordRetentionService,
  ReceiptRetentionService,
  BillingSweepService,
  BillingPriceReconcileService,
  BackupAlertService,
  RedisNamespaceMonitorService,
  assertEnvironmentConsistency,
  BookingsService,
  LocalBookingOrchestrator,
  EventsService,
  EventSellabilitySweepService,
  FinanceReconciliationService,
  NotificationService,
  NotificationFallbackService,
  ProviderEventReplayService,
  ShowCancellationFanoutService,
  CancellationRefundsService,
  ShowReminderService,
  FeedbackRequestService,
  OrganizerSalesSummaryService,
  FollowerAnnouncementService,
  PrismaService,
  RazorpayWebhookProcessor,
  LateCaptureService,
  ProcessingFeeRecorderService,
  StuckPaymentReconciliationService,
  CancelledCheckoutResolverService,
  SeatOverridesService,
  PayoutRunService,
  SettlementService,
  AutomaticPayoutService,
  PlatformEarningsSweepService,
  ConnectedPayoutsService,
  ReversalReconciliationService,
  OrderAttemptReconciler,
  StripeWebhookProcessor,
  SyncEventProcessor,
  SyncPollingService,
  OutboxDispatcher,
  OutboxRetentionService,
  bullConnectionFromUrl,
  bullPrefix,
  CampaignDispatchService,
  campaignSendingConfig,
  initSentry,
  captureException as captureToSentry,
} from '@eticketsgo/api';
import { metricsAccess } from '@eticketsgo/shared-types';
import { renderWorkerMetrics, sampleQueueMetrics } from './metrics';

/**
 * The Redis this worker drives its queues through, or a refusal to start.
 *
 * `redis://localhost:6379` is the developer default. In a deployed container there is no Redis on
 * localhost, so a worker that lost REDIS_URL used to start, report itself up, and never expire a
 * hold or send a notification. Keyed on APP_ENV rather than NODE_ENV because QA and UAT run with
 * NODE_ENV=production. Mirrors `resolveRedisUrl` in the API's config, which the API's index does
 * not export; the application context below enforces that one as well.
 */
function redisUrlForEnvironment(): string {
  const appEnv = (process.env.APP_ENV ?? '').trim().toUpperCase() || 'LOCAL';
  const url = (process.env.REDIS_URL ?? '').trim();
  if (['LOCAL', 'DEV', 'TEST'].includes(appEnv)) return url || 'redis://localhost:6379';
  if (!url)
    throw new Error(`REDIS_URL is not set, and APP_ENV=${appEnv} has no Redis on localhost.`);
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // Not echoed: the URL carries the Redis password.
    throw new Error(`REDIS_URL is not a valid URL (APP_ENV=${appEnv}).`);
  }
  if (
    ['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(host) ||
    host.endsWith('.localhost') ||
    host.startsWith('127.')
  ) {
    throw new Error(`REDIS_URL points at ${host}, and APP_ENV=${appEnv} has no Redis there.`);
  }
  return url;
}
// PaaS platforms (Railway, Heroku, Render…) inject the port to listen on as PORT and probe the
// health endpoint there. Honour it first so the platform health check reaches us; WORKER_PORT
// stays supported for compose/k8s deployments that pin :4100, and 4100 remains the default.
const RAW_WORKER_PORT = Number(process.env.PORT ?? process.env.WORKER_PORT ?? 4100);
const WORKER_PORT =
  Number.isInteger(RAW_WORKER_PORT) && RAW_WORKER_PORT >= 0 && RAW_WORKER_PORT <= 65535
    ? RAW_WORKER_PORT
    : 4100;
// Guarded like the intervals below: a blank or mistyped value is 0 or NaN, and BullMQ refuses a
// repeat of either, which crash-loops the worker on a configuration typo.
const RAW_EXPIRY_MS = Number(process.env.HOLD_EXPIRY_INTERVAL_MS ?? 60_000);
const EXPIRY_EVERY_MS =
  Number.isFinite(RAW_EXPIRY_MS) && RAW_EXPIRY_MS > 0 ? RAW_EXPIRY_MS : 60_000;
/*
  Every five seconds, not thirty.

  This sweep used to carry only DEFERRED notifications -- reminders queued days ahead -- so a
  thirty-second granularity was irrelevant. It now carries every notification the platform
  sends, because delivery moved off the request path and behind this table, and thirty seconds
  is a long time to wait for the email containing the ticket you just paid for.

  Guard against a non-numeric env value (Number('') === 0, Number('x') === NaN).
*/
const RAW_SWEEP_MS = Number(process.env.NOTIFICATION_SWEEP_INTERVAL_MS ?? 5_000);
const NOTIFICATION_SWEEP_MS =
  Number.isFinite(RAW_SWEEP_MS) && RAW_SWEEP_MS > 0 ? RAW_SWEEP_MS : 5_000;
/*
  A minute, not five seconds. The fallback sweep asks whether enough TIME has passed with
  nothing effective; running it at the dispatch cadence would ask that question hundreds of
  times per answer, and the answer cannot change faster than the wait it is measuring.
*/
const RAW_FALLBACK_MS = Number(process.env.NOTIFICATION_FALLBACK_INTERVAL_MS ?? 60_000);
const FALLBACK_SWEEP_MS =
  Number.isFinite(RAW_FALLBACK_MS) && RAW_FALLBACK_MS > 0 ? RAW_FALLBACK_MS : 60_000;
/*
  A minute for the cancellation guarantee, and five for reminders.

  Neither is a latency-sensitive path: the cancellation fan-out is started immediately by the
  domain-event handler and this sweep is the safety net behind it, and a reminder twenty-four
  hours ahead does not care about five minutes. Running either at the dispatch cadence would
  ask an expensive question hundreds of times per useful answer.
*/
const RAW_CANCELLATION_MS = Number(process.env.NOTIFICATION_FANOUT_INTERVAL_MS ?? 60_000);
const CANCELLATION_SWEEP_MS =
  Number.isFinite(RAW_CANCELLATION_MS) && RAW_CANCELLATION_MS > 0 ? RAW_CANCELLATION_MS : 60_000;
/*
  How often we ask whether anybody owed a refund by a cancelled show still has none.

  Every two minutes, not every minute: this sweep opens REFUND rows, and a question about
  money deserves a slightly calmer cadence than a question about messages. Same guard as
  every other interval here - a blank or mistyped value must not crash-loop the worker.
*/
const RAW_CANCELLATION_REFUND_MS = Number(
  process.env.CANCELLATION_REFUND_SWEEP_INTERVAL_MS ?? 120_000,
);
const CANCELLATION_REFUND_SWEEP_MS =
  Number.isFinite(RAW_CANCELLATION_REFUND_MS) && RAW_CANCELLATION_REFUND_MS > 0
    ? RAW_CANCELLATION_REFUND_MS
    : 120_000;
/*
  Hourly, and deliberately not faster.

  This asks whether a PUBLISHED listing has become unsellable, which changes only when
  somebody edits configuration or a rate order takes effect. Running it every few seconds
  would re-answer a question whose answer moves a handful of times a week, against every
  live event, for nothing. An hour is well inside "before the organizer's day is ruined" and
  well outside "expensive".
*/
const RAW_SELLABILITY_MS = Number(process.env.EVENT_SELLABILITY_INTERVAL_MS ?? 3_600_000);
const SELLABILITY_SWEEP_MS =
  Number.isFinite(RAW_SELLABILITY_MS) && RAW_SELLABILITY_MS > 0 ? RAW_SELLABILITY_MS : 3_600_000;
const RAW_REMINDER_MS = Number(process.env.NOTIFICATION_REMINDER_INTERVAL_MS ?? 300_000);
const REMINDER_SWEEP_MS =
  Number.isFinite(RAW_REMINDER_MS) && RAW_REMINDER_MS > 0 ? RAW_REMINDER_MS : 300_000;
/*
  "How was it?" emails. Fifteen minutes: the send window is hours wide (FEEDBACK_REQUEST_DELAY_HOURS
  to FEEDBACK_REQUEST_MAX_AGE_HOURS after the last show), so nothing is late by a tick, and the
  query only finds people with no request row yet. A no-op unless FEEDBACK_REQUESTS_ENABLED.
*/
const RAW_FEEDBACK_MS = Number(process.env.FEEDBACK_REQUEST_INTERVAL_MS ?? 15 * 60_000);
const FEEDBACK_SWEEP_MS =
  Number.isFinite(RAW_FEEDBACK_MS) && RAW_FEEDBACK_MS > 0 ? RAW_FEEDBACK_MS : 15 * 60_000;
/*
  Organizers' daily sales summary. Every half hour: each organization's morning is its own time
  zone's, so the sweep asks who is past 08:00 locally. Once per person and day is decided in the
  database (notification dedupe key), so the frequency costs nothing. A no-op unless
  ORGANIZER_DAILY_SALES_SUMMARY_ENABLED=true.
*/
const RAW_SALES_SUMMARY_MS = Number(process.env.SALES_SUMMARY_INTERVAL_MS ?? 30 * 60_000);
const SALES_SUMMARY_SWEEP_MS =
  Number.isFinite(RAW_SALES_SUMMARY_MS) && RAW_SALES_SUMMARY_MS > 0
    ? RAW_SALES_SUMMARY_MS
    : 30 * 60_000;
/*
  "Tell your followers" pushes whose send time has come (now, or 09:00 at the venue after quiet
  hours). Every minute; a no-op query unless FOLLOWER_PUSH_ANNOUNCEMENTS_ENABLED=true and an
  organizer confirmed one. It only writes push rows - delivery is the notification sweep's.
*/
const FOLLOWER_PUSH_SWEEP_MS = 60_000;
const RAW_METRICS_MS = Number(process.env.QUEUE_METRICS_INTERVAL_MS ?? 15_000);
const QUEUE_METRICS_MS =
  Number.isFinite(RAW_METRICS_MS) && RAW_METRICS_MS > 0 ? RAW_METRICS_MS : 15_000;
const QUEUE_NAME = 'holds';
/*
  Organizer email campaigns run on a queue of their OWN, never on `holds`.

  `holds` carries ticket emails, hold expiry and payouts. A campaign of ten thousand messages on
  it would queue a customer's ticket behind somebody else's newsletter. The campaign queue has
  its own rate limiter (CAMPAIGN_SEND_RATE_PER_SECOND), its own concurrency and its own retry
  policy; the transactional path is untouched.
*/
const CAMPAIGN_QUEUE_NAME = 'campaigns';
const RAW_CAMPAIGN_TICK_MS = Number(process.env.CAMPAIGN_TICK_INTERVAL_MS ?? 15_000);
const CAMPAIGN_TICK_MS =
  Number.isFinite(RAW_CAMPAIGN_TICK_MS) && RAW_CAMPAIGN_TICK_MS > 0 ? RAW_CAMPAIGN_TICK_MS : 15_000;

/*
  Error tracking - a complete no-op unless SENTRY_DSN is set. ONE initialisation and ONE scrub
  for the api and the worker (apps/api/src/observability/sentry.ts): environment from APP_ENV,
  release from SENTRY_RELEASE / GIT_SHA / RAILWAY_GIT_COMMIT_SHA, SENTRY_TRACES_SAMPLE_RATE, and
  the same redaction of messages, breadcrumbs, extra and contexts. The worker used to carry its
  own copy, which scrubbed less (no bot-check headers, no free text). Events are tagged
  service=worker. API services running inside this process (webhook processors, the outbox,
  ops alerts) report through the same client.
*/
const SENTRY_ENABLED = initSentry({ service: 'worker' });

/** Capture to Sentry when enabled; otherwise a no-op. Never throws. */
function capture(error: unknown, tags?: Record<string, string>): void {
  if (!SENTRY_ENABLED) return;
  captureToSentry(error, tags);
}

/**
 * What was thrown, when it is not an Error.
 *
 * `String(value)` on a plain object is `[object Object]`, which is what the API's exception filter
 * used to log and what cost two separate debugging sessions there. A startup throw is the worst
 * place to repeat it, so the SHAPE is reported even when there is no message to report.
 */
function describeThrownValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? `threw ${value === undefined ? 'undefined' : typeof value}`;
  } catch {
    return `unserialisable ${Object.prototype.toString.call(value)}`;
  }
}

function log(
  level: 'info' | 'warn' | 'error',
  msg: string,
  extra: Record<string, unknown> = {},
): void {
  process.stdout.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, service: 'worker', msg, ...extra })}\n`,
  );
}

async function main(): Promise<void> {
  // Before anything else, so a refusal is logged and captured through main()'s catch below.
  // A worker whose APP_ENV disagrees with the platform would run another environment's
  // scheduled jobs against this environment's database (common/environment-consistency.ts).
  assertEnvironmentConsistency();
  const REDIS_URL = redisUrlForEnvironment();
  /*
    ── WHY NOT `logger: false` ──────────────────────────────────────────────────────
    It was `false`, to keep Nest's per-module chatter out of a log stream that is otherwise one
    JSON object per line. The cost was paid in full on production: the worker refused to boot for
    two days and said only `worker crashed`, because every reason a module has for refusing is
    written through the Nest logger.

    `PaymentConfigService` is the clearest case. It logs one line PER ISSUE -
    `[payments:PRODUCTION] ERROR (razorpay) ...` - and then throws a summary that names none of
    them. With the logger off, an operator gets "Payment configuration is invalid in PRODUCTION"
    and no way at all to learn which part, on a service whose container start/stop is the only
    other thing in the log.

    'error' and 'warn' only: the reasons survive, the startup chatter does not.
  */
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const bookings = app.get(BookingsService);
  const bookingOrchestrator = app.get(LocalBookingOrchestrator);
  const events = app.get(EventsService);
  const prisma = app.get(PrismaService);
  const notifications = app.get(NotificationService);
  const fallbacks = app.get(NotificationFallbackService);
  const callbackReplay = app.get(ProviderEventReplayService);
  /*
    How often verified delivery callbacks that beat their message's provider reference are
    retried. The fast path applies them the moment the reference is written; this is the net
    under it, so a minute is plenty and cheap -- the query only reads rows that are waiting.
  */
  const RAW_REPLAY_MS = Number(process.env.NOTIFICATION_CALLBACK_REPLAY_INTERVAL_MS ?? 60_000);
  const CALLBACK_REPLAY_MS =
    Number.isFinite(RAW_REPLAY_MS) && RAW_REPLAY_MS > 0 ? RAW_REPLAY_MS : 60_000;
  const cancellationFanout = app.get(ShowCancellationFanoutService);
  const cancellationRefunds = app.get(CancellationRefundsService);
  const reminders = app.get(ShowReminderService);
  const feedbackRequests = app.get(FeedbackRequestService);
  const salesSummaries = app.get(OrganizerSalesSummaryService);
  const followerPushes = app.get(FollowerAnnouncementService);
  const sellability = app.get(EventSellabilitySweepService);
  const finance = app.get(FinanceReconciliationService);
  const stuckPayments = app.get(StuckPaymentReconciliationService);
  const cancelledCheckouts = app.get(CancelledCheckoutResolverService);
  const auth = app.get(AuthService);
  const authRecordRetention = app.get(AuthRecordRetentionService);
  const receiptRetention = app.get(ReceiptRetentionService);
  const stripeWebhooks = app.get(StripeWebhookProcessor);
  const razorpayWebhooks = app.get(RazorpayWebhookProcessor);
  const lateCaptures = app.get(LateCaptureService);
  const feeRecorder = app.get(ProcessingFeeRecorderService);
  const settlements = app.get(SettlementService);
  const reversalReconcile = app.get(ReversalReconciliationService);
  const orderAttempts = app.get(OrderAttemptReconciler);
  const payoutRuns = app.get(PayoutRunService);
  const automaticPayouts = app.get(AutomaticPayoutService);
  const earningsSweep = app.get(PlatformEarningsSweepService);
  const connectedPayouts = app.get(ConnectedPayoutsService);
  const billingSweep = app.get(BillingSweepService);
  const billingPriceCheck = app.get(BillingPriceReconcileService);
  const backupAlerts = app.get(BackupAlertService);
  const redisNamespace = app.get(RedisNamespaceMonitorService);
  const seatOverrides = app.get(SeatOverridesService);
  const syncProcessor = app.get(SyncEventProcessor);
  const syncPolling = app.get(SyncPollingService);
  const outboxDispatcher = app.get(OutboxDispatcher);
  const outboxRetention = app.get(OutboxRetentionService);
  const OUTBOX_POLL_MS = Number(process.env.DOMAIN_EVENT_OUTBOX_POLL_INTERVAL_MS ?? 1000);
  const OUTBOX_MAINT_MS = Number(process.env.OUTBOX_MAINTENANCE_INTERVAL_MS ?? 60_000);
  const SYNC_SWEEP_MS = Number(process.env.INVENTORY_SYNC_SWEEP_INTERVAL_MS ?? 30_000);
  const RAW_WEBHOOK_MS = Number(process.env.WEBHOOK_SWEEP_INTERVAL_MS ?? 15_000);
  const WEBHOOK_SWEEP_MS =
    Number.isFinite(RAW_WEBHOOK_MS) && RAW_WEBHOOK_MS > 0 ? RAW_WEBHOOK_MS : 15_000;
  // Same guard as every other interval: a blank or mistyped value must not crash-loop the worker.
  const DAY_MS = 24 * 3600 * 1000;
  const RAW_RECONCILE_MS = Number(process.env.RECONCILE_INTERVAL_MS ?? DAY_MS);
  const RECONCILE_EVERY_MS =
    Number.isFinite(RAW_RECONCILE_MS) && RAW_RECONCILE_MS > 0 ? RAW_RECONCILE_MS : DAY_MS;
  const RAW_TOKEN_PRUNE_MS = Number(process.env.TOKEN_PRUNE_INTERVAL_MS ?? DAY_MS);
  /** How often the settlement run asks whether anybody's payouts are due. */
  const RAW_PAYOUT_RUN_MS = Number(process.env.PAYOUT_RUN_EVERY_MS ?? '');
  const PAYOUT_RUN_EVERY_MS =
    Number.isFinite(RAW_PAYOUT_RUN_MS) && RAW_PAYOUT_RUN_MS > 0 ? RAW_PAYOUT_RUN_MS : 60 * 60_000;

  /** How often the automatic payout job looks for settlements to pay, confirm or recover. */
  const RAW_AUTO_PAYOUT_MS = Number(process.env.AUTOMATIC_PAYOUT_EVERY_MS ?? '');
  const AUTOMATIC_PAYOUT_EVERY_MS =
    Number.isFinite(RAW_AUTO_PAYOUT_MS) && RAW_AUTO_PAYOUT_MS > 0
      ? RAW_AUTO_PAYOUT_MS
      : 15 * 60_000;

  /*
    How often the platform earnings sweep checks. It pays out at most once per currency per UTC day
    (the day's row is unique), so an hourly tick only means the day's payout happens early in the day
    and a run that failed to reach Stripe is looked at again within the hour.
  */
  const RAW_SWEEP_MS = Number(process.env.PLATFORM_EARNINGS_SWEEP_EVERY_MS ?? '');
  const PLATFORM_EARNINGS_SWEEP_EVERY_MS =
    Number.isFinite(RAW_SWEEP_MS) && RAW_SWEEP_MS > 0 ? RAW_SWEEP_MS : 60 * 60_000;

  const TOKEN_PRUNE_EVERY_MS =
    Number.isFinite(RAW_TOKEN_PRUNE_MS) && RAW_TOKEN_PRUNE_MS > 0 ? RAW_TOKEN_PRUNE_MS : DAY_MS;
  /*
    The organizer billing clock: trial, period and grace ends, dunning reminders, and billing
    webhook events left for a retry. Fifteen minutes: every deadline it acts on is measured in
    days, and every step is idempotent (each dunning stage is sent once, by its dedupe key).
  */
  const RAW_BILLING_SWEEP_MS = Number(process.env.BILLING_SWEEP_INTERVAL_MS ?? 15 * 60_000);
  const BILLING_SWEEP_MS =
    Number.isFinite(RAW_BILLING_SWEEP_MS) && RAW_BILLING_SWEEP_MS > 0
      ? RAW_BILLING_SWEEP_MS
      : 15 * 60_000;
  /*
    The plan-price check: each catalogue price against its Stripe price. Read-only on both
    sides - a difference is audited and alerted, never applied (the admin catalogue is
    authoritative). Daily: a price changed on the Stripe side is rare and costs a checkout, not
    money, because activation refuses a payment that does not match the catalogue.
  */
  /*
    The database backup alert check (ops/backup-alert.service.ts): reads the evidence rows the
    nightly db-seed run writes and emails OPS_ALERT_EMAILS on failure, staleness and recovery.
    Read-mostly (it writes one state row only when it sends), never throws, and lives here so
    that exactly one process runs it however many API replicas there are.
  */
  const RAW_BACKUP_ALERT_CHECK_MS = Number(
    process.env.BACKUP_ALERT_CHECK_INTERVAL_MS ?? 15 * 60_000,
  );
  const BACKUP_ALERT_CHECK_MS =
    Number.isFinite(RAW_BACKUP_ALERT_CHECK_MS) && RAW_BACKUP_ALERT_CHECK_MS >= 60_000
      ? RAW_BACKUP_ALERT_CHECK_MS
      : 15 * 60_000;
  /*
    The Redis namespace check (ops/redis-namespace-monitor.service.ts): read-only SCAN for keys
    under another environment's `etg:<env>` root. Daily, plus once a minute after start so a
    deploy reports a problem the same hour. Never deletes.
  */
  const RAW_REDIS_NAMESPACE_CHECK_MS = Number(
    process.env.REDIS_NAMESPACE_CHECK_INTERVAL_MS ?? DAY_MS,
  );
  const REDIS_NAMESPACE_CHECK_MS =
    Number.isFinite(RAW_REDIS_NAMESPACE_CHECK_MS) && RAW_REDIS_NAMESPACE_CHECK_MS >= 60_000
      ? RAW_REDIS_NAMESPACE_CHECK_MS
      : DAY_MS;
  const RAW_BILLING_PRICE_CHECK_MS = Number(process.env.BILLING_PRICE_CHECK_INTERVAL_MS ?? DAY_MS);
  const BILLING_PRICE_CHECK_MS =
    Number.isFinite(RAW_BILLING_PRICE_CHECK_MS) && RAW_BILLING_PRICE_CHECK_MS > 0
      ? RAW_BILLING_PRICE_CHECK_MS
      : DAY_MS;
  /*
    How often the read-only reversal sweep asks whether any ambiguous reversal is worth a
    provider query. Fifteen minutes, because the shortest candidate maturity window is five
    minutes and the shortest backoff rung is fifteen - a faster tick would just find nothing due.

    Same guard as every other interval: a blank or mistyped value must not crash-loop the worker.
    Note this is the TICK, not the enablement - with the flag off the tick does nothing at all.
  */
  const RAW_REVERSAL_RECONCILE_MS = Number(
    process.env.SETTLEMENT_REVERSAL_RECONCILE_INTERVAL_MS ?? '',
  );
  const REVERSAL_RECONCILE_EVERY_MS =
    Number.isFinite(RAW_REVERSAL_RECONCILE_MS) && RAW_REVERSAL_RECONCILE_MS > 0
      ? RAW_REVERSAL_RECONCILE_MS
      : 15 * 60_000;
  // Same guard as every other interval: a blank or mistyped value must not crash-loop the worker.
  const RAW_ORDER_ATTEMPT_MS = Number(process.env.ORDER_ATTEMPT_RECONCILE_INTERVAL_MS ?? '');
  const ORDER_ATTEMPT_RECONCILE_EVERY_MS =
    Number.isFinite(RAW_ORDER_ATTEMPT_MS) && RAW_ORDER_ATTEMPT_MS > 0
      ? RAW_ORDER_ATTEMPT_MS
      : 60_000;

  // A plain options object avoids a type clash between our ioredis and the one
  // bundled inside bullmq. Parsed from the full REDIS_URL (credentials, db index and TLS
  // included) via the same helper the API's queue producers use, so both sides address the
  // identical managed Redis. The IORedis instance below is used only for health pings.
  const redisConnection = bullConnectionFromUrl(REDIS_URL);
  const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
  // Env-scoped BullMQ prefix (P6.2): MUST match the API producers' prefix so staging/production
  // never share a queue keyspace on a shared Redis. Both derive it from APP_ENV.
  const BULL_PREFIX = bullPrefix(process.env.APP_ENV);
  const queue = new Queue(QUEUE_NAME, { connection: redisConnection, prefix: BULL_PREFIX });

  // Idempotent, retryable repeatable job — releasing an already-released hold is a no-op.
  await queue.add(
    'expire-holds',
    {},
    {
      repeat: { every: EXPIRY_EVERY_MS },
      jobId: 'expire-holds',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Repeatable sweep that delivers due notifications. Idempotent: dispatchDue only acts on
  // rows still PENDING/SCHEDULED and past their scheduledFor.
  await queue.add(
    'dispatch-notifications',
    {},
    {
      repeat: { every: NOTIFICATION_SWEEP_MS },
      jobId: 'dispatch-notifications',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Cross-channel fallback: a cancelled show whose preferred channels produced nothing gets
  // an SMS, once, after the wait its policy declares. Idempotent -- the fallback is created
  // through the ordinary send path and its intent key makes a second sweep a no-op.
  await queue.add(
    'notification-fallbacks',
    {},
    {
      repeat: { every: FALLBACK_SWEEP_MS },
      jobId: 'notification-fallbacks',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Delivery callbacks that arrived before their message was recorded: applied, or
  // dead-lettered once the correlation window has passed. Idempotent -- each row is claimed
  // with a conditional update and delivery state only ever moves forward.
  await queue.add(
    'notification-callback-replay',
    {},
    {
      repeat: { every: CALLBACK_REPLAY_MS },
      jobId: 'notification-callback-replay',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  /*
    Tells the remaining ticket holders about a cancelled show.

    The domain-event handler starts the fan-out the moment a show is cancelled, so this is
    not the fast path -- it is the GUARANTEE. It asks the data who still has no cancellation
    notice, which means it recovers on its own from a failed handler, a disabled outbox or a
    process that died mid-batch, and it needs no cursor to do it.
  */
  /*
    The same cancellation owes people money, and that obligation needs its own guarantee.

    `cancelShow` used to hand back a `bookingsRequiringRefund` list and do nothing with it, so
    whether a paying customer was refunded depended on a human reading an API response. The
    domain-event handler now opens the first batch within seconds; THIS is what makes the
    promise true when the handler threw, the outbox was off, or the process died mid-batch.

    It asks the data - paid bookings on a cancelled show with no refund row - so it needs no
    cursor and cannot drift out of step with reality.
  */
  await queue.add(
    'cancellation-refunds',
    {},
    {
      repeat: { every: CANCELLATION_REFUND_SWEEP_MS },
      jobId: 'cancellation-refunds',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  await queue.add(
    'notification-cancellation-fanout',
    {},
    {
      repeat: { every: CANCELLATION_SWEEP_MS },
      jobId: 'notification-cancellation-fanout',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  /*
    Published events that nobody can buy from.

    The publish gate refuses an unsellable event, so anything this finds became unsellable
    AFTERWARDS -- a price edited above a ceiling, a room reassigned, a rate order taking
    effect. The listing stays up and the checkout refuses, and nothing about that situation
    produces a signal on its own: the first person to notice is a customer.
  */
  await queue.add(
    'event-sellability-sweep',
    {},
    {
      repeat: { every: SELLABILITY_SWEEP_MS },
      jobId: 'event-sellability-sweep',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // "How was it?" emails. Registered always, a no-op unless FEEDBACK_REQUESTS_ENABLED=true.
  await queue.add(
    'feedback-requests',
    {},
    {
      repeat: { every: FEEDBACK_SWEEP_MS },
      jobId: 'feedback-requests',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Organizer daily sales summary. Registered always, a no-op unless the flag is "true".
  await queue.add(
    'organizer-sales-summary',
    {},
    {
      repeat: { every: SALES_SUMMARY_SWEEP_MS },
      jobId: 'organizer-sales-summary',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Follower push announcements. Registered always; nothing is due unless one was confirmed.
  await queue.add(
    'follower-push-announcements',
    {},
    {
      repeat: { every: FOLLOWER_PUSH_SWEEP_MS },
      jobId: 'follower-push-announcements',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Show reminders. OFF unless NOTIFICATION_REMINDERS_ENABLED -- turning it on starts
  // messaging every ticket holder about every future show, which is a product launch.
  await queue.add(
    'notification-reminders',
    {},
    {
      repeat: { every: REMINDER_SWEEP_MS },
      jobId: 'notification-reminders',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  /*
    Read-only reversal reconciliation. REGISTERED UNCONDITIONALLY and gated inside the service:
    deploying this starts no provider polling, because with
    SETTLEMENT_REVERSAL_RECONCILE_ENABLED off the sweep returns an empty report without reading
    the table. Registration is infrastructure; enablement is a decision.

    Deliberately NOT coupled to Route/Connect enablement. Reading what a provider did and being
    allowed to move money are different permissions, and coupling them would mean we could only
    observe money once we were already moving it.
  */
  await queue.add(
    'reversal-reconcile',
    {},
    {
      repeat: { every: REVERSAL_RECONCILE_EVERY_MS },
      jobId: 'reversal-reconcile',
      removeOnComplete: 50,
      removeOnFail: 50,
      /*
        One attempt. A failed sweep is not worth retrying - the next tick is fifteen minutes away
        and re-asking a provider sooner is the opposite of what the backoff ladder is for.
      */
      attempts: 1,
    },
  );

  /*
    Payment orders whose creation answer was lost. Read-only towards the provider: it lists
    orders, never creates one, and never writes a payment - see OrderAttemptReconciler. Also
    turns a request that died mid-call (an API restart) into an UNCERTAIN attempt.
  */
  await queue.add(
    'order-attempt-reconcile',
    {},
    {
      repeat: { every: ORDER_ATTEMPT_RECONCILE_EVERY_MS },
      jobId: 'order-attempt-reconcile',
      removeOnComplete: 50,
      removeOnFail: 50,
      // The next tick is a minute away; a retry sooner would only re-ask the provider early.
      attempts: 1,
    },
  );

  // Frequent sweep that processes durably-accepted Stripe webhook events (retry +
  // dead-letter). Idempotent: only RECEIVED/FAILED (past backoff) events are claimed.
  await queue.add(
    'process-webhooks',
    {},
    {
      repeat: { every: WEBHOOK_SWEEP_MS },
      jobId: 'process-webhooks',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 2,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Frequent sweep for external inventory sync (retry/dead-letter safety net + polling).
  // No-ops unless INVENTORY_SYNC_* flags are enabled.
  await queue.add(
    'inventory-sync-sweep',
    {},
    {
      repeat: {
        every: Number.isFinite(SYNC_SWEEP_MS) && SYNC_SWEEP_MS > 0 ? SYNC_SWEEP_MS : 30_000,
      },
      jobId: 'inventory-sync-sweep',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 2,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );

  // Transactional-outbox dispatch (ADR-041). Claims + delivers durable domain events.
  // No-op unless DOMAIN_EVENT_OUTBOX_DISPATCH_ENABLED. Also periodically recovers stale
  // leases + runs (disabled-by-default) retention.
  await queue.add(
    'outbox-dispatch',
    {},
    {
      repeat: {
        every: Number.isFinite(OUTBOX_POLL_MS) && OUTBOX_POLL_MS > 0 ? OUTBOX_POLL_MS : 1000,
      },
      jobId: 'outbox-dispatch',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 1,
    },
  );
  await queue.add(
    'outbox-maintenance',
    {},
    {
      repeat: {
        every: Number.isFinite(OUTBOX_MAINT_MS) && OUTBOX_MAINT_MS > 0 ? OUTBOX_MAINT_MS : 60_000,
      },
      jobId: 'outbox-maintenance',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 1,
    },
  );

  // Daily finance reconciliation — detects discrepancies into the triage queue.
  // Idempotent: detection dedupes open discrepancies for the same (env,type,ref).
  await queue.add(
    'reconcile-finance',
    {},
    {
      repeat: { every: RECONCILE_EVERY_MS },
      jobId: 'reconcile-finance',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 2,
      backoff: { type: 'exponential', delay: 30_000 },
    },
  );

  /*
    ── THE SETTLEMENT RUN ─────────────────────────────────────────────────────────────
    Hourly, because "is this organizer's run due" is a question per organization - every one
    settles on its own terms - and an hourly tick answers it without a scheduler entry per
    organizer. The run itself does almost nothing unless somebody has turned automatic
    settlements on, which is nowhere by default.

    Hourly rather than daily so that a monthly run anchored to the 1st happens early on the
    1st rather than whenever the daily tick last landed.
  */
  await queue.add(
    'payout-runs',
    {},
    {
      repeat: { every: PAYOUT_RUN_EVERY_MS },
      jobId: 'payout-runs',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 2,
      backoff: { type: 'exponential', delay: 60_000 },
    },
  );

  /*
    ── AUTOMATIC ORGANIZER PAYOUTS ────────────────────────────────────────────────────
    Every 15 minutes: pay AUTOMATIC settlements whose event finished and whose holding period
    passed, confirm transfers the provider has not confirmed, and recover ones whose answer was
    lost. Does nothing unless PAYOUT_EXECUTION_ENABLED and AUTOMATIC_PAYOUTS_ENABLED are on.
    attempts: 1 - the job's own retries are per settlement, with backoff, inside the service.
  */
  await queue.add(
    'automatic-payouts',
    {},
    {
      repeat: { every: AUTOMATIC_PAYOUT_EVERY_MS },
      jobId: 'automatic-payouts',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 1,
    },
  );

  /*
    ── PLATFORM EARNINGS SWEEP + ORGANIZER BANK PAYOUTS (Stripe) ───────────────────────
    Hourly. The sweep pays ETicketsGo's OWN Stripe funds to the company bank, at most once per
    currency per UTC day, never organizer money; it does nothing unless
    PLATFORM_EARNINGS_SWEEP_ENABLED is true and refuses unless the Stripe platform payout schedule
    is manual. The same tick reads organizer bank payouts a missed Connect webhook did not report.
  */
  await queue.add(
    'platform-earnings-sweep',
    {},
    {
      repeat: { every: PLATFORM_EARNINGS_SWEEP_EVERY_MS },
      jobId: 'platform-earnings-sweep',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 1,
    },
  );

  // Daily retention sweep — prune dead (expired/old-revoked) refresh tokens so the
  // PII-bearing table stays bounded. Idempotent: deleting already-gone rows is a no-op.
  await queue.add(
    'prune-tokens',
    {},
    {
      repeat: { every: TOKEN_PRUNE_EVERY_MS },
      jobId: 'prune-tokens',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 2,
      backoff: { type: 'exponential', delay: 30_000 },
    },
  );

  await queue.add(
    'billing-sweep',
    {},
    {
      repeat: { every: BILLING_SWEEP_MS },
      jobId: 'billing-sweep',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 2,
      backoff: { type: 'exponential', delay: 30_000 },
    },
  );

  await queue.add(
    'billing-price-check',
    {},
    {
      repeat: { every: BILLING_PRICE_CHECK_MS },
      jobId: 'billing-price-check',
      removeOnComplete: 20,
      removeOnFail: 20,
      attempts: 2,
      backoff: { type: 'exponential', delay: 30_000 },
    },
  );

  await queue.add(
    'backup-alert-check',
    {},
    {
      repeat: { every: BACKUP_ALERT_CHECK_MS },
      jobId: 'backup-alert-check',
      removeOnComplete: 20,
      removeOnFail: 20,
    },
  );

  await queue.add(
    'redis-namespace-check',
    {},
    {
      repeat: { every: REDIS_NAMESPACE_CHECK_MS },
      jobId: 'redis-namespace-check',
      removeOnComplete: 20,
      removeOnFail: 20,
    },
  );
  // Once shortly after start as well; a plain delayed job, removed when done.
  await queue.add(
    'redis-namespace-check',
    {},
    { delay: 60_000, removeOnComplete: true, removeOnFail: 20 },
  );

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      if (job.name === 'redis-namespace-check') {
        const report = await redisNamespace.check();
        if (report.action !== 'clean' && report.action !== 'disabled') {
          log('warn', 'redis namespace check', {
            action: report.action,
            foreign: Object.entries(report.foreign)
              .map(([root, n]) => `${root}=${n}`)
              .join(','),
            scanned: report.scanned,
          });
        }
        return report;
      }
      if (job.name === 'backup-alert-check') {
        const report = await backupAlerts.check();
        // Quiet when healthy; one line whenever it mailed, held back, or could not read.
        if (report.action !== 'healthy' && report.action !== 'disabled') {
          log('info', 'backup alert check', {
            action: report.action,
            problems: report.problems.join(','),
          });
        }
        return report;
      }
      if (job.name === 'billing-sweep') {
        const report = await billingSweep.run();
        if (Object.values(report).some((n) => n > 0)) log('info', 'billing sweep', { ...report });
        return report;
      }
      if (job.name === 'billing-price-check') {
        const report = await billingPriceCheck.run({ record: true });
        if (report.checked > 0 || report.unreachable.length > 0) {
          log('info', 'billing price check', {
            mode: report.mode,
            checked: report.checked,
            mismatches: report.mismatches.length,
            unreachable: report.unreachable.length,
          });
        }
        return { checked: report.checked, mismatches: report.mismatches.length };
      }
      if (job.name === 'automatic-payouts') {
        const run = await automaticPayouts.run();
        if (run.enabled && (run.considered > 0 || run.confirmed > 0 || run.recovered > 0)) {
          log('info', 'automatic payouts', { ...run });
        }
        return run;
      }
      if (job.name === 'platform-earnings-sweep') {
        const sweep = await earningsSweep.run();
        if (sweep.enabled) log('info', 'platform earnings sweep', { ...sweep });
        // Bank step of organizer transfers: only where automatic payouts run.
        const bank = settlements.automaticPayoutsEnabled
          ? await connectedPayouts.reconcile()
          : { accounts: 0, payouts: 0 };
        if (bank.payouts > 0) log('info', 'organizer bank payouts read', bank);
        return { sweep, bank };
      }
      if (job.name === 'payout-runs') {
        const run = await payoutRuns.runDue();
        if (run.raised > 0 || run.considered > 0) {
          log('info', 'settlement run', run);
        }
        return run;
      }
      if (job.name === 'prune-tokens') {
        const pruned = await auth.pruneExpiredRefreshTokens();
        if (pruned > 0) log('info', 'pruned expired refresh tokens', { pruned });
        /*
          Same daily tick: one-time auth records (OTPs, verification codes, reset tokens,
          handoff codes, guest-booking links) expired beyond AUTH_RECORD_RETENTION_DAYS.
          DRY RUN unless RETENTION_PURGE_ENABLED=true - it then only counts. Counts per model
          only in the log line; never a phone, email, IP or token.
        */
        const retention = await authRecordRetention.run();
        log('info', 'auth record retention', { ...retention });
        /*
          Email/SMS delivery receipts: recipient fingerprints removed from settled receipts
          past their period, whole rows past the delete period. DRY RUN unless
          NOTIFICATION_RECEIPT_REDACTION_ENABLED / NOTIFICATION_RECEIPT_DELETE_ENABLED are
          "true" (separate from RETENTION_PURGE_ENABLED). Opt-out keywords and suppression
          evidence are never touched. Counts per provider only.
        */
        const receipts = await receiptRetention.run().catch((e: unknown) => {
          log('warn', 'notification receipt retention failed', {
            error: e instanceof Error ? e.name : 'error',
          });
          return null;
        });
        if (receipts) log('info', 'notification receipt retention', { ...receipts });
        return { pruned, authRecords: retention, receipts };
      }
      if (job.name === 'order-attempt-reconcile') {
        const report = await orderAttempts.sweep();
        // Quiet when there is nothing unknown; one line whenever an outcome is still open.
        if (report.leasesExpired + report.checked + report.stripeWaiting > 0) {
          log('info', 'order attempt reconciliation', { ...report });
        }
        return report;
      }
      if (job.name === 'reversal-reconcile') {
        /*
          Read-only: observes what a provider did about a reversal and records that we looked.
          It applies no financial outcome and cannot move money - see
          ReconciliationReaderRegistry. Returns an all-zero report when
          SETTLEMENT_REVERSAL_RECONCILE_ENABLED is off, without touching the database.
        */
        const report = await reversalReconcile.sweep();
        if (report.observed > 0 || report.needsOperatorAttention.length > 0) {
          log('info', 'reversal reconciliation sweep', {
            scanned: report.scanned,
            observed: report.observed,
            reconciled: report.reconciled,
            providerUnreachable: report.providerUnreachable,
            // Operational, never a financial state: these are still UNKNOWN money facts.
            needsOperatorAttention: report.needsOperatorAttention.length,
          });
        }
        return report;
      }
      if (job.name === 'reconcile-finance') {
        const summary = await finance.runDailyDetection();
        if (summary.created > 0) log('info', 'filed reconciliation discrepancies', { ...summary });
        /*
          Payments still open past their hold, checked against the provider. Report only: it
          changes no row and raises one alert a day when something disagrees.
        */
        const stuck = await stuckPayments.run();
        if (stuck.examined > 0) {
          log(stuck.actionable > 0 ? 'warn' : 'info', 'payment reconciliation', {
            examined: stuck.examined,
            actionable: stuck.actionable,
            ...stuck.counts,
          });
        }
        return { ...summary, stuckPayments: { examined: stuck.examined, ...stuck.counts } };
      }
      if (job.name === 'dispatch-notifications') {
        const summary = await notifications.dispatchDue();
        if (summary.sent + summary.failed + summary.retried > 0) {
          log('info', 'dispatched scheduled notifications', { ...summary });
        }
        return summary;
      }
      if (job.name === 'event-sellability-sweep') {
        const summary = await sellability.sweep();
        // Logged only when something is actually wrong. An hourly "0 unsellable" line is
        // noise that makes the hour something IS wrong harder to spot.
        if (summary.unsellable > 0) {
          log('warn', 'published events that cannot be sold', { ...summary });
        }
        return summary;
      }
      if (job.name === 'cancellation-refunds') {
        const summary = await cancellationRefunds.sweep();
        /*
          Logged when it did something or when something went wrong. A two-minute "0 opened"
          line is noise that makes the run that mattered harder to find.
        */
        if (summary.opened > 0 || summary.failed > 0) {
          log(summary.failed > 0 ? 'warn' : 'info', 'cancellation refunds', { ...summary });
        }
        return summary;
      }
      if (job.name === 'notification-cancellation-fanout') {
        const summary = await cancellationFanout.sweep();
        if (summary.notified > 0) log('info', 'show cancellation fanout', { ...summary });
        return summary;
      }
      if (job.name === 'feedback-requests') {
        // Once per person and event, decided in the database (see FeedbackRequestService).
        const summary = await feedbackRequests.runDue(new Date());
        if (summary.sent > 0 || summary.failed > 0) {
          log('info', 'feedback requests', { ...summary });
        }
        return summary;
      }
      if (job.name === 'organizer-sales-summary') {
        const summary = await salesSummaries.runDue(new Date());
        if (summary.sent > 0 || summary.failed > 0) {
          log('info', 'organizer sales summaries', { ...summary });
        }
        return summary;
      }
      if (job.name === 'follower-push-announcements') {
        const summary = await followerPushes.dispatchDue(new Date());
        if (summary.queued > 0 || summary.skipped > 0) {
          log('info', 'follower push announcements', { ...summary });
        }
        return summary;
      }
      if (job.name === 'notification-reminders') {
        /*
          The tolerance must be at least as wide as the interval between ticks, or a show
          whose exact reminder moment fell between two runs is never reminded about at all.
          Generous is safe: a show caught twice still produces one message, because the
          dedupe key decides that in the database.
        */
        const summary = await reminders.runDue(new Date(), {
          toleranceMinutes: Math.max(30, Math.ceil(REMINDER_SWEEP_MS / 60_000) * 2),
        });
        if (summary.reminded > 0) log('info', 'sent show reminders', { ...summary });
        return summary;
      }
      if (job.name === 'notification-fallbacks') {
        /*
          Opens a paid channel only where the free ones produced nothing after the wait the
          event declares. It runs on its own, slower schedule because it is asking a question
          about time having passed -- checking every five seconds would answer "no" several
          hundred times for every time it answers "yes".
        */
        const summary = await fallbacks.runDue();
        if (summary.opened > 0) log('info', 'opened notification fallbacks', { ...summary });
        // A fallback that was due and NOT sent is recorded as a SKIPPED row; say so in the log too.
        if (summary.unavailable + summary.expired > 0)
          log('warn', 'notification fallbacks not sent (recorded as SKIPPED)', { ...summary });
        return summary;
      }
      if (job.name === 'notification-callback-replay') {
        const summary = await callbackReplay.sweep();
        if (summary.applied + summary.deadLettered > 0) {
          log('info', 'replayed delivery callbacks', { ...summary });
        }
        return summary;
      }
      if (job.name === 'outbox-dispatch') {
        const r = await outboxDispatcher.dispatchBatch();
        if (r.claimed > 0) log('info', 'outbox dispatch', { ...r });
        return r;
      }
      if (job.name === 'outbox-maintenance') {
        const recovered = await outboxDispatcher.recoverStaleLeases();
        const purged = await outboxRetention.purge();
        if (recovered > 0 || purged.deliveredPurged + purged.deadLetterPurged > 0) {
          log('info', 'outbox maintenance', { recovered, ...purged });
        }
        return { recovered, ...purged };
      }
      if (job.name === 'inventory-sync-sweep') {
        // Safety-net sweep for durably-accepted sync events (retry/dead-letter) +
        // pull-based polling. No-ops unless the INVENTORY_SYNC_* flags are enabled.
        const swept = await syncProcessor.sweep();
        const polled = await syncPolling.pollAll();
        if (swept + polled > 0) log('info', 'inventory sync sweep', { swept, polled });
        return { swept, polled };
      }
      if (job.name === 'process-webhooks') {
        const stripe = await stripeWebhooks.processPending();
        const razorpay = await razorpayWebhooks.processPending();
        const processed = stripe.processed + razorpay.processed;
        if (processed > 0)
          log('info', 'processed provider webhooks', {
            stripe: stripe.processed,
            razorpay: razorpay.processed,
          });
        /*
          Captured payments no booking applied (2026-11-25): verify, restore or refund, and follow
          the refund to completion. Same tick as the webhooks that create them, so a late capture
          is acted on within one sweep. The rows are the durable task list, so a restart loses
          nothing. Isolated: a failure here can never undo webhook processing above.
        */
        let lateCaptured = 0;
        try {
          lateCaptured = (await lateCaptures.processDue()).processed;
          if (lateCaptured > 0) log('info', 'advanced late captures', { lateCaptured });
        } catch (err) {
          log('warn', 'late capture sweep failed (retried next tick)', {
            error: (err as Error).message,
          });
        }
        /*
          The provider's actual processing fee on payments that succeeded, read after the
          confirming transaction committed (never part of it). Bounded per tick, spaced retries,
          never throws; isolated anyway so it can never undo the work above.
        */
        let feesRecorded = 0;
        try {
          const fees = await feeRecorder.recordDue();
          feesRecorded = fees.recorded;
          if (fees.asked > 0) log('info', 'processing fee sweep', { ...fees });
        } catch (err) {
          log('warn', 'processing fee sweep failed (retried next tick)', {
            error: (err as Error).message,
          });
        }
        return { processed, lateCaptured, feesRecorded };
      }
      if (job.name !== 'expire-holds') return;
      /*
        `consultProvider` is what makes the expiry guard real (2026-10-06 incident): before
        any stock goes back, a booking whose buyer opened the payment gateway is checked
        against the provider, so a captured payment we were never told about is recovered
        instead of being discarded as an abandoned cart. The worker is the right place for
        it - it tolerates a network call per lapsed gateway booking, and it is the only
        caller that runs on a timer, which is also what makes this the recovery sweeper.
      */
      const released = await bookings.releaseExpiredHolds(undefined, { consultProvider: true });
      if (released > 0) log('info', 'released expired holds', { released });
      /*
        Payments left open when a buyer cancelled during checkout: asked about again with
        growing delays (1, 2, 4 ... minutes, at most 12 times, within 7 days), then closed,
        handed to the late-capture workflow, or left for the daily report. Bounded per tick
        and never throws; isolated anyway so it can never undo the release above.
      */
      try {
        const settled = await cancelledCheckouts.run();
        if (settled.asked > 0) log('info', 'cancelled checkout reconciliation', { ...settled });
      } catch (err) {
        log('warn', 'cancelled checkout reconciliation failed (retried next tick)', {
          error: (err as Error).message,
        });
      }
      // ADR-042 §4/§19 (P5.2B): AFTER the authoritative PostgreSQL release, reconcile any
      // booking workflows to EXPIRED (active mode only; idempotent; never re-releases
      // inventory, never expires a confirmed booking). Isolated so a workflow lag never
      // undoes the release.
      try {
        const swept = await bookingOrchestrator.sweepExpiredWorkflows();
        if (swept.expired > 0) log('info', 'expired booking workflows', swept);
      } catch (err) {
        log('warn', 'workflow expiry sweep failed (reconcilable)', {
          error: (err as Error).message,
        });
      }
      /*
        Lapsed seat overrides ride the SAME tick as hold expiry, deliberately.

        It is the identical operational question — "what deadline has passed" — at the
        identical cadence, and a second repeatable job would mean another queue key, another
        retry policy and another thing to notice is broken. Isolated in its own try/catch so
        a sweep failure can never undo the hold release above, exactly like the workflow
        sweep. Bounded per tick; a large backlog drains over successive ticks rather than
        stalling bookings behind one long UPDATE.
      */
      let overridesReleased = 0;
      try {
        const swept = await seatOverrides.expireLapsedOverrides();
        overridesReleased = swept.released;
        if (swept.released > 0) {
          log('info', 'released expired seat overrides', {
            released: swept.released,
            backlogRemaining: swept.more,
          });
        }
      } catch (err) {
        log('warn', 'seat override expiry sweep failed (retried next tick)', {
          error: (err as Error).message,
        });
      }

      const completed = await events.completePastEvents();
      if (completed > 0) log('info', 'completed past events', { completed });
      // Promote settlements whose event has just completed to ELIGIBLE (awaiting approval).
      const { promoted } = await settlements.promoteCompletedEvents();
      if (promoted > 0) log('info', 'promoted settlements to eligible', { promoted });
      return { released, overridesReleased, completed, promoted };
    },
    { connection: redisConnection, prefix: BULL_PREFIX },
  );

  // Dedicated Worker for the durable inventory-sync queue. Jobs carry only a
  // rawEventId; the processor reloads the event from PostgreSQL and claims it
  // atomically. Idempotent + no-op when processing is disabled.
  /*
    ── CAMPAIGNS ──────────────────────────────────────────────────────────────────────
    Three jobs, all safe to run twice:
      campaign-tick    every CAMPAIGN_TICK_MS: promote due schedules, ask for expansions, and
                       put about a minute of recipients on the queue per sending campaign;
      campaign-expand  materialise one campaign's recipients, then start it;
      campaign-send    one recipient. The job id IS the recipient id, so a recipient is never
                       on the queue twice, and the handler re-checks consent before sending.
    Send jobs carry a lower priority than tick and expand, so a backlog of sends never delays
    the tick that would notice a pause.
  */
  const campaignDispatch = app.get(CampaignDispatchService);
  // The same parser the API uses, reading the same variables, so the two cannot disagree.
  const campaignRate = campaignSendingConfig({
    get: <T>(key: string) => process.env[key] as T | undefined,
  } as never).ratePerSecond;
  const campaignQueue = new Queue(CAMPAIGN_QUEUE_NAME, {
    connection: redisConnection,
    prefix: BULL_PREFIX,
  });
  await campaignQueue.add(
    'campaign-tick',
    {},
    {
      repeat: { every: CAMPAIGN_TICK_MS },
      jobId: 'campaign-tick',
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 1,
    },
  );
  const CAMPAIGN_SEND_ATTEMPTS = 4;
  const campaignWorker = new Worker(
    CAMPAIGN_QUEUE_NAME,
    async (job) => {
      if (job.name === 'campaign-tick') {
        const tick = await campaignDispatch.tick();
        for (const campaignId of tick.expand) {
          await campaignQueue.add(
            'campaign-expand',
            { campaignId },
            {
              jobId: `expand-${campaignId}`,
              removeOnComplete: true,
              removeOnFail: 100,
              attempts: 3,
              backoff: { type: 'exponential', delay: 10_000 },
            },
          );
        }
        if (tick.send.length > 0) {
          await campaignQueue.addBulk(
            tick.send.map((recipientId) => ({
              name: 'campaign-send',
              data: { recipientId },
              opts: {
                jobId: `cr-${recipientId}`,
                priority: 10,
                removeOnComplete: true,
                removeOnFail: true,
                attempts: CAMPAIGN_SEND_ATTEMPTS,
                backoff: { type: 'exponential', delay: 30_000 },
              },
            })),
          );
        }
        if (tick.promoted + tick.finished + tick.send.length > 0) {
          log('info', 'campaign tick', {
            promoted: tick.promoted,
            expand: tick.expand.length,
            enqueued: tick.send.length,
            finished: tick.finished,
          });
        }
        return { ...tick, send: tick.send.length };
      }
      if (job.name === 'campaign-expand') {
        const campaignId = (job.data as { campaignId?: string })?.campaignId;
        if (!campaignId) return;
        const r = await campaignDispatch.expand(campaignId);
        if (r.started) log('info', 'campaign started', { campaignId, materialised: r.inserted });
        return r;
      }
      if (job.name === 'campaign-send') {
        const recipientId = (job.data as { recipientId?: string })?.recipientId;
        if (!recipientId) return;
        const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        // A RetryableSendError is thrown on a transient failure, and BullMQ retries with backoff.
        return campaignDispatch.sendOne(recipientId, { finalAttempt });
      }
    },
    {
      connection: redisConnection,
      prefix: BULL_PREFIX,
      concurrency: 2,
      limiter: { max: campaignRate, duration: 1000 },
    },
  );
  campaignWorker.on('failed', (job, err) => {
    // Never the recipient or the address: the job id is an opaque recipient id.
    log(job?.name === 'campaign-send' ? 'warn' : 'error', 'campaign job failed', {
      jobId: job?.id,
      jobName: job?.name,
      error: err.name,
    });
    // A single send is retried, so report it only once its retries are spent: then a person did
    // not get a message they were promised. Everything else is reported on every failure.
    const spent = (job?.attemptsMade ?? 0) >= (job?.opts?.attempts ?? 1);
    if (job?.name !== 'campaign-send' || spent)
      capture(err, { jobId: job?.id ?? '-', jobName: job?.name ?? '-' });
  });

  const syncWorker = new Worker(
    'inventory-sync-events',
    async (job) => {
      const rawEventId = (job.data as { rawEventId?: string })?.rawEventId;
      if (rawEventId) await syncProcessor.process(rawEventId);
    },
    { connection: redisConnection, prefix: BULL_PREFIX, concurrency: 8 },
  );
  syncWorker.on('failed', (job, err) => {
    log('error', 'inventory-sync job failed', { jobId: job?.id, error: err.message });
    capture(err, { jobId: job?.id ?? '-', jobName: 'inventory-sync' });
  });

  worker.on('failed', (job, err) => {
    log('error', 'job failed', { jobId: job?.id, error: err.message });
    capture(err, { jobId: job?.id ?? '-', jobName: job?.name ?? '-' });
  });
  worker.on('error', (err) => {
    log('error', 'worker error', { error: err.message });
    capture(err);
  });

  // Run once immediately on boot so restarts pick up any backlog promptly.
  await bookings
    .releaseExpiredHolds()
    .then((n) => n > 0 && log('info', 'startup sweep released holds', { released: n }));
  await events
    .completePastEvents()
    .then((n) => n > 0 && log('info', 'startup sweep completed past events', { completed: n }));

  // Sample queue depth into gauges on an interval (best-effort, never throws).
  await sampleQueueMetrics(queue);
  const metricsTimer = setInterval(() => void sampleQueueMetrics(queue), QUEUE_METRICS_MS);
  metricsTimer.unref?.();

  // Minimal health/readiness + Prometheus metrics endpoint.
  const health = createServer(async (req, res) => {
    if (req.url === '/metrics') {
      /*
        The worker owns the queue, so it exposes queue metrics itself; Prometheus scrapes
        both API (:4000/api/metrics) and worker (:4100/metrics).

        Same scrape token as the API, decided by the same function, because two
        implementations of one access rule drift and the half that drifts is the half
        nobody is looking at. The worker has no public Railway domain today — this is here
        so that giving it one later is not silently the moment queue metrics go public.
      */
      const decision = metricsAccess({
        token: process.env.METRICS_TOKEN,
        authorization: req.headers.authorization,
        appEnv: process.env.APP_ENV,
      });
      if (decision !== 'allow') {
        const status = decision === 'disabled' ? 404 : 401;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: status === 404 ? 'Not found' : 'Unauthorized' }));
        return;
      }
      const { body, contentType } = await renderWorkerMetrics();
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.url === '/ready') {
      let db = false;
      let redis = false;
      try {
        await prisma.$queryRaw`SELECT 1`;
        db = true;
      } catch {
        /* down */
      }
      try {
        redis = (await connection.ping()) === 'PONG';
      } catch {
        /* down */
      }
      const ok = db && redis;
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: ok ? 'ok' : 'degraded', checks: { database: db, redis } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  // Bind 0.0.0.0 explicitly, for the same reason the API does: the platform health check
  // reaches the container from outside its network namespace.
  health.listen(WORKER_PORT, '0.0.0.0', () =>
    log('info', 'worker started', {
      port: WORKER_PORT,
      everyMs: EXPIRY_EVERY_MS,
      notificationSweepMs: NOTIFICATION_SWEEP_MS,
    }),
  );

  const shutdown = async (signal: string) => {
    log('info', 'shutting down', { signal });
    clearInterval(metricsTimer);
    await worker.close();
    await campaignWorker.close();
    await campaignQueue.close();
    await syncWorker.close();
    await queue.close();
    await connection.quit().catch(() => undefined);
    health.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  /*
    The stack as well as the message. `String(err)` on a non-Error yields `[object Object]`, the
    same defect fixed in the API's exception filter - and a startup failure is precisely where the
    line number matters, because there is no request to correlate it with.
  */
  log('error', 'worker crashed', {
    error: err instanceof Error ? err.message : describeThrownValue(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  capture(err, { phase: 'startup' });
  process.exit(1);
});
