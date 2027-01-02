import { Logger } from '@nestjs/common';
import { z } from 'zod';
import {
  parseEnabledMarkets,
  parseMarketProviderMap,
  parseTemplateBindings,
} from '@eticketsgo/shared-types';
import {
  DLT_ID_PATTERN,
  DLT_SMS_REPLACEMENTS,
  DLT_SMS_TEMPLATES,
  DLT_VARIABLE,
  DOCUMENTED_APPROVED_SENDER_HEADERS,
  OTP_SMS_KIND,
  REJECTED_SENDER_HEADERS,
} from '../notifications/templates/dlt-sms-templates';
import {
  OFFLINE_REVOCATION_WINDOW_MAX_MINUTES,
  OFFLINE_REVOCATION_WINDOW_MIN_MINUTES,
  offlineWindowContradictions,
} from './offline-revocation-window';
import { railwayEmailHostWarnings } from '../common/email-host-warnings';
import {
  SMS_TRANSACTIONAL_ELIGIBLE,
  SMS_TRANSACTIONAL_MARKETS_SUPPORTED,
  invalidSmsTransactionalMarkets,
  invalidSmsTransactionalTypes,
} from '../notifications/policy/sms-transactional';
import {
  BILLING_LIVE_MARKET_CODES,
  parseBillingLiveMarkets,
} from '../billing/provider/billing-credentials';
import { indiaSellerProblems } from '../billing/billing-seller';

/** Validated environment. Fails fast on boot if misconfigured. */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Deployment environment for runtime payment configuration (ADR-020). Selects
  // which env-scoped provider configs / routes / merchant accounts are used.
  // Defaults to LOCAL so dev/test/mock boot unchanged.
  APP_ENV: z.enum(['LOCAL', 'DEV', 'QA', 'UAT', 'STAGING', 'PRODUCTION']).default('LOCAL'),
  // PaaS platforms (Railway, Heroku, Render…) inject the port to bind as PORT and route the
  // public domain + health check there. It takes precedence over API_PORT at bootstrap; leaving
  // it unset keeps compose/k8s/local behaviour on API_PORT (4000) exactly as before.
  PORT: z.coerce.number().int().min(0).max(65535).optional(),
  API_PORT: z.coerce.number().default(4000),
  API_GLOBAL_PREFIX: z.string().default('api'),
  /*
    HTTP server timeouts (common/http-timeouts.ts). Keep-alive must stay above Railway's 60 s
    edge idle timeout or idle connections turn into 502s; headers is kept above keep-alive and
    request at or above headers whatever is set here. Request bounds how long a request may take
    to ARRIVE, not how long a report takes to answer.
  */
  HTTP_KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(65_000),
  HTTP_HEADERS_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(66_000),
  HTTP_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(900_000).default(120_000),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  /*
    Organizations whose listings are curated DEMO content (comma-separated ids). Everything else
    outside PRODUCTION is labelled TEST. Optional and inert in PRODUCTION: see
    common/content-label.ts.
  */
  DEMO_ORGANIZATION_IDS: z.string().optional(),

  DATABASE_URL: z.string().min(1),
  // The default is for local development only. Outside LOCAL/DEV, RedisService (and the worker)
  // refuse to start when this is unset or points at localhost — see config/redis-url.ts.
  REDIS_URL: z.string().default('redis://localhost:6379'),

  // ─── Observability (all optional; unset ⇒ feature is a complete no-op) ───────
  // Slow-query reporting threshold (ms). Queries slower than this are logged
  // (duration + target only, no SQL/params) and counted in etg_slow_queries_total.
  SLOW_QUERY_MS: z.coerce.number().default(500),
  /*
    Prisma connection pool per process (AR-05, prisma/pool-url.ts). Unset = Prisma's default
    (num_cpus * 2 + 1), as before. Keep (api replicas + worker + db-seed) x size well under the
    database's max_connections; GET /admin/ops/database shows both.
  */
  DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(200).optional(),
  DATABASE_POOL_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(300).optional(),
  // Error tracking (Sentry). No DSN ⇒ Sentry is never initialised.
  /*
    Bearer credential for GET /api/metrics, and for the worker's own :WORKER_PORT/metrics.

    Optional here on purpose. Unset on a developer's machine keeps the endpoint open, so
    dev, jest, vitest and Playwright are unaffected. Unset in ANY deployed environment
    turns the endpoint off instead — see `metricsAccess` in @eticketsgo/shared-types for
    why that asymmetry is the safe way round.
  */
  METRICS_TOKEN: z.string().min(16).optional(),
  SENTRY_DSN: z.string().optional(),
  /*
    Who is emailed when a money-critical path fails (comma separated). Optional and never
    validated strictly: a typo must not stop the API booting, so an entry that is not shaped like
    an address is dropped and the admin ops health says alerts are not configured.
  */
  OPS_ALERT_EMAILS: z.string().optional(),
  /*
    Founder-operated payouts (docs/go-live/FOUNDER-OPERATED-CONTROLS.md). Off unless exactly
    "on". When on, a SUPER_ADMIN who verified a bank account may still record a payout into it
    paid once the verification evidence is on record (owner policy 2026-12-15: no wait).
    Every other separation-of-duties rule is unchanged.
  */
  SOLE_OPERATOR_MODE: z.enum(['on', 'off']).optional(),
  /*
    The controlled India pilot (apps/api/src/pilot, docs/go-live/PILOT-GUARD.md). Raw strings on
    purpose: pilot mode that cannot be read must close sales, not stop the API booting, so the
    pilot parses them itself and reports what is wrong on Admin > Operations.
  */
  PILOT_MODE: z.string().optional(),
  PILOT_ALLOWED_ORGANIZATION_IDS: z.string().optional(),
  PILOT_ALLOWED_CURRENCIES: z.string().optional(),
  PILOT_ALLOWED_PROVIDERS: z.string().optional(),
  PILOT_GA_ONLY: z.string().optional(),
  PILOT_MAX_ORDER_MINOR: z.string().optional(),
  PILOT_MAX_DAILY_SALES_MINOR: z.string().optional(),
  PILOT_ALLOWED_BUYER_EMAILS: z.string().optional(),
  PILOT_AUTO_PAUSE: z.string().optional(),
  PILOT_WEBHOOK_REJECT_PAUSE_THRESHOLD: z.string().optional(),
  SENTRY_ENVIRONMENT: z.string().optional(),
  SENTRY_RELEASE: z.string().optional(),
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().optional(),
  // Distributed tracing (OpenTelemetry). No endpoint ⇒ tracing never starts.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  OTEL_SERVICE_NAME: z.string().optional(),

  JWT_ACCESS_SECRET: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),
  JWT_ACCESS_TTL: z.string().default('900s'),
  JWT_REFRESH_TTL: z.string().default('30d'),

  QR_SIGNING_SECRET: z.string().min(1),
  // Offline gate check-in (ADR-035). OFF by default; endpoints 404 when disabled.
  // Manifest signing reuses QR_SIGNING_SECRET unless a dedicated secret is set.
  OFFLINE_CHECKIN_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  MANIFEST_SIGNING_SECRET: z.string().optional(),
  // Signs one-click unsubscribe links (engagement/unsubscribe-token.ts). Optional: unset, a key
  // is derived from JWT_ACCESS_SECRET. Set it wherever marketing email is sent, so rotating the
  // JWT secret does not break every unsubscribe link already in somebody's inbox.
  UNSUBSCRIBE_SIGNING_SECRET: z.string().optional(),
  // How long a signed offline ticket list stays valid, in minutes: the longest a revoked door
  // phone can keep admitting from its cache. Unset = 45, and never more than 45 anywhere (larger
  // values are clamped). STAGING/PRODUCTION must set it, at most 45, before OFFLINE_CHECKIN_ENABLED
  // may be on (see config/offline-revocation-window.ts).
  OFFLINE_REVOCATION_WINDOW_MINUTES: z.coerce
    .number()
    .int()
    .min(OFFLINE_REVOCATION_WINDOW_MIN_MINUTES)
    .max(OFFLINE_REVOCATION_WINDOW_MAX_MINUTES)
    .optional(),

  // Inventory sourcing seam (ADR-037). OFF by default: the provider registry still
  // constructs Direct/Manual adapters, but the booking engine keeps its existing
  // direct path until a show is explicitly routed through the resolver. No behaviour
  // change while OFF.
  INVENTORY_SOURCING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // External aggregator adapters (ADR-037). OFF by default; the AggregatorProvider is
  // a placeholder that fails closed (never fabricates inventory) until a real vendor
  // integration lands behind this flag.
  INVENTORY_AGGREGATOR_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /*
    The Qube SANDBOX inventory provider (QUBE_MOCK). Off unless a deployment asks for it.

    It is a simulation, invented in full — nothing in it derives from Qube Cinema's real API,
    which we do not have. It exists to exercise the external-inventory architecture end to
    end: remote seat holds, hold expiry, idempotent retries, ambiguous confirmations and the
    refusal to fail over to local stock.

    Never enable it in production. A sandbox provider serving a real customer would sell
    seats in a cinema that does not exist.
  */
  INVENTORY_QUBE_MOCK_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /*
    Let the sandbox catalogue create real internal cinemas, screens, films and shows.

    OFF by default and refused in every production-like environment. Real provider catalogues
    are NEVER auto-materialized: ADR-040 stops at an UNMAPPED mapping and an operator approves
    each link, because a feed that can create and publish entities can also rename a storefront
    and unpublish a show somebody holds a ticket for. This flag exists so the SANDBOX can be
    driven end to end without building that auto-publisher.

    It is also useless on its own — the materializer refuses any provider that is not the Qube
    sandbox — so it cannot become a generic importer by being left on.
  */
  INVENTORY_SANDBOX_MATERIALIZATION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // Comma-separated provider priority order for the InventoryResolver (most-preferred
  // first, e.g. "direct,manual,aggregator"). Unset ⇒ a safe default that always
  // prefers LOCAL authoritative stock before any external source.
  INVENTORY_PROVIDER_PRIORITY: z.string().optional(),

  // Domain event bus (ADR-038). OFF by default: the bus + handlers are wired via DI,
  // but publish() is a no-op until enabled, so no handler runs and core booking
  // correctness is unaffected. Turning it on only activates observers of facts.
  DOMAIN_EVENTS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // Per-handler execution timeout (ms) for the in-process bus. A handler exceeding
  // this is abandoned as a failure (isolated + logged), never blocking other handlers.
  DOMAIN_EVENT_HANDLER_TIMEOUT_MS: z.coerce.number().default(5000),

  /**
   * How long an unpaid booking holds its inventory, in minutes.
   *
   * This was a `const HOLD_MINUTES = 10` in BookingsService with no way to change it. A
   * hold window is a commercial decision, not a code constant: cinemas run tighter windows
   * than festivals, and a release-day house may want it tighter still. Changing it should
   * not need a deploy, and it must be settable per environment so QA can exercise
   * expiry quickly without waiting out the production window.
   *
   * The client is NOT told the duration — it renders the server's `holdExpiresAt`, so the
   * countdown follows this automatically and cannot drift from what the server enforces.
   *
   * Bounded deliberately: under a minute cannot survive a slow card page and would strand
   * paying customers, and beyond an hour lets abandoned carts sterilise a sold-out show.
   */
  /*
    Discount codes on or off for the whole platform. 'false' refuses every code at checkout with
    a plain reason, hides public offers and blocks creating codes (see
    BookingsService.couponsDisabled). On by default so nothing changes where it is not set.
  */
  COUPONS_ENABLED: z.enum(['true', 'false']).default('true'),
  /*
    Organizer payment model requests ("How you get paid" on the Payouts page, and the Super Admin
    queue). Records a request and a decision only - no money code reads it (see
    docs/finance/DIRECT-ORGANIZER-PAYMENTS.md). Off unless 'true'.
  */
  ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED: z.enum(['true', 'false']).default('false'),
  /** Completed events an organizer needs before asking for a different payment model. */
  ORGANIZER_PAYMENT_MODEL_MIN_COMPLETED_EVENTS: z.coerce.number().int().min(0).max(1000).default(3),
  BOOKING_HOLD_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
  /*
    ── WHAT HAPPENS TO MONEY THAT ARRIVES AFTER ITS BOOKING ENDED ─────────────────────
    A capture no booking can take (the hold lapsed, the buyer paid twice) is always recorded,
    verified with the provider and watched for a refund made in the provider dashboard. This
    says who decides what happens next (`LateCaptureService`):
      AUTO    restore the booking when its stock, price and show still allow it, otherwise refund
              the full amount paid (fees included), once, with the provider checked first;
      MANUAL  nothing is sent or issued without a person (Admin console > Finance
              reconciliation), who is alerted;
      OFF     the pre-2026-11-25 behaviour: a finance discrepancy only.
    MANUAL by default: turning on automatic refunds in an environment is a decision.
  */
  LATE_CAPTURE_MODE: z.enum(['AUTO', 'MANUAL', 'OFF']).default('MANUAL'),

  /*
    ── HOW MUCH ONE BUYER MAY HOLD AT ONCE ────────────────────────────────────────────
    A hold takes seats off sale before anybody has paid, so it is the cheapest thing on the
    platform to abuse: a script that opens checkouts and never pays can empty a show for as
    long as the holds last, and a "pay at the venue" reservation lasts until the show starts.
    These caps bound that without getting in the way of a real customer. See
    `bookings/booking-hold-limits.ts` for how each one is counted and why the defaults are
    where they are.

    Every cap is the number of ACTIVE holds: PENDING_PAYMENT with a deadline still in the
    future. A hold that is paid, cancelled or expired stops counting at once, because it is
    counted from the bookings themselves rather than from a counter that could drift.

    0 switches a cap off. That is an operator's emergency lever (a venue that genuinely sells
    from one address and is being refused), not a setting to ship with.

    Counter sales by the organizer's own staff are never limited by any of these.
  */
  /** Tickets in one online order, across every line. Per-ticket-type limits still apply. */
  BOOKING_MAX_SEATS_PER_ORDER: z.coerce.number().int().min(0).max(500).default(20),
  /** Unpaid online checkouts open at once for one signed-in account. */
  BOOKING_MAX_ACTIVE_HOLDS_PER_USER: z.coerce.number().int().min(0).max(100).default(3),
  /** Unpaid online checkouts open at once for one guest email address. */
  BOOKING_MAX_ACTIVE_HOLDS_PER_EMAIL: z.coerce.number().int().min(0).max(100).default(3),
  /**
   * Unpaid holds (online and pay-at-venue) open at once from one client IP address. Generous
   * on purpose: a cinema lobby, a campus or a mobile carrier puts many real buyers behind one
   * address, and this is the backstop against a script that changes its email every request,
   * not the everyday limit.
   */
  BOOKING_MAX_ACTIVE_HOLDS_PER_IP: z.coerce.number().int().min(0).max(10_000).default(20),
  /** Pay-at-venue reservations one buyer (account or guest email) may hold for one show. */
  BOOKING_MAX_CASH_RESERVATIONS_PER_SHOW: z.coerce.number().int().min(0).max(100).default(1),
  /** Pay-at-venue reservations one buyer may hold across every show at once. */
  BOOKING_MAX_CASH_RESERVATIONS_TOTAL: z.coerce.number().int().min(0).max(100).default(2),
  /** Tickets in one pay-at-venue reservation. Paying online has the ordinary order limit. */
  BOOKING_MAX_SEATS_PER_CASH_RESERVATION: z.coerce.number().int().min(0).max(500).default(6),
  /*
    ── HOW LONG ORGANIZER MONEY IS HELD AFTER A SHOW ──────────────────────────────────
    Days after an event's LAST session ends before its revenue may be settled to the
    organizer. Until then the money is the platform's to return: a customer who is refunded
    after the organizer has been paid is money we have to chase, and an organizer paid before
    the show has no reason left to put it on.

    The ledger used to hold nothing at all - revenue was settleable the moment a booking was
    confirmed, for an event months away. Seven days covers the refund window every seeded
    market uses (48 hours) with room for a card dispute to surface.

    Zero is allowed and means "payable as soon as the event is over", which is what the
    provider-transfer path does. It is not the default, and it is a deliberate choice rather
    than an accident of an unset variable.
  */
  PAYOUT_HOLD_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  /*
    The key organizer bank account numbers are encrypted with: 32 bytes, base64.

    Optional, and its absence is a real state rather than an oversight: an environment
    without it cannot store bank details at all, which is better than storing them weaker.
    Never a literal in this repository or in a deployment template - it belongs in the
    secret store beside the payment provider keys.
  */
  PAYOUT_BANK_ENCRYPTION_KEY: z.string().optional(),

  /**
   * Minimum gap between two shows on the same screen, in minutes.
   *
   * A cinema cannot run back-to-back: the room has to empty, be cleaned and refill.
   * Scheduling 14:00–16:00 followed by 16:00–18:00 looks correct in a spreadsheet and is
   * not runnable. This is a property of how a venue operates — a multiplex with cleaning
   * staff per screen turns around faster than a single-screen house — so it is
   * configuration rather than a constant.
   *
   * Zero is permitted: some operators schedule the gap into the advertised runtime and do
   * not want a second one imposed on top.
   */
  SHOW_TURNAROUND_MINUTES: z.coerce.number().int().min(0).max(240).default(15),

  // Transactional outbox (ADR-041). DEFAULTS PRESERVE P2 in-process behaviour. Mode
  // `in_process` = current P2. `outbox` = record durably in the business tx + dispatch
  // from the outbox (no direct post-commit publish). `dual_write_shadow` = record
  // shadow rows for comparison AND keep direct delivery (dispatcher never delivers
  // shadow rows). The dispatcher only runs when DOMAIN_EVENT_OUTBOX_DISPATCH_ENABLED.
  DOMAIN_EVENT_DELIVERY_MODE: z
    .enum(['in_process', 'outbox', 'dual_write_shadow'])
    .default('in_process'),
  DOMAIN_EVENT_OUTBOX_DISPATCH_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  DOMAIN_EVENT_OUTBOX_BATCH_SIZE: z.coerce.number().default(100),
  DOMAIN_EVENT_OUTBOX_POLL_INTERVAL_MS: z.coerce.number().default(1000),
  DOMAIN_EVENT_OUTBOX_LEASE_SECONDS: z.coerce.number().default(60),
  DOMAIN_EVENT_OUTBOX_MAX_ATTEMPTS: z.coerce.number().default(12),
  DOMAIN_EVENT_OUTBOX_BASE_RETRY_SECONDS: z.coerce.number().default(5),
  DOMAIN_EVENT_OUTBOX_MAX_RETRY_SECONDS: z.coerce.number().default(3600),
  DOMAIN_EVENT_OUTBOX_RETENTION_DAYS: z.coerce.number().default(30),
  DOMAIN_EVENT_OUTBOX_DEAD_LETTER_RETENTION_DAYS: z.coerce.number().default(90),
  DOMAIN_EVENT_OUTBOX_MAX_PAYLOAD_BYTES: z.coerce.number().default(262144),
  // Optional stable worker id; unset ⇒ a per-process id is generated.
  DOMAIN_EVENT_OUTBOX_WORKER_ID: z.string().optional(),
  // Retention purge (delivered/dead-letter). OFF by default.
  DOMAIN_EVENT_OUTBOX_RETENTION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  // Provider-neutral booking orchestrator (ADR-042, P5). OFF by default: the legacy
  // BookingsService/PaymentsService path is authoritative and unchanged. `shadow`
  // records a durable BookingWorkflow alongside the legacy path WITHOUT any duplicate
  // payment/inventory/provider side effect; `active` (later) routes booking decisions
  // through the orchestrator. Provider-confirmation / compensation / reconciliation are
  // separately gated so no single flag half-activates an unsafe path.
  BOOKING_ORCHESTRATOR_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_ORCHESTRATOR_MODE: z.enum(['shadow', 'active']).default('shadow'),
  BOOKING_PROVIDER_CONFIRMATION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // External provider booking (ADR-042 P5.2B). ALL default OFF. The mock external booking
  // provider is dev/test-only and rejected in production. Allocated inventory + status
  // recovery are separately gated so no single flag half-activates an unsafe remote path.
  BOOKING_PROVIDER_CONFIRMATION_MOCK_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_ALLOCATED_INVENTORY_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_PROVIDER_STATUS_RECOVERY_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // Safety margin: refuse to collect payment against a provider reservation with less than
  // this much TTL remaining.
  BOOKING_PROVIDER_RESERVATION_TTL_SAFETY_SECONDS: z.coerce.number().int().min(1).default(60),
  BOOKING_PROVIDER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  BOOKING_PROVIDER_CONFIRM_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(8000),
  BOOKING_COMPENSATION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // Booking compensation foundation (ADR-043, P5.3A). ALL default OFF. Planning creates durable
  // records; execution runs only SAFE non-financial actions; money-moving auto flags are
  // additionally gated and rejected in production by startup validation.
  BOOKING_COMPENSATION_PLANNING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_COMPENSATION_EXECUTION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_COMPENSATION_AUTO_REFUND_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_COMPENSATION_AUTO_VOID_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_COMPENSATION_AUTO_PROVIDER_CANCEL_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_COMPENSATION_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(5),
  // Payment void (ADR-043 Phase 5). Status recovery for ambiguous void outcomes; bounded
  // void attempts + timeout. All off/default; auto-void stays production-forbidden.
  BOOKING_PAYMENT_STATUS_RECOVERY_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_PAYMENT_VOID_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  BOOKING_PAYMENT_VOID_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(8000),
  // Controlled refunds (ADR-043 Phase 6). Policy defaults to MANUAL_ONLY (nothing auto-refunds);
  // auto-refund + non-manual policy stay off + production-forbidden. No partial-refund mode.
  BOOKING_REFUND_POLICY_MODE: z
    .enum(['MANUAL_ONLY', 'FULL_GROSS', 'TICKET_ONLY', 'EVENT_CANCELLATION_FULL'])
    .default('MANUAL_ONLY'),
  BOOKING_REFUND_POLICY_VERSION: z.string().optional(),
  BOOKING_REFUND_STATUS_RECOVERY_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  BOOKING_REFUND_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  BOOKING_REFUND_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(8000),
  BOOKING_REFUND_STATUS_POLL_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  BOOKING_COMPENSATION_LEASE_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  BOOKING_COMPENSATION_POLL_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(30),
  BOOKING_COMPENSATION_MANUAL_REVIEW_THRESHOLD: z.coerce.number().int().min(1).max(50).default(3),
  BOOKING_RECONCILIATION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  // Distributed Redis seat-lock engine (ADR-039). OFF by default: the legacy
  // PostgreSQL hold path is unchanged and no Redis dependency is added to it. When
  // enabled, `shadow` observes/measures Redis locks without changing booking outcome
  // (PostgreSQL stays authoritative); `active` would gate acquisition (not the P3
  // proof path). PostgreSQL is ALWAYS the final source of truth.
  INVENTORY_LOCKS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  INVENTORY_LOCKS_MODE: z.enum(['shadow', 'active']).default('shadow'),
  // TTL for a fresh lock (fast Redis expiration of temporary ownership).
  INVENTORY_LOCK_TTL_SECONDS: z.coerce.number().default(300),
  // Renewal is only permitted once the remaining TTL is within this window.
  INVENTORY_LOCK_RENEWAL_WINDOW_SECONDS: z.coerce.number().default(120),
  // Hard cap on total lock lifetime from first acquisition — locks are never
  // renewable forever (abuse control).
  INVENTORY_LOCK_MAX_LIFETIME_SECONDS: z.coerce.number().default(900),
  // Reconciliation sweep (Redis↔PostgreSQL mismatch detection). OFF by default.
  INVENTORY_LOCK_RECONCILIATION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // Abuse controls: max units per acquisition and max concurrent active locks/owner.
  INVENTORY_LOCK_MAX_SEATS: z.coerce.number().default(10),
  INVENTORY_LOCK_MAX_QUANTITY: z.coerce.number().default(20),
  INVENTORY_LOCK_MAX_ACTIVE_PER_OWNER: z.coerce.number().default(20),

  // External inventory synchronization platform (ADR-040). ALL default OFF; no sync
  // path activates by default and existing behaviour is unchanged. Flags are granular
  // so no single flag can half-activate an unsafe processing path.
  INVENTORY_SYNC_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  INVENTORY_SYNC_WEBHOOKS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  INVENTORY_SYNC_POLLING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  INVENTORY_SYNC_PROCESSING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  INVENTORY_SYNC_RECONCILIATION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  INVENTORY_SYNC_AUTO_REPAIR_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // Comma-separated provider codes allowed to ingest (empty ⇒ none accepted).
  INVENTORY_SYNC_PROVIDER_ALLOWLIST: z.string().optional(),
  INVENTORY_SYNC_MAX_PAYLOAD_BYTES: z.coerce.number().default(262144),
  INVENTORY_SYNC_EVENT_RETENTION_DAYS: z.coerce.number().default(30),
  INVENTORY_SYNC_MAX_ATTEMPTS: z.coerce.number().default(6),
  INVENTORY_SYNC_POLL_INTERVAL_SECONDS: z.coerce.number().default(300),
  // Replay-window tolerance (seconds) for signed webhook timestamps.
  INVENTORY_SYNC_REPLAY_WINDOW_SECONDS: z.coerce.number().default(300),
  // Enables the feature-flagged, dev/test-only mock aggregator adapter.
  INVENTORY_SYNC_MOCK_PROVIDER_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  PAYMENT_PROVIDER: z.string().default('mock'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),

  // ─── Secret manager (production-binding layer, ADR-024) ───
  // Resolves secret REFERENCES (e.g. payments/stripe/live/secret-key) into secret
  // values. `env` reads from process.env (LOCAL/DEV only — rejected in PRODUCTION);
  // azure/aws/gcp are feature-gated cloud managers (their SDK is loaded lazily and
  // only required when selected). Default `env` keeps local/dev/test/e2e unchanged.
  // `railway` reads ONLY the approved payment variables (RAILWAY_SECRET_MAP) and is allowed in
  // PRODUCTION; `env` maps any reference to a variable and stays refused there.
  SECRET_MANAGER_PROVIDER: z.enum(['env', 'railway', 'azure', 'aws', 'gcp']).default('env'),
  // Short cache TTL (ms) for resolved secrets; supports rotation without restart.
  SECRET_CACHE_TTL_MS: z.coerce.number().default(300000),
  // Azure Key Vault (SECRET_MANAGER_PROVIDER=azure). Uses DefaultAzureCredential.
  AZURE_KEY_VAULT_URL: z.string().optional(),
  // AWS Secrets Manager (SECRET_MANAGER_PROVIDER=aws). Uses the default AWS chain.
  AWS_SECRETS_REGION: z.string().optional(),
  // GCP Secret Manager (SECRET_MANAGER_PROVIDER=gcp).
  GCP_PROJECT_ID: z.string().optional(),

  // Allow LIVE-classified keys in lower environments (LOCAL/DEV/QA/UAT). Off by
  // default so live credentials cannot activate outside staging/production.
  PAYMENT_ALLOW_LIVE_KEYS_LOWER_ENV: z.enum(['true', 'false']).default('false'),
  // Construct enabled real providers from the secret manager on boot (best-effort;
  // failures never break boot and surface via the readiness endpoint).
  PAYMENT_FACTORY_WARMUP: z.enum(['true', 'false']).default('true'),
  // Master switch that must be true before any real (live) payment is accepted.
  // Off by default so live payments cannot be enabled by accident (ADR-028).
  PAYMENT_LIVE_ENABLED: z.enum(['true', 'false']).default('false'),
  // A merchant's sandbox certification must be newer than this to count as valid.
  CERTIFICATION_MAX_AGE_DAYS: z.coerce.number().default(30),

  // Which real/mock provider the PAYMENT_PROVIDER token resolves to. Optional so
  // dev/test/mock boots without any gateway keys. Only the selected provider is
  // constructed (see payments.module.ts), and it fails fast if its keys are unset.
  PAYMENT_PROVIDER_NAME: z.enum(['mock', 'razorpay', 'stripe', 'paypal', 'square']).default('mock'),
  /**
   * We are open as a catalogue and cannot take money yet.
   *
   * A gateway will not issue live keys until it can open a live product URL, and this platform
   * refuses to serve a production storefront on a simulated gateway. This is the state between
   * the two: the configured provider is replaced by one that refuses every payment, and the
   * storefront tells buyers that online payment is being activated.
   *
   * DECLARED, never inferred from an absent key - a mistyped credential must still fail at boot,
   * and `assertPaymentActivationPending` below refuses this flag when credentials are present so
   * it can never quietly switch off a working gateway.
   */
  PAYMENTS_ACTIVATION_PENDING: z.enum(['true', 'false']).default('false'),

  /**
   * Organizer billing: the platform charging organizers for Pro and Premium plans.
   *
   * OFF by default, everywhere. While off, no checkout can start, plans and prices are shown as
   * "not open yet", and staff grants (trials, complimentary plans, overrides) still work - they
   * move no money. `assertBillingConfiguration` refuses contradictory states at boot.
   */
  BILLING_ENABLED: z.enum(['true', 'false']).default('false'),
  /**
   * Who would take the money. `disabled` refuses every checkout. `mock` is a test double for
   * LOCAL, DEV and QA only. `providers` routes by the ORGANIZER's country: US to Stripe Billing,
   * IN to Razorpay Subscriptions - TEST keys only, LOCAL/DEV/QA only, until the owner approves
   * a production configuration. See docs/billing/BILLING-PROVIDERS.md.
   */
  BILLING_PROVIDER: z.enum(['disabled', 'mock', 'providers']).default('disabled'),
  /**
   * PRODUCTION master switch for LIVE organizer billing. Off by default. Refused outside
   * PRODUCTION. In PRODUCTION, BILLING_ENABLED=true and BILLING_PROVIDER=providers need it, and
   * it needs at least one market in BILLING_LIVE_MARKETS with that market's live credentials.
   */
  BILLING_LIVE_ENABLED: z.enum(['true', 'false']).default('false'),
  /**
   * Comma-separated markets live billing opens in PRODUCTION: a subset of US (Stripe Billing)
   * and IN (Razorpay Subscriptions). Empty by default. An organizer in a market not listed
   * cannot start a subscription. Refused outside PRODUCTION.
   */
  BILLING_LIVE_MARKETS: z.string().default(''),
  /**
   * Billing credentials. Each may instead be given as a secret reference in `<NAME>_REF`,
   * resolved through SECRET_MANAGER. API keys fall back to the ticket payments' keys on the same
   * provider account (STRIPE_SECRET_KEY, RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET); the WEBHOOK
   * secrets never do - billing webhooks have their own endpoints and signing secrets.
   */
  STRIPE_BILLING_SECRET_KEY: z.string().optional(),
  STRIPE_BILLING_SECRET_KEY_REF: z.string().optional(),
  STRIPE_BILLING_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_BILLING_WEBHOOK_SECRET_REF: z.string().optional(),
  RAZORPAY_BILLING_KEY_ID: z.string().optional(),
  RAZORPAY_BILLING_KEY_SECRET: z.string().optional(),
  RAZORPAY_BILLING_KEY_SECRET_REF: z.string().optional(),
  RAZORPAY_BILLING_WEBHOOK_SECRET: z.string().optional(),
  RAZORPAY_BILLING_WEBHOOK_SECRET_REF: z.string().optional(),
  /** RBI e-mandate: the largest recurring debit (paise) without per-debit approval. INR 15,000. */
  RAZORPAY_BILLING_MANDATE_MAX_MINOR: z.coerce.number().int().min(100).default(1_500_000),
  /** Whether UPI Autopay is enabled on the Razorpay account. Never assumed: default off. */
  RAZORPAY_BILLING_UPI_AUTOPAY: z.enum(['true', 'false']).default('false'),
  /** Days a paid plan stays PAST_DUE (provider retrying) before GRACE. */
  BILLING_PAST_DUE_DAYS: z.coerce.number().int().min(1).max(60).default(7),
  /** Days of GRACE (features kept, retries over) before the plan EXPIRES. */
  BILLING_GRACE_DAYS: z.coerce.number().int().min(1).max(60).default(7),
  /**
   * US plan and credit pack tax from Stripe Tax (`automatic_tax`) instead of our TaxRule rows.
   * Off by default. When on, Stripe prices must be tax-EXCLUSIVE and Stripe Tax must be set up
   * on the account (origin address, registrations). When off, a US checkout needs an active
   * PLATFORM_SERVICES TaxRule for the organizer's state, or it is refused. India always uses
   * TaxRule rows (GST). See docs/billing/BILLING-PROVIDERS.md, "Invoices and tax".
   */
  STRIPE_BILLING_AUTOMATIC_TAX: z.enum(['true', 'false']).default('false'),

  /**
   * The account that becomes this environment's FIRST administrator.
   *
   * A fresh environment has no back-office account and no way to make one: ADMIN is granted only
   * by the destructive seed, which production refuses, or by an endpoint that already requires an
   * administrator. So the admin console is reachable and nobody can sign in to it.
   *
   * `FirstAdminBootstrap` promotes this address at boot, and ONLY while the environment has no
   * administrator at all - once one exists it does nothing, for ever, so this is not a standing
   * grant of privilege. It never creates the account: the person registers themselves first,
   * because a password chosen by an administrator is one the account holder never chose.
   */
  ADMIN_BOOTSTRAP_EMAIL: z.string().email().optional(),

  /**
   * Admin MFA (TOTP). See docs/security/ADMIN-MFA.md.
   *
   * `MFA_ENCRYPTION_KEY` (32 bytes, base64) is both the key that encrypts authenticator secrets
   * and the SWITCH that arms enforcement: unset, MFA is dormant and back-office sign-in behaves
   * exactly as before, so deploying this code can never lock the only administrator out. Set,
   * every administrator must enroll at their next sign-in. Once any authenticator exists the key
   * is mandatory (outside LOCAL and DEV the API refuses to boot without it; see MfaBootCheck).
   *
   * In STAGING and PRODUCTION it is mandatory from the start (assertAdminMfaArmed): "dormant"
   * is a safe way to roll the feature out to QA, and an unacceptable way to run the back office
   * of a platform that holds real customers' money. The one exception is MFA_ENROLLMENT=deferred,
   * where a missing key BLOCKS the sensitive actions instead of skipping their check (below).
   *
   * Unset with MFA_ENROLLMENT=required, LOCAL and DEV keep the old dormant behaviour (no check
   * at all, step-up included) so a laptop and the test suite need no key; everywhere else the
   * step-up routes are refused (MFA_NOT_CONFIGURED). See MfaService.sessionState.
   */
  MFA_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine(
      (v) => {
        if (!v || !v.trim()) return true;
        return Buffer.from(v.trim(), 'base64').length === 32;
      },
      { message: 'must be 32 bytes, base64 encoded (openssl rand -base64 32)' },
    ),
  /**
   * Whether back-office staff MUST enroll an authenticator before they can use the console.
   *
   *   required (default) - every ADMIN/SUPER_ADMIN must set up and pass the second factor to use
   *                        any back-office route. This is the behaviour before the setting existed.
   *   deferred           - the owner's launch decision: staff sign in with a password and use the
   *                        ordinary back office without enrolling. The sensitive actions (every
   *                        route marked @RequiresRecentMfa: refunds, payouts, payment, fee and tax
   *                        configuration, staff and account changes) are NOT relaxed: they still
   *                        need an enrolled factor checked within MFA_STEPUP_MINUTES, refuse
   *                        MFA_SETUP_REQUIRED until the person enrolls, and refuse
   *                        MFA_NOT_CONFIGURED when there is no MFA_ENCRYPTION_KEY at all. An account
   *                        that HAS enrolled is held to the full `required` rules.
   *
   * Reversible by configuration alone: set it back to `required` (with the key) and every staff
   * account that has not enrolled is walked into enrollment at its next request, exactly as when
   * MFA was first armed. See docs/security/ADMIN-MFA.md.
   */
  MFA_ENROLLMENT: z.enum(['required', 'deferred']).default('required'),
  /** Name shown in the authenticator app. APP_ENV is appended outside PRODUCTION. */
  MFA_ISSUER: z.string().trim().min(1).max(40).default('ETicketsGo'),
  /** How recent a second-factor check must be for the most sensitive back-office actions. */
  MFA_STEPUP_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
  /**
   * Per-ACCOUNT password sign-in backoff (src/auth/login-backoff.ts). After THRESHOLD wrong
   * passwords for one address inside WINDOW, that address waits BASE seconds before the next
   * try, doubling per further failure up to MAX. Never a permanent lock. The per-client throttle
   * (AUTH_THROTTLE) is separate and unchanged.
   */
  LOGIN_BACKOFF_THRESHOLD: z.coerce.number().int().min(1).max(100).default(5),
  LOGIN_BACKOFF_WINDOW_MINUTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(15),
  LOGIN_BACKOFF_BASE_SECONDS: z.coerce.number().int().min(1).max(3600).default(30),
  LOGIN_BACKOFF_MAX_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  /*
    One ops alert (LOGIN_BACKOFF_BURST) when this many DIFFERENT addresses start a sign-in wait
    inside one fixed window: password guessing across many accounts. 0 turns the alert off;
    the backoff itself is unchanged either way.
  */
  LOGIN_BACKOFF_BURST_THRESHOLD: z.coerce.number().int().min(0).max(100_000).default(25),
  LOGIN_BACKOFF_BURST_WINDOW_MINUTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(15),
  /**
   * Break-glass for a sole administrator who lost both device and recovery codes. The operator
   * sets BOTH, redeploys, and at boot that one account's authenticator is removed (so the next
   * sign-in re-enrolls). The nonce is recorded the moment it is used, so leaving the variables in
   * place does nothing on later boots; a second use needs a NEW nonce.
   */
  MFA_BREAK_GLASS_EMAIL: z.string().trim().toLowerCase().email().optional(),
  MFA_BREAK_GLASS_NONCE: z.string().trim().min(16).max(128).optional(),

  // --- Razorpay (India). Sandbox vs production is purely test vs live keys. ---
  // KEY_ID is public (may be sent to approved clients). KEY_SECRET + WEBHOOK_SECRET are
  // server-side only. The webhook secret is DISTINCT from the API key secret.
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  // Declared mode; cross-checked against the key prefix so test and live cannot be mixed.
  RAZORPAY_MODE: z.enum(['test', 'live']).default('test'),
  RAZORPAY_CURRENCY: z.string().default('INR'),
  // Razorpay Route (organizer payouts via Linked Accounts). OFF by default — no organizer
  // transfer executes and settlements stay HELD/BLOCKED until Route is activated + enabled.
  RAZORPAY_ROUTE_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Platform account number (required by some Route transfer flows). Reference, not a secret.
  RAZORPAY_ACCOUNT_NUMBER: z.string().optional(),
  // Where Checkout returns the buyer (the redirect is NEVER treated as proof of payment).
  /**
   * Optional override for where Razorpay returns the buyer.
   *
   * No default: it used to be a localhost URL, which QA handed to Razorpay the moment real
   * keys were added — a buyer would have been redirected to somebody's laptop after paying.
   * Unset now means "derive it from CUSTOMER_WEB_URL", which fails loudly outside LOCAL/DEV
   * rather than inventing a destination.
   */
  RAZORPAY_CALLBACK_URL: z.string().optional(),
  // Public Checkout branding.
  RAZORPAY_CHECKOUT_NAME: z.string().default('ETicketsGo'),
  RAZORPAY_CHECKOUT_DESCRIPTION: z.string().default('Event ticket purchase'),

  // --- PayPal (global, Orders v2 REST). Endpoint configurable; defaults to sandbox. ---
  PAYPAL_CLIENT_ID: z.string().optional(),
  PAYPAL_CLIENT_SECRET: z.string().optional(),
  PAYPAL_WEBHOOK_ID: z.string().optional(),
  PAYPAL_API_BASE_URL: z.string().optional(),
  PAYPAL_RETURN_URL: z.string().optional(),
  PAYPAL_CANCEL_URL: z.string().optional(),

  // --- Square (Connect REST). Endpoint configurable; defaults to sandbox. ---
  SQUARE_ACCESS_TOKEN: z.string().optional(),
  SQUARE_LOCATION_ID: z.string().optional(),
  SQUARE_API_BASE_URL: z.string().optional(),
  SQUARE_API_VERSION: z.string().optional(),
  SQUARE_WEBHOOK_SIGNATURE_KEY: z.string().optional(),
  SQUARE_WEBHOOK_URL: z.string().optional(),

  // --- Stripe (global). Sandbox vs production is purely test vs live keys. ---
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  // Publishable (public) key — safe to return to approved clients. NEVER a secret.
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  // Pin the Stripe API version so upgrades are deliberate. Optional: when unset the
  // installed SDK's pinned default is used. Set to the exact dashboard API version.
  STRIPE_API_VERSION: z.string().optional(),
  /*
    Where Stripe Checkout returns the buyer. OPTIONAL AND WITHOUT A DEFAULT, on purpose.

    These defaulted to `http://localhost:3000/...`, which is the same defect that shipped in
    `RAZORPAY_CALLBACK_URL` and would have returned a paying customer to a machine that is
    not theirs — after the money moved. It was found by reading rather than by a customer
    only because Stripe has never had keys here.

    Derived from `CUSTOMER_WEB_URL` now (see `common/console-urls.ts`), which fails loudly
    when unset outside local development. Set one of these only when the return must land
    somewhere other than the storefront.
  */
  STRIPE_SUCCESS_URL: z.string().optional(),
  STRIPE_CANCEL_URL: z.string().optional(),

  // ─── Stripe Connect (US marketplace) ───
  // Connect OAuth client id (only used for the OAuth/Standard flow; Express/Custom
  // accounts created via the API do not require it). Non-secret identifier.
  STRIPE_CONNECT_CLIENT_ID: z.string().optional(),
  // Connected-account type for organizer onboarding. `express` = Stripe-hosted
  // onboarding + an Express dashboard (login links supported). `standard` = the
  // organizer's own full Stripe account. Default express for a hosted marketplace.
  STRIPE_CONNECT_ACCOUNT_TYPE: z.enum(['express', 'standard', 'custom']).default('express'),
  // Where Stripe returns / refreshes the organizer during hosted onboarding. Derived from
  // ORGANIZER_WEB_URL when unset; same reasoning as the two above.
  STRIPE_CONNECT_RETURN_URL: z.string().optional(),
  STRIPE_CONNECT_REFRESH_URL: z.string().optional(),
  // Settlement reserve withheld from each organizer transfer, in basis points
  // (100 = 1%). Configurable per deployment; 0 = no reserve. NEVER hardcoded.
  STRIPE_SETTLEMENT_RESERVE_BPS: z.coerce.number().int().min(0).max(10000).default(0),
  // Signing secret of the Stripe CONNECT webhook endpoint (organizer bank payouts). Optional.
  STRIPE_CONNECT_WEBHOOK_SECRET: z.string().optional(),
  // Platform earnings sweep (docs/finance/AUTOMATED-PAYOUTS.md section 8). Default OFF.
  PLATFORM_EARNINGS_SWEEP_ENABLED: z.string().optional(),
  PLATFORM_SWEEP_RESERVE_BPS: z.coerce.number().int().min(0).max(10000).default(500),
  PLATFORM_SWEEP_RESERVE_FIXED_MINOR: z.coerce.number().int().min(0).default(0),
  PLATFORM_SWEEP_MIN_PAYOUT_MINOR: z.coerce.number().int().min(1).default(100),
  // A Stripe webhook event still unhandled after this many minutes holds the earnings sweep.
  PLATFORM_SWEEP_WEBHOOK_STALE_MINUTES: z.coerce.number().int().min(1).default(30),

  STORAGE_DRIVER: z.string().default('local'),
  STORAGE_LOCAL_DIR: z.string().default('.storage'),

  // ─── Notification delivery transports ──────────────────────────────────────
  // Each channel picks a transport via <CHANNEL>_PROVIDER (default `log` = the
  // original log-only behaviour, so mock/dev/test/e2e boot with none of the keys
  // below). Only the selected provider is constructed; if selected but its keys
  // are missing, construction fails fast with a key-named error. Sandbox vs
  // production is purely test vs live credentials — same code.

  // --- Email (recipient = notification.toEmail) ---
  EMAIL_PROVIDER: z.enum(['log', 'sendgrid', 'ses']).default('log'),
  /**
   * Permits a prod-like environment to boot with no working mail transport. For
   * migrations and smoke checks against an environment whose mail provider is not live
   * yet. Never set it while serving customers — see assertDeliverabilityHardening.
   */
  ALLOW_UNDELIVERABLE_NOTIFICATIONS: z.enum(['true', 'false']).default('false'),
  /**
   * Declares text messages OFF on purpose. Unlike ALLOW_UNDELIVERABLE_NOTIFICATIONS it
   * relaxes ONLY the SMS half of the deliverability guard: an environment with no SMS
   * provider boots, while EMAIL_PROVIDER=log is still refused. Every SMS send then fails
   * permanently (never a silent SENT), phone sign-in answers SMS_UNAVAILABLE, and
   * GET /capabilities reports phoneSignIn=false so the storefront opens on Email.
   */
  SMS_ENABLED: z.enum(['true', 'false']).default('true'),
  EMAIL_FROM: z.string().optional(),
  /*
    Where Contact and Help form messages are mailed. Production defaults to the published
    support address (PUBLISHED_SUPPORT_EMAIL) and needs nothing set. Every other environment
    mails NOTHING to a support inbox unless this names one, so a QA test message never lands
    in the real support mailbox. Checked when used: a malformed value is logged and skipped,
    never a reason to refuse a form.
  */
  SUPPORT_INBOX_EMAIL: z.string().optional(),
  // SendGrid (EMAIL_PROVIDER=sendgrid)
  SENDGRID_API_KEY: z.string().optional(),
  // AWS SES v2 (EMAIL_PROVIDER=ses). AWS_REGION is the SES region.
  AWS_REGION: z.string().optional(),
  /*
    The shared AWS key. The AWS default credential chain reads these two names, so the payment
    secret store (AWS Secrets Manager) signs with them. Outside STAGING/PRODUCTION the SES
    client also falls back to them, which is how QA and UAT send today.
  */
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  /*
    The SES-only key: an IAM user that may call ses:SendEmail and nothing else. No AWS SDK
    reads these names by itself, so only the SES client ever sees them, and the key that sends
    email cannot read payment secrets. Required for SES in STAGING/PRODUCTION
    (assertSesProductionReadiness); optional elsewhere. Set both or neither.
  */
  SES_AWS_ACCESS_KEY_ID: z.string().optional(),
  SES_AWS_SECRET_ACCESS_KEY: z.string().optional(),

  /*
    The sign-in code's message text.

    MUST be configurable, because in India it is not ours to choose. TRAI requires every SMS
    to match a template registered on a DLT portal — entity, then a six-character header,
    then the exact body with `{#var#}` placeholders — and an operator drops anything that
    does not match the approved text character for character. A body hardcoded in this
    repository is a body that cannot be made compliant without a release.

    `{code}` and `{minutes}` are substituted. Unset falls back to a sensible English default,
    which is correct everywhere DLT does not apply and wrong the moment it does.
  */
  /**
   * The state/province ETicketsGo itself is registered in.
   *
   * Decides whether the BOOKING FEE — the platform's own supply of service — is an
   * intra-state or an inter-state supply, which is a different question from where the event
   * is. A real BookMyShow order for a Hyderabad cinema shows the ticket taxed locally and the
   * convenience fee as IGST, precisely because the platform sits in another state.
   *
   * Unset means the question cannot be answered, and the fee falls back to intra-state — the
   * same amount, a possibly-wrong heading. See `tax-calculator.ts`.
   */
  PLATFORM_TAX_REGION: z.string().trim().max(60).optional(),
  /**
   * The registration facts an Indian platform invoice (ETGB series, a GST tax invoice) prints
   * for its seller, DeepTrics Software Solutions Private Limited: the GSTIN, the SAC of the
   * service and the registered address. The state is PLATFORM_TAX_REGION. Owner-supplied from
   * the GST certificate; never written in code. In PRODUCTION with IN in BILLING_LIVE_MARKETS
   * the boot refuses without all of them and a GSTIN that passes its checksum
   * (billing/billing-seller.ts).
   */
  BILLING_SELLER_GSTIN_IN: z.string().trim().max(15).optional(),
  BILLING_SELLER_SAC_IN: z.string().trim().max(8).optional(),
  BILLING_SELLER_ADDRESS_IN: z.string().trim().max(400).optional(),
  /**
   * Whether the India seller is registered under GST - set by the owner, never derived from
   * turnover. REGISTERED: GST tax invoices (GSTIN + SAC + address + an active PLATFORM_SERVICES
   * TaxRule). UNREGISTERED: no GST is charged on organizer billing and the invoice is an ordinary
   * "Invoice" (legal name + address; a GSTIN set alongside is a contradiction and refused in
   * PRODUCTION). UNVERIFIED (default): PRODUCTION refuses Indian billing (and the boot refuses
   * IN in BILLING_LIVE_MARKETS) until it is set. Outside PRODUCTION, UNVERIFIED behaves as
   * REGISTERED when BILLING_SELLER_GSTIN_IN is set, otherwise as UNREGISTERED
   * (billing/billing-seller.ts).
   */
  BILLING_SELLER_GST_STATUS_IN: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : undefined),
    z.enum(['UNVERIFIED', 'UNREGISTERED', 'REGISTERED']).default('UNVERIFIED'),
  ),

  OTP_SMS_TEMPLATE: z.string().optional(),

  /*
    -- Sign-in code text limits (SMS pumping and OTP flooding) -------------------------
    The request-code endpoint is public and every request is a text message we pay for. See
    src/auth/otp-sms-guard.ts for how these are enforced (one atomic Redis script, with an
    atomic Postgres fallback) and src/auth/otp-destination.ts for which numbers may be texted.

    Per number: a resend cooldown, then an hourly and a daily cap. The defaults leave room for
    somebody whose first text was slow (five in an hour, a minute apart) and refuse a script.
  */
  OTP_SMS_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  OTP_SMS_MAX_PER_NUMBER_PER_HOUR: z.coerce.number().int().min(1).max(100).default(5),
  OTP_SMS_MAX_PER_NUMBER_PER_DAY: z.coerce.number().int().min(1).max(500).default(10),
  /*
    The platform's daily budget of sign-in texts, per UTC day: a circuit breaker. When it is
    spent, phone sign-in answers SMS_UNAVAILABLE (sign in with email) until the next day and
    ONE ops alert is raised; another is raised once a day at OTP_SMS_BUDGET_WARN_PERCENT.
    Set well above honest traffic: reaching it means somebody is spending our money. 0 turns
    the total budget off (never do that in production).
  */
  OTP_SMS_DAILY_LIMIT_TOTAL: z.coerce.number().int().min(0).default(2000),
  /*
    Per-market daily budgets, `IN=1500,US=500,CA=250` (the default). A market with no entry is
    limited only by the total. US and Canadian texts cost far more than Indian ones, which is
    why their defaults are lower. Set to an empty value to have no per-market budgets at all.
  */
  OTP_SMS_DAILY_LIMIT_BY_MARKET: z
    .string()
    .trim()
    .regex(
      /^$|^[A-Za-z]{2}=\d+(\s*,\s*[A-Za-z]{2}=\d+)*$/,
      'must look like IN=1500,US=500,CA=250 (two-letter market = whole number)',
    )
    .optional(),
  OTP_SMS_BUDGET_WARN_PERCENT: z.coerce.number().int().min(0).max(100).default(80),

  // --- SMS (recipient = payload.phone) ---
  /*
    Where rate-limit counters live. Deliberately NO schema default: unset means "this
    environment's default" - `redis` when deployed, `memory` on a developer's machine - and a
    schema default would turn unset into an explicit `memory` before anything could tell.

    `redis` shares the counters between replicas and keeps them across a restart. See
    src/common/redis-throttler.storage.ts for the default and for what it costs when Redis is
    away (a per-process fallback, never a refusal).
  */
  THROTTLE_STORAGE: z.enum(['memory', 'redis']).optional(),

  /*
    The request header that carries the visitor's address, for rate limits. Unset: `x-real-ip`
    on Railway (which sets it at the edge), `req.ip` anywhere else. `none` forces `req.ip`.
    See src/common/client-ip.ts for why `req.ip` alone counted Railway's edge nodes, not people.
  */
  THROTTLE_CLIENT_IP_HEADER: z.string().trim().max(64).optional(),

  /*
    Shared with the storefront's server ONLY (never a NEXT_PUBLIC_ variable). With it, a page
    render that reaches this API over Railway's private network spends its VISITOR'S rate-limit
    budget instead of one budget shared by every visitor. Unset (or under 32 characters): that
    never happens and nothing else changes. Rules: src/common/client-ip.ts.
  */
  INTERNAL_API_KEY: z.string().trim().max(256).optional(),

  /*
    Shared with the storefront's server ONLY (customer-web, never a NEXT_PUBLIC_ variable).
    With it, suspending or reinstating an organizer tells the storefront to drop its cached
    public pages at once (src/cache/public-catalogue-purge.service.ts). Unset (or under 32
    characters): the storefront is not called and its pages refresh on their own hourly timer.
    The URL defaults to `<CUSTOMER_WEB_URL>/api/revalidate`; set it to reach the storefront
    over a private address instead.
  */
  STOREFRONT_REVALIDATE_SECRET: z.string().trim().max(256).optional(),
  STOREFRONT_REVALIDATE_URL: z.string().trim().max(512).optional(),

  /*
    The human check (Cloudflare Turnstile) on abuse-prone public routes. OFF unless set: the
    guard is then a pass-through. `adaptive` asks for a token only after a network has made a
    few attempts in a window; `always` asks every time. A switched-on mode with no keys refuses
    to boot. Full rules: src/human-check/human-check.settings.ts. Parsed loosely there too, so
    these entries are kept as plain strings and numbers.
  */
  TURNSTILE_MODE: z.enum(['off', 'adaptive', 'always']).default('off'),
  // Public: drawn into the page. Also served by GET /capabilities so it is per environment.
  TURNSTILE_SITE_KEY: z.string().trim().optional(),
  TURNSTILE_SECRET_KEY: z.string().trim().optional(),
  // Comma list of the hostnames a token may have been solved on. Required when deployed.
  TURNSTILE_ALLOWED_HOSTNAMES: z.string().optional(),
  // Unset: each route's own choice (OTP and register fail closed, the rest open). Set: all.
  TURNSTILE_FAIL_OPEN: z.enum(['true', 'false']).optional(),
  TURNSTILE_VERIFY_TIMEOUT_MS: z.coerce.number().int().min(500).max(10000).default(3000),
  TURNSTILE_MAX_TOKEN_AGE_SECONDS: z.coerce.number().int().min(30).max(300).default(300),
  TURNSTILE_ADAPTIVE_WINDOW_SECONDS: z.coerce.number().int().min(60).max(86400).default(600),
  // Attempts per window before a token is asked for: code/sign-up/email sends, then sign-in/checkout.
  TURNSTILE_ADAPTIVE_STRICT_LIMIT: z.coerce.number().int().min(0).max(1000).default(3),
  TURNSTILE_ADAPTIVE_LENIENT_LIMIT: z.coerce.number().int().min(0).max(1000).default(5),

  /*
    The Android app's answer to the same check: Google Play Integrity, accepted in place of a
    Turnstile token on every guarded route (the app has no page to draw a widget on). Unset: the
    app cannot answer a challenge, as before. All three of the first three, or the API refuses to
    boot. Rules: src/human-check/play-integrity-verifier.ts.
  */
  // Comma list of application ids: com.eticketsgo.customer, com.eticketsgo.customer.preview.
  PLAY_INTEGRITY_PACKAGE_NAMES: z.string().optional(),
  // Public: the Google Cloud project NUMBER linked in Play Console > App integrity.
  PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER: z.string().trim().optional(),
  // Secret: a service-account JSON key in that project (no IAM role needed, only the API on).
  PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON: z.string().trim().optional(),
  // QA only: accept a sideloaded build (UNRECOGNIZED_VERSION). Refused at boot in PRODUCTION.
  PLAY_INTEGRITY_ALLOW_UNRECOGNIZED_APP: z.enum(['true', 'false']).optional(),
  // Optional comma list of signing-certificate SHA-256 digests (hex with colons, or base64url).
  PLAY_INTEGRITY_CERT_SHA256: z.string().optional(),

  /*
    How "use my current location" turns coordinates into a city. `offline` uses the bundled
    GeoNames dataset (CC BY 4.0): no key, no cost, nothing leaves the server. `none` turns it
    off, and the storefront then says it could not find a city instead of guessing one.
  */
  REVERSE_GEOCODER: z.enum(['offline', 'none']).default('offline'),

  SMS_PROVIDER: z.enum(['log', 'twilio', 'msg91']).default('log'),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  /*
    The Messaging Service every Twilio send goes through. There is no from-number setting: a
    message sent from a bare number asks Twilio for no delivery callbacks, and the Messaging
    Service is where the sender, its carrier registration and the callback URL are configured.
    Checked for shape at boot, because a mistyped SID otherwise surfaces as every SMS failing
    with a provider 404 long after the deploy looked healthy.
  */
  TWILIO_MESSAGING_SERVICE_SID: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z
      .string()
      .trim()
      .regex(
        /^MG[0-9a-fA-F]{32}$/,
        'must be a Twilio Messaging Service SID: "MG" followed by 32 hexadecimal characters',
      )
      .optional(),
  ),
  /*
    Which provider carries an SMS, by the market it is going INTO -- `IN=msg91,US=twilio,CA=twilio`.
    An Indian operator will not deliver a transactional message that was not sent under a
    DLT-registered sender, and Twilio's price into India is not one to pay for ticket volume,
    so this is a requirement rather than a preference.

    Leave it unset and SMS_PROVIDER above is the whole answer, which is what local development
    and single-market deployments want. Set it, and a destination whose market cannot be
    determined is REFUSED rather than sent through whichever provider happened to be default:
    a misrouted message is either undeliverable or expensive, and neither shows up until a
    customer says their ticket never arrived.
  */
  SMS_PROVIDER_BY_MARKET: z.string().optional(),

  // --- WhatsApp (recipient = payload.phone) ---
  WHATSAPP_PROVIDER: z.enum(['log', 'cloud', 'msg91']).default('log'),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  /** Same shape as SMS_PROVIDER_BY_MARKET, e.g. `IN=msg91,US=cloud,CA=cloud`. */
  WHATSAPP_PROVIDER_BY_MARKET: z.string().optional(),

  /*
    -- MSG91 (India SMS + WhatsApp) --------------------------------------------------
    One account key serves both channels. NONE of the template settings have defaults, and
    that is deliberate: an approved template id is a compliance artefact belonging to a DLT
    registration, and a hardcoded one is either wrong or somebody else's. With no template
    configured for a message type the transport refuses that send outright rather than
    guessing, so a missing registration surfaces as a visible FAILED row naming the exact key
    to set -- not as messages the API accepts and the carrier quietly drops.
  */
  MSG91_AUTH_KEY: z.string().optional(),
  MSG91_SENDER_ID: z.string().optional(),
  MSG91_BASE_URL: z.string().optional(),
  MSG91_SMS_PATH: z.string().optional(),
  MSG91_WHATSAPP_PATH: z.string().optional(),
  MSG91_TIMEOUT_MS: z.coerce.number().default(10_000),
  /** `BOOKING_CANCELLED=<dlt_template_id>,...` -- one approved template per message type. */
  MSG91_SMS_TEMPLATE_IDS: z.string().optional(),
  /*
    REMOVED, and refused at boot when set (see assertNotificationConfigConsistency): one shared
    template id for every type, and the whole rendered body as one variable. Neither can match
    a DLT approval. Kept in the schema only so the refusal can name them.
  */
  MSG91_SMS_TEMPLATE_ID: z.string().optional(),
  MSG91_SMS_BODY_VAR: z.string().optional(),
  /** The WhatsApp business number registered with MSG91 (their `integrated_number`). */
  MSG91_WHATSAPP_NUMBER: z.string().optional(),
  /** `BOOKING_CONFIRMED=<approved_template_name>,...` */
  MSG91_WHATSAPP_TEMPLATES: z.string().optional(),
  MSG91_WHATSAPP_TEMPLATE: z.string().optional(),
  MSG91_WHATSAPP_LANGUAGE: z.string().optional(),

  /*
    -- Delivery callbacks (ADR-046) ----------------------------------------------------
    Every one of these endpoints can SUPPRESS a destination, which is a way to stop somebody
    receiving their tickets -- so none of them accepts an event it cannot attribute to the
    provider that claims to have sent it.

    Twilio and Meta publish signing schemes and are verified properly (HMAC-SHA1 over the URL
    plus sorted fields, and HMAC-SHA256 over the raw body). MSG91 publishes none, and SES
    signs through SNS with a certificate-fetch scheme that is worse than useless when
    half-implemented; both therefore authenticate with a secret in the callback URL, which
    authenticates the CALLER and not the body. That is weaker, it is written down as weaker,
    and it is the strongest thing those two providers actually offer a dashboard-registered
    callback.
  */
  /** Meta app secret, for X-Hub-Signature-256 on WhatsApp status callbacks. */
  WHATSAPP_APP_SECRET: z.string().optional(),
  /**
   * The token Meta echoes back when activating the webhook subscription.
   *
   * Without it the subscription cannot be created at all, so the status-callback handler is
   * correct and never called -- Meta simply never starts sending.
   */
  WHATSAPP_VERIFY_TOKEN: z.string().optional(),
  /**
   * The SES configuration set to send under.
   *
   * SES publishes delivery, bounce and complaint events only for messages sent WITH a
   * configuration set that has an event destination. Omit it and the mail goes out, the API
   * returns a message id, and not one callback ever arrives -- silently, with the topic
   * configured and the subscription confirmed.
   */
  SES_CONFIGURATION_SET: z.string().optional(),

  /*
    ── ORGANIZER EMAIL CAMPAIGNS ──────────────────────────────────────────────────────
    OFF by default, everywhere. While off, every campaign route answers "not switched on" and
    the worker sends nothing. The plan entitlements (campaigns.*) still apply on top: this is
    the deployment switch, they are the per-organization answer.

    Marketing mail has its OWN sender and configuration set, so a campaign's bounces and
    complaints are measured apart from ticket mail, and an SES pause on marketing reputation
    cannot stop a ticket. In LOCAL/DEV/QA/UAT an unset pair falls back to the transactional
    ones, and the console says so. In STAGING and PRODUCTION a campaign is refused at send
    time unless both are set (campaign-sending-config.ts). Checked at send time, not at boot, so
    switching campaigns off can never stop the API from starting.
  */
  CAMPAIGNS_ENABLED: z.enum(['true', 'false']).default('false'),
  SES_MARKETING_CONFIGURATION_SET: z.string().optional(),
  MARKETING_EMAIL_FROM: z.string().optional(),
  /** Campaign messages per second, per worker. Conservative by default; SES sandbox is 1/s. */
  CAMPAIGN_SEND_RATE_PER_SECOND: z.coerce.number().int().min(1).max(50).default(5),
  /** Days after a click during which a booking counts as ATTRIBUTED to the campaign. */
  CAMPAIGN_ATTRIBUTION_WINDOW_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  /**
   * The verified DeepTrics business mailing address printed in every campaign footer
   * (anti-spam law asks for one), PER COUNTRY of the entity the footer names: the Indian
   * company for an organizer registered in India, DeepTrics LLC for everyone else
   * (campaignFooterAddress). EVERY environment refuses a campaign whose country has none
   * (POSTAL_ADDRESS_MISSING); there is no placeholder fallback. Never invented.
   */
  MARKETING_POSTAL_ADDRESS_IN: z.string().optional(),
  MARKETING_POSTAL_ADDRESS_US: z.string().optional(),
  /** Old single address. A FALLBACK only, used when the country's own variable is unset. */
  MARKETING_POSTAL_ADDRESS: z.string().optional(),

  /*
    ── OBJECT STORAGE (Cloudflare R2, through the S3 API) ────────────────────────────
    Where posters, organization pictures and uploaded documents live. Unset everywhere means
    `postgres`, which is what every environment runs today and is a perfectly good answer at
    pilot volume - see `object-store.interface.ts` for what makes it stop being one.

    `OBJECT_STORE_DRIVER=r2` is the only switch. Everything else is the account it points at,
    and `assertObjectStoreConsistency` refuses a half-filled set rather than letting the API
    boot and fail on the first upload.
  */
  OBJECT_STORE_DRIVER: z.enum(['postgres', 'r2']).default('postgres'),
  R2_ACCOUNT_ID: z.string().trim().optional(),
  R2_ACCESS_KEY_ID: z.string().trim().optional(),
  R2_SECRET_ACCESS_KEY: z.string().trim().optional(),
  /** Bucket for objects the world may read: posters, logos, cover banners. */
  R2_PUBLIC_BUCKET: z.string().trim().optional(),
  /**
   * Bucket for objects nobody but an admin may read: identity documents.
   *
   * A SECOND bucket, not a prefix, because R2 grants public access per bucket. One bucket
   * would have to be wholly public or wholly private, and an organizer's identity document
   * behind a guessable public URL is the one outcome this must make impossible.
   */
  R2_PRIVATE_BUCKET: z.string().trim().optional(),
  /**
   * Where a browser fetches public objects, e.g. `https://assets.eticketsgo.com`.
   *
   * Optional on purpose. Without it the API serves the bytes itself, which is correct and
   * merely slower; with it the API stops proxying images. Requiring it would mean no R2 until
   * a custom domain exists, and getting the bytes out of the database is the urgent half.
   */
  R2_PUBLIC_BASE_URL: z.string().trim().url().optional(),
  /**
   * The markets this deployment deliberately sends notifications into, e.g. `IN,US,CA`.
   *
   * Separate from the provider routing tables, which say WHO carries a message and cannot
   * say whether we are launched somewhere. Readiness demanded MSG91 templates for a Canada
   * nobody had opened, and marked the whole platform not-ready for it -- a report that
   * cannot tell a blocker from an unopened market is a report people learn to ignore.
   *
   * Unset keeps the three markets readiness already covered, so adding the key changes
   * nothing by itself. An explicitly empty value means no market is open, which a
   * pre-launch environment needs to be able to say.
   */
  NOTIFICATION_MARKETS: z.string().optional(),
  /**
   * Which provider template carries which notification, per locale.
   *
   * `provider:channel:TYPE:locale[:category]=externalId`, comma-separated. Supersedes
   * MSG91_SMS_TEMPLATE_IDS and MSG91_WHATSAPP_TEMPLATES, which still work and are read at
   * lower priority as wildcard-locale entries.
   *
   * No id appears in this repository and none ever should: a template id is granted by a
   * regulator or a vendor and can be revoked by them.
   */
  NOTIFICATION_TEMPLATE_BINDINGS: z.string().optional(),
  /** Fallback language code for a WhatsApp template bound at `*`. */
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().optional(),
  /**
   * India DLT registration facts, recorded so readiness can say DLT_NOT_CONFIGURED rather
   * than a generic MISSING.
   *
   * Held as configuration and never as code constants: a Principal Entity id is issued by a
   * telecom operator and is specific to a legal entity, so compiling one in would be both
   * wrong for anybody else and a deploy every time it changes. Nothing here is validated
   * against a telecom system -- this platform records what it was told.
   */
  DLT_PRINCIPAL_ENTITY_ID: z.string().optional(),
  /** The registered sender header. Must match MSG91_SENDER_ID; startup checks that it does. */
  DLT_SENDER_HEADER: z.string().optional(),
  /*
    One pair per registered India SMS template (notifications/templates/dlt-sms-templates.ts
    names these keys): MSG91's own template id, and the 19-digit DLT Content Template ID. A
    kind with either missing is refused by the MSG91 transport rather than guessed. No
    defaults, and none ever: an approval belongs to one entity and can be withdrawn.
  */
  MSG91_SMS_TEMPLATE_OTP: z.string().trim().optional(),
  DLT_TEMPLATE_ID_OTP: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_BOOKING_CONFIRMED: z.string().trim().optional(),
  DLT_TEMPLATE_ID_BOOKING_CONFIRMED: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_BOOKING_CANCELLED: z.string().trim().optional(),
  DLT_TEMPLATE_ID_BOOKING_CANCELLED: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_REFUND_COMPLETED: z.string().trim().optional(),
  DLT_TEMPLATE_ID_REFUND_COMPLETED: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_SHOW_CANCELLED: z.string().trim().optional(),
  DLT_TEMPLATE_ID_SHOW_CANCELLED: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_PASSWORD_RESET: z.string().trim().optional(),
  DLT_TEMPLATE_ID_PASSWORD_RESET: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_PASSWORD_CHANGE: z.string().trim().optional(),
  DLT_TEMPLATE_ID_PASSWORD_CHANGE: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_PASSWORD_UPDATE: z.string().trim().optional(),
  DLT_TEMPLATE_ID_PASSWORD_UPDATE: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_PAYMENT_PENDING: z.string().trim().optional(),
  DLT_TEMPLATE_ID_PAYMENT_PENDING: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_EVENT_REMINDER: z.string().trim().optional(),
  DLT_TEMPLATE_ID_EVENT_REMINDER: z.string().trim().optional(),
  /*
    Replacement show-cancelled wording (DLT_SMS_REPLACEMENTS), one pair per reader. Unset, the
    registered SHOW_CANCELLED template above stays in use for online buyers and a cash buyer
    gets no SMS. Each pair takes effect only when its DLT id is set.
  */
  MSG91_SMS_TEMPLATE_SHOW_CANCELLED_ONLINE: z.string().trim().optional(),
  DLT_TEMPLATE_ID_SHOW_CANCELLED_ONLINE: z.string().trim().optional(),
  MSG91_SMS_TEMPLATE_SHOW_CANCELLED_CASH: z.string().trim().optional(),
  DLT_TEMPLATE_ID_SHOW_CANCELLED_CASH: z.string().trim().optional(),
  /** Random path secret embedded in the MSG91 delivery-report URL. */
  MSG91_WEBHOOK_SECRET: z.string().optional(),
  /*
    QA safety guard for MSG91 (India). Outside APP_ENV=PRODUCTION, MSG91 sends ONLY to the
    E.164 numbers listed here (comma-separated, e.g. `+919812345678`); every other number is
    handled exactly as log mode (nothing is sent). Empty or unset outside PRODUCTION means
    MSG91 sends to nobody. Ignored in PRODUCTION.
  */
  SMS_TEST_RECIPIENT_ALLOWLIST: z.string().optional(),
  /*
    Whether WhatsApp needs an affirmative opt-in before it may carry a TRANSACTIONAL message.

    A different question from marketing consent, and kept separate from it: somebody who
    opted out of offers has not asked to stop receiving their tickets. OFF by default, and
    that default matters -- turning it on before the opt-in has been COLLECTED would stop
    every existing customer's WhatsApp overnight, because absence of a consent record
    correctly means no, and applying that retroactively to people who were never asked is not
    compliance, it is an outage.

    When on, a missing opt-in removes the WhatsApp channel and nothing else. Email and push
    are untouched, and the notification still goes.
  */
  WHATSAPP_TRANSACTIONAL_OPT_IN_REQUIRED: z.string().optional(),
  /*
    Transactional SMS in India, one notification type at a time (comma list). EMPTY by
    default: no type sends an SMS until it is named here. Eligible names: BOOKING_CONFIRMED,
    BOOKING_CANCELLED, PASSWORD_CHANGED, EVENT_REMINDER. Only an account with a VERIFIED Indian
    number gets it (and +1, only if SMS_TRANSACTIONAL_MARKETS says so). Sign-in codes do not read this. Set it on
    the api AND the worker (the worker composes reminders and delivers every row).
  */
  SMS_TRANSACTIONAL_TYPES: z.string().optional(),
  /*
    Which countries' numbers SMS_TRANSACTIONAL_TYPES may text (comma list). Default IN. US and
    CA go through the existing Twilio route with the type's rendered text (no DLT). A +1 number
    may be either, so it is texted only when BOTH US and CA are named. Keep +1 off until the
    Twilio sender is certified. Set it on the api AND the worker, like the types list.
  */
  SMS_TRANSACTIONAL_MARKETS: z.string().optional(),
  /*
    Show reminders. OFF by default, and that default is the point: turning this on starts
    messaging every ticket holder on the platform about every future show. That is a product
    launch -- somebody has to have decided the copy is right and the volume is wanted -- not
    a deployment.
  */
  NOTIFICATION_REMINDERS_ENABLED: z.string().optional(),
  /*
    How far ahead to remind, in hours. A cinema chain reminding people the evening before and
    a festival reminding them a week before are both reasonable, and neither should be a
    deploy. One wave only: additional timings are a decision about how often it is acceptable
    to message somebody.
  */
  NOTIFICATION_REMINDER_LEAD_HOURS: z.coerce.number().default(24),
  /*
    Retention and feedback, phase 1. Every switch is OFF unless set to exactly "true".
      FEEDBACK_REQUESTS_ENABLED            the worker emails "How was it?" after events.
      ORGANIZER_FEEDBACK_VIEW_ENABLED      organizers see ratings and anonymous comments.
      ORGANIZER_PLATFORM_FEEDBACK_ENABLED  organizers are asked how ETicketsGo is working.
    The two numbers bound WHEN a request goes: this many hours after the event's last show, and
    never for a show that ended longer ago than the second (so switching it on does not email
    about every event that ever finished).
  */
  FEEDBACK_REQUESTS_ENABLED: z.string().optional(),
  /** The worker emails each organization's owners and managers yesterday's sales. Exactly "true" turns it on. */
  ORGANIZER_DAILY_SALES_SUMMARY_ENABLED: z.string().optional(),
  /** "Tell your followers" push announcements. Exactly "true" turns them on; unset is off. */
  FOLLOWER_PUSH_ANNOUNCEMENTS_ENABLED: z.string().optional(),
  ORGANIZER_FEEDBACK_VIEW_ENABLED: z.string().optional(),
  ORGANIZER_PLATFORM_FEEDBACK_ENABLED: z.string().optional(),
  /*
    Phase 2, also OFF unless exactly "true".
      EXIT_FEEDBACK_ENABLED       optional "why?" when somebody deletes their account (and the
                                  customer website's delete-account page), and when an organizer
                                  cancels, deletes or pauses an event. Stored as Feedback.
      ADMIN_DIRECT_EMAIL_ENABLED  administrators may email one customer or organizer a personal
                                  message from the console (SUPPORT_MANAGE + fresh MFA, capped).
  */
  EXIT_FEEDBACK_ENABLED: z.string().optional(),
  ADMIN_DIRECT_EMAIL_ENABLED: z.string().optional(),
  FEEDBACK_REQUEST_DELAY_HOURS: z.coerce.number().positive().optional(),
  FEEDBACK_REQUEST_MAX_AGE_HOURS: z.coerce.number().positive().optional(),
  /**
   * Random path secret in the SNS subscription endpoint for SES events.
   *
   * Defence in depth, not the authority: since ADR-050 the SNS cryptographic signature is
   * what actually authenticates an event. This is the cheap first filter in front of it.
   */
  SES_WEBHOOK_SECRET: z.string().optional(),
  /**
   * The SNS topic ARN(s) SES events may arrive from, comma-separated.
   *
   * A valid SNS signature proves Amazon sent a message, not that it came from THIS environment's
   * topic; anybody can publish signed messages from a topic of their own. When set, a message
   * from any other topic is refused. Optional so an environment whose ARN has not been looked up
   * yet still boots — a deployed environment that receives SES events logs a warning instead.
   */
  SES_SNS_TOPIC_ARNS: z.string().optional(),
  /*
    The PUBLIC base URL of this API, which is part of what Twilio signs.

    Not inferable: behind a load balancer Express reconstructs the internal host, and the
    signature then never matches -- an entire provider's callbacks silently rejected, with a
    401 that looks exactly like an attack. Same reasoning as SQUARE_WEBHOOK_URL above.
  */
  PUBLIC_API_URL: z.string().optional(),

  // --- Push (recipient = payload.pushToken / payload.pushTokens) ---
  /*
    `expo` is the transport that matches what the MOBILE APP registers.

    `expo-notifications`' `getExpoPushTokenAsync` issues `ExponentPushToken[...]`, and every
    row in `UserDevice` is one. FCM cannot deliver to those, so with PUSH_PROVIDER=fcm the
    app's own devices were unreachable — registration succeeded and nothing ever arrived.

    Choose `fcm` only if the app is changed to register native FCM tokens instead.
  */
  PUSH_PROVIDER: z.enum(['log', 'fcm', 'expo']).default('log'),
  /*
    Whether POST /users/me/devices accepts a native APNs device token (`provider: 'apns'`),
    from the native iOS app. OFF by default: no APNs transport exists yet (it needs an APNs
    auth key from a paid Apple Developer team), so a token stored now could never be used, and
    collecting what cannot be used is not a thing to do by default. When on, the token is
    stored and owned like any other; it is still never handed to a transport until one that
    speaks APNs is added (see PushChannel.withRegisteredDevices). Read by GET /capabilities
    (`apnsRegistration`) so the app knows before it asks for permission.
  */
  PUSH_APNS_REGISTRATION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // Expo (PUSH_PROVIDER=expo). NO credential is required for ordinary sends — the device
  // token itself authorises delivery. This is only needed once "enhanced security for push
  // notifications" is enabled in the Expo dashboard.
  EXPO_ACCESS_TOKEN: z.string().optional(),
  FCM_PROJECT_ID: z.string().optional(),
  FCM_CLIENT_EMAIL: z.string().optional(),
  FCM_PRIVATE_KEY: z.string().optional(),

  // --- AI & Growth (v2.0). Disabled by default: features fall back to deterministic
  //     insights until a real provider is wired. No provider response is ever faked. ---
  AI_PROVIDER: z.enum(['disabled', 'openai', 'anthropic']).default('disabled'),
  AI_MODEL: z.string().optional(),
  AI_API_KEY: z.string().optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(8000),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
  // Rough cost estimate per 1K tokens (minor units) for the ops-console cost figure.
  AI_COST_PER_1K_MINOR: z.coerce.number().int().min(0).default(0),

  // --- Browser Web Push (v1.4). Self-hosted VAPID, no third party. The delivery
  //     transport is a placeholder ('log') until a VAPID transport is wired; the
  //     keys below are optional and only exposed as non-secret public key. ---
  WEBPUSH_PROVIDER: z.enum(['log', 'vapid']).default('log'),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
});

export type AppConfig = z.infer<typeof envSchema>;

// Shared shipped-placeholder pattern (mirrors the payments credential validator) so
// the auth/QR/webhook secrets get the same fail-closed treatment the payment layer
// already applies to gateway keys.
const PLACEHOLDER_SECRET =
  /(replace_me|replace-me|replace_from|changeme|change[_-]?me|your_|xxxx|placeholder|CHANGE_ME)/i;
const MIN_SECRET_LEN = 24;

/**
 * Extra fail-closed checks that only apply to real deployments (NODE_ENV=production or
 * APP_ENV in STAGING/PRODUCTION). Boots MUST NOT succeed with a shipped placeholder /
 * weak core signing secret, and CORS must be explicitly configured. Lower environments
 * (LOCAL/DEV/QA/UAT, dev/test) are unaffected so mock/dev/e2e boot unchanged.
 */
function assertProductionHardening(cfg: AppConfig): void {
  const isProdLike =
    cfg.NODE_ENV === 'production' || ['STAGING', 'PRODUCTION'].includes(cfg.APP_ENV);
  if (!isProdLike) return;

  const errors: string[] = [];
  const secrets: Record<string, string | undefined> = {
    JWT_ACCESS_SECRET: cfg.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: cfg.JWT_REFRESH_SECRET,
    QR_SIGNING_SECRET: cfg.QR_SIGNING_SECRET,
    PAYMENT_WEBHOOK_SECRET: cfg.PAYMENT_WEBHOOK_SECRET,
    // Only enforced when explicitly set (optional; falls back to QR_SIGNING_SECRET).
    MANIFEST_SIGNING_SECRET: cfg.MANIFEST_SIGNING_SECRET,
    // Only enforced when explicitly set (optional; derived from JWT_ACCESS_SECRET otherwise).
    UNSUBSCRIBE_SIGNING_SECRET: cfg.UNSUBSCRIBE_SIGNING_SECRET,
  };
  for (const [name, value] of Object.entries(secrets)) {
    if (value === undefined) continue;
    if (PLACEHOLDER_SECRET.test(value)) {
      errors.push(`  - ${name}: looks like a shipped placeholder — set a real secret.`);
    } else if (value.length < MIN_SECRET_LEN) {
      errors.push(`  - ${name}: too short (< ${MIN_SECRET_LEN} chars) for production.`);
    }
  }
  if (!process.env.CORS_ORIGINS || cfg.CORS_ORIGINS.includes('localhost')) {
    errors.push('  - CORS_ORIGINS: must be set to the real frontend origin(s) in production.');
  }
  if (errors.length) {
    throw new Error(`Insecure production configuration:\n${errors.join('\n')}`);
  }
}

/**
 * STAGING and PRODUCTION must not run the back office on a password alone.
 *
 * ── THE FAILURE THIS CLOSES ────────────────────────────────────────────────────────
 * `MFA_ENCRYPTION_KEY` is both the key for authenticator secrets and the switch that arms admin
 * MFA. Unset, MfaService only WARNS and every administrator signs in with a password - which is
 * right while the feature is being rolled out, and was the state any production could silently
 * be left in by a forgotten variable. Nothing looked wrong: the API was healthy and the log line
 * that said "MFA is NOT enforced" scrolled past at boot.
 *
 * ── WHY APP_ENV AND NOT NODE_ENV ───────────────────────────────────────────────────
 * QA and UAT run NODE_ENV=production, and the deliverability guard below explains why keying a
 * "real customers" rule on NODE_ENV is the wrong condition. Lower environments keep the dormant
 * mode, which is how a new environment is brought up before its key is chosen.
 *
 * MfaService's own boot check (refuse when authenticators exist but the key does not) still
 * applies everywhere outside LOCAL/DEV; this is the stricter rule for the two real tiers.
 */
function assertAdminMfaArmed(cfg: AppConfig): void {
  if (!['STAGING', 'PRODUCTION'].includes(cfg.APP_ENV)) return;
  if ((cfg.MFA_ENCRYPTION_KEY ?? '').trim()) return;
  /*
    MFA_ENROLLMENT=deferred is the one exception, and it is safe to boot without the key for a
    reason that does not depend on anybody reading a log: with no key, MfaGuard refuses every
    @RequiresRecentMfa route (MFA_NOT_CONFIGURED) and MfaService cannot store a secret at all.
    So the back office runs on a password for the ordinary work, which is what the owner chose,
    and the money and configuration actions are blocked rather than open. MfaService logs that
    at boot. Still refused: authenticators that exist without the key (MfaService.onModuleInit).
  */
  if (cfg.MFA_ENROLLMENT === 'deferred') return;
  throw new Error(
    `Admin sign-in is not protected in this environment:\n` +
      `  - MFA_ENCRYPTION_KEY is not set, so administrators could sign in with a password only. ` +
      `APP_ENV=${cfg.APP_ENV} requires it. Generate one with: openssl rand -base64 32 ` +
      `(keep it in the secret store: losing it voids every enrolled authenticator). ` +
      `Or set MFA_ENROLLMENT=deferred to boot with sensitive admin actions blocked until it is set.`,
  );
}

/**
 * A production that cannot deliver a ticket must not start.
 *
 * ── THE FAILURE THIS EXISTS TO PREVENT ─────────────────────────────────────────────
 * `EMAIL_PROVIDER` defaults to `log`, which writes the message to the service log and
 * sends nothing. That default is right everywhere else — a developer should not need an
 * API key to run the app — and catastrophic in production, because the platform boots
 * clean, reports healthy, takes the money, and the customer never receives their ticket.
 * Nothing in the system looks wrong; the log even records a cheerful line saying the email
 * was sent. It is the worst shape a defect can take: invisible to every check we have, and
 * visible only to the customer who paid.
 *
 * So delivery is treated exactly like a payment credential — refused at boot rather than
 * discovered at the first sale. A service that will not start is recoverable in minutes; a
 * week of silently undelivered tickets is not.
 *
 * Deliberately NOT enforced here: whether the sending domain is verified, and whether an
 * SES account is out of the sandbox. Neither can be read from this process, and a check
 * that guessed would be worse than none. Those steps live in docs/go-live/DELIVERY.md.
 */
function assertDeliverabilityHardening(cfg: AppConfig): void {
  /*
    Keyed on APP_ENV alone, NOT on NODE_ENV.

    QA and UAT both run with NODE_ENV=production — they build and serve production bundles,
    which is the point of them. Reusing the `isProdLike` test that the security guards use
    would therefore have refused to boot QA and UAT for having a log mail transport, which
    is exactly what they are supposed to have: their bookings are test bookings, and real
    mail to real inboxes is the failure there, not the fix.

    This is the same mistake the secret-store rule made and had corrected: it keyed on an
    environment NAME rather than on the condition that actually matters. Here the condition
    is "are real customers being served", and only APP_ENV knows that.
  */
  if (!['STAGING', 'PRODUCTION'].includes(cfg.APP_ENV)) return;
  // One legitimate exception: bringing an environment up to run migrations or a smoke
  // check before the mail provider exists. It has to be typed out on purpose, and its
  // name says what it is giving up.
  if (cfg.ALLOW_UNDELIVERABLE_NOTIFICATIONS === 'true') return;

  const errors: string[] = [];
  if (cfg.EMAIL_PROVIDER === 'log') {
    errors.push(
      '  - EMAIL_PROVIDER=log writes to the service log and SENDS NOTHING. Customers would ' +
        'be charged and never receive a ticket. Set EMAIL_PROVIDER=sendgrid or ses.',
    );
  } else if (!cfg.EMAIL_FROM) {
    errors.push(`  - EMAIL_FROM is required when EMAIL_PROVIDER=${cfg.EMAIL_PROVIDER}.`);
  }

  /*
    SMS in log mode sends nothing, and phone sign-in rests on it: every code requested would
    vanish, and nobody signing in by phone could get in. The log transport no longer prints a
    body anywhere but LOCAL/DEV, so a production in log mode would not leak the codes -- it
    would silently lock people out, which is the same failure as the mail rule above wearing a
    different channel. Checked per ENABLED market, because a market routed to log is exactly as
    undeliverable as a whole platform in log mode.
  */
  const smsRoutes = parseMarketProviderMap(cfg.SMS_PROVIDER_BY_MARKET);
  if (cfg.SMS_ENABLED === 'false') {
    // Declared off on purpose: nothing to check here, and the email rule above still applies.
  } else if (Object.keys(smsRoutes).length === 0) {
    if (cfg.SMS_PROVIDER === 'log') {
      errors.push(
        '  - SMS_PROVIDER=log SENDS NO TEXT MESSAGES: phone sign-in codes would never arrive. ' +
          'Route SMS to a real provider, e.g. SMS_PROVIDER_BY_MARKET=IN=msg91,US=twilio,CA=twilio.',
      );
    } else {
      /*
        A real provider with no market table routes EVERY destination through that one
        provider: routing only refuses an unknown or unsupported market once a table exists
        (`routeNotificationProvider`). That is "text anywhere on Earth at whatever it costs",
        which is what an SMS-pumping attack needs, and Indian operators drop non-DLT traffic
        from a foreign provider anyway. The sign-in code path checks destinations itself
        (auth/otp-destination.ts), but booking texts do not, so the table is required here.
      */
      errors.push(
        `  - SMS_PROVIDER=${cfg.SMS_PROVIDER} with no SMS_PROVIDER_BY_MARKET would send text ` +
          'messages to ANY country through one provider. Name the markets explicitly, e.g. ' +
          'SMS_PROVIDER_BY_MARKET=IN=msg91,US=twilio,CA=twilio.',
      );
    }
  } else {
    const logged = parseEnabledMarkets(cfg.NOTIFICATION_MARKETS).filter(
      (m) => smsRoutes[m] === 'log',
    );
    if (logged.length > 0) {
      errors.push(
        `  - SMS_PROVIDER_BY_MARKET routes ${logged.join(', ')} to log, which SENDS NO TEXT ` +
          'MESSAGES: phone sign-in codes for those numbers would never arrive.',
      );
    }
  }

  if (errors.length) {
    throw new Error(
      `Notifications cannot be delivered in this environment:\n${errors.join('\n')}\n` +
        `  To run without text messages on purpose, set SMS_ENABLED=false (email stays guarded).
` +
        `  Set ALLOW_UNDELIVERABLE_NOTIFICATIONS=true only to boot deliberately without ` +
        `mail or text messages (migrations, smoke checks) — never to serve customers.`,
    );
  }
}

/**
 * SES mode in a live environment must be able to send AND hear back, with its own key (R4).
 *
 * The deliverability guard above only asks whether a real provider is chosen. SES can be
 * chosen and still be wrong in ways nothing reports:
 *   - no configuration set: mail goes out and no delivery, bounce or complaint event ever
 *     comes back, so a bounced address is mailed forever;
 *   - no dedicated key: the send falls back to the shared AWS key, which also reads the payment
 *     secrets (or, with no key at all, to whatever the default chain finds);
 *   - no topic allowlist or webhook secret: SES events are taken from any signed SNS topic;
 *   - another environment's configuration set or topic: production's bounces land in QA, or
 *     QA's in production.
 *
 * Checked whenever EMAIL_PROVIDER=ses in STAGING/PRODUCTION, and deliberately NOT skipped by
 * ALLOW_UNDELIVERABLE_NOTIFICATIONS: that switch is for booting with mail OFF (log), and a
 * deployment that has chosen SES is no longer doing that. Production on log is unaffected.
 *
 * A half-set SES key pair is refused in every environment: it is always a mistake.
 */
function assertSesProductionReadiness(cfg: AppConfig): void {
  const keyId = cfg.SES_AWS_ACCESS_KEY_ID?.trim();
  const secret = cfg.SES_AWS_SECRET_ACCESS_KEY?.trim();
  if (Boolean(keyId) !== Boolean(secret)) {
    throw new Error(
      'SES_AWS_ACCESS_KEY_ID and SES_AWS_SECRET_ACCESS_KEY must be set together (or neither).',
    );
  }
  if (cfg.EMAIL_PROVIDER !== 'ses' || !['STAGING', 'PRODUCTION'].includes(cfg.APP_ENV)) return;

  const errors: string[] = [];
  if (!cfg.AWS_REGION?.trim()) errors.push('  - AWS_REGION is not set (the SES region).');
  const from = cfg.EMAIL_FROM?.trim() ?? '';
  if (!from) {
    errors.push('  - EMAIL_FROM is not set.');
  } else if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(from)) {
    // The IAM policy pins ses:FromAddress to one address; a display name or typo would make
    // every send AccessDenied, which is only found at the first purchase.
    errors.push('  - EMAIL_FROM must be a bare address such as tickets@eticketsgo.com.');
  }
  if (!cfg.SES_CONFIGURATION_SET?.trim()) {
    errors.push(
      '  - SES_CONFIGURATION_SET is not set: no delivery, bounce or complaint event would ever arrive.',
    );
  }
  if (!keyId) {
    errors.push(
      '  - SES_AWS_ACCESS_KEY_ID / SES_AWS_SECRET_ACCESS_KEY are not set. Email here is sent ' +
        'only with the SES-only key, never the shared AWS key that reads payment secrets.',
    );
  } else if (keyId === cfg.AWS_ACCESS_KEY_ID?.trim()) {
    errors.push(
      '  - SES_AWS_ACCESS_KEY_ID is the same key as AWS_ACCESS_KEY_ID. The SES key must be a ' +
        'separate IAM user that cannot read payment secrets.',
    );
  }
  const topics = (cfg.SES_SNS_TOPIC_ARNS ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (topics.length === 0) {
    errors.push('  - SES_SNS_TOPIC_ARNS is not set: SES events would be taken from any SNS topic.');
  }
  for (const arn of topics) {
    if (!/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]+$/.test(arn)) {
      errors.push(`  - SES_SNS_TOPIC_ARNS has an entry that is not an SNS topic ARN: ${arn}`);
    }
  }
  if ((cfg.SES_WEBHOOK_SECRET?.trim().length ?? 0) < 32) {
    errors.push('  - SES_WEBHOOK_SECRET must be set, 32 characters or more.');
  }

  /*
    Isolation by name. Our resources carry their environment in the name (eticketsgo-qa,
    eticketsgo-ses-events-qa), and the first PRODUCTION audit found exactly this: production
    pointed at QA's configuration set and topic. A name that says another environment is refused.
  */
  const foreign = ['qa', 'uat', 'dev', 'test', 'local', 'staging'].filter(
    (env) => env !== cfg.APP_ENV.toLowerCase(),
  );
  const namesOtherEnv = (name: string) =>
    name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((part) => foreign.includes(part));
  const configSet = cfg.SES_CONFIGURATION_SET?.trim() ?? '';
  if (configSet && namesOtherEnv(configSet)) {
    errors.push(`  - SES_CONFIGURATION_SET=${configSet} names another environment.`);
  }
  for (const arn of topics) {
    const topicName = arn.split(':').pop() ?? '';
    if (namesOtherEnv(topicName)) {
      errors.push(`  - SES_SNS_TOPIC_ARNS names another environment's topic: ${topicName}`);
    }
  }

  if (errors.length) {
    throw new Error(
      `EMAIL_PROVIDER=ses is not ready in APP_ENV=${cfg.APP_ENV}:\n${errors.join('\n')}\n` +
        '  Keep EMAIL_PROVIDER=log until every item is set. ALLOW_UNDELIVERABLE_NOTIFICATIONS ' +
        'does not skip this check.',
    );
  }
}

/**
 * Offline check-in cannot be switched on where real doors are run unless the revocation window
 * is set on purpose and short enough (H5).
 *
 * A door phone that is offline cannot hear that it was suspended or revoked; it stops only
 * when its saved ticket list expires. So the window is a security setting, not a tuning knob,
 * and there is deliberately no override: a production that wants offline check-in states how
 * long a lost phone may keep working, within the allowed maximum, or does not boot.
 */
function assertOfflineCheckinWindow(cfg: AppConfig): void {
  const errors = offlineWindowContradictions(cfg);
  if (errors.length) {
    throw new Error(`Offline check-in is not safe to enable here:\n${errors.join('\n')}`);
  }
}

/**
 * Razorpay test/live isolation (enforced in EVERY environment — mixing is dangerous
 * anywhere). The declared RAZORPAY_MODE must match the key prefix, and the webhook
 * secret must be distinct from the API key secret.
 */
function assertRazorpayConsistency(cfg: AppConfig): void {
  const keyId = cfg.RAZORPAY_KEY_ID;
  if (!keyId) return; // Razorpay not configured — the adapter fails fast if selected.
  const errors: string[] = [];
  const isTestKey = keyId.startsWith('rzp_test_');
  const isLiveKey = keyId.startsWith('rzp_live_');
  if (isTestKey && cfg.RAZORPAY_MODE !== 'test') {
    errors.push('  - RAZORPAY_MODE=live but RAZORPAY_KEY_ID is a test key (rzp_test_).');
  }
  if (isLiveKey && cfg.RAZORPAY_MODE !== 'live') {
    errors.push('  - RAZORPAY_MODE=test but RAZORPAY_KEY_ID is a live key (rzp_live_).');
  }
  if (
    cfg.RAZORPAY_KEY_SECRET &&
    cfg.RAZORPAY_WEBHOOK_SECRET &&
    cfg.RAZORPAY_KEY_SECRET === cfg.RAZORPAY_WEBHOOK_SECRET
  ) {
    errors.push('  - RAZORPAY_WEBHOOK_SECRET must be DISTINCT from RAZORPAY_KEY_SECRET.');
  }
  if (errors.length) {
    throw new Error(`Invalid Razorpay configuration:\n${errors.join('\n')}`);
  }
}

/** Classify a gateway credential from its issuer-assigned prefix. */
function classifyKey(value: string | undefined, testPrefix: string, livePrefix: string) {
  if (!value) return 'absent' as const;
  if (value.startsWith(livePrefix)) return 'live' as const;
  if (value.startsWith(testPrefix)) return 'test' as const;
  return 'unknown' as const; // e.g. a secret-manager reference, resolved after boot.
}

/**
 * Environment ↔ payment-credential agreement for the ENV-VAR binding path (the direct
 * `STRIPE_SECRET_KEY` / `RAZORPAY_KEY_ID` route used by the single-provider adapters).
 *
 * The DB-backed factory path already enforces this per merchant config
 * (`credential-validator.ts`, `payment-config.validator.ts`), but nothing stopped a
 * *deployment* from booting PRODUCTION with sandbox keys — silently taking orders that never
 * collect money — or from pointing QA/UAT at live keys and charging real cards during testing.
 * Both directions are fail-closed here, at boot, before the app serves anything:
 *
 *   PRODUCTION  → test keys are REJECTED, always (no override).
 *   STAGING     → test keys are allowed (sandbox rehearsal) — mode agreement still applies.
 *   LOCAL/DEV/QA/UAT → live keys are REJECTED unless PAYMENT_ALLOW_LIVE_KEYS_LOWER_ENV=true,
 *                      the same explicit, controlled override the provider factory honours.
 *
 * Keys whose prefix we cannot classify (secret-manager references resolved later) are left to
 * the factory's runtime validation — this check never guesses.
 */
/**
 * `PAYMENTS_ACTIVATION_PENDING` means what it says, or it is refused.
 *
 * The flag exists so a storefront can be live before its gateway is. It must not become a way to
 * turn off a gateway that works: with credentials present, "pending" is not true, and a
 * deployment that believed it was taking payments would silently be refusing them all.
 *
 * It is also meaningless on the simulated gateway, which is always available, so that is refused
 * too rather than quietly ignored.
 */
function assertPaymentActivationPending(cfg: AppConfig): void {
  if (cfg.PAYMENTS_ACTIVATION_PENDING !== 'true') return;

  const errors: string[] = [];
  const configured = [
    ['RAZORPAY_KEY_ID', cfg.RAZORPAY_KEY_ID],
    ['STRIPE_SECRET_KEY', cfg.STRIPE_SECRET_KEY],
  ].filter(([, v]) => Boolean(v));

  if (configured.length > 0) {
    errors.push(
      `  - PAYMENTS_ACTIVATION_PENDING=true but ${configured
        .map(([n]) => n)
        .join(' and ')} is set — payments cannot be "pending activation" while a credential is ` +
        'present. Remove the credential, or remove the flag.',
    );
  }
  if (cfg.PAYMENT_PROVIDER_NAME === 'mock') {
    errors.push(
      '  - PAYMENTS_ACTIVATION_PENDING=true has no meaning with PAYMENT_PROVIDER_NAME=mock (the ' +
        'simulated gateway is always available). Name the gateway you are waiting on.',
    );
  }

  if (errors.length) {
    throw new Error(`Payment activation state is contradictory:\n${errors.join('\n')}`);
  }
}

/**
 * Organizer billing cannot be switched on by accident.
 *
 * Follows the payment-environment rules (payments/configuration/payment-environment.ts): the
 * test double is refused where real money could be expected, and the fail-closed environments
 * (STAGING, PRODUCTION) stay closed: the real providers (BILLING_PROVIDER=providers) run on TEST
 * keys in LOCAL, DEV and QA only. STAGING stays closed. PRODUCTION opens only behind
 * BILLING_LIVE_ENABLED=true, for the markets in BILLING_LIVE_MARKETS, each with its own LIVE
 * billing credentials (never the ticket keys). Anything else stops the boot with a plain reason
 * instead of opening a checkout.
 *
 * Only variable NAMES appear in the messages, never a value.
 */
export function billingConfigurationErrors(
  cfg: {
    APP_ENV: string;
    BILLING_ENABLED: string;
    BILLING_PROVIDER: string;
  } & Partial<Record<string, string | number | boolean | undefined>>,
): string[] {
  const errors: string[] = [];
  const env = cfg.APP_ENV;
  const enabled = cfg.BILLING_ENABLED === 'true';
  const testDoubleEnv = ['LOCAL', 'DEV', 'QA'].includes(env);
  if (cfg.BILLING_PROVIDER === 'mock' && !testDoubleEnv) {
    errors.push(
      `  - BILLING_PROVIDER=mock is a test double and is refused in ${env}. Use BILLING_PROVIDER=disabled.`,
    );
  }
  if (enabled && cfg.BILLING_PROVIDER === 'disabled') {
    errors.push(
      '  - BILLING_ENABLED=true but BILLING_PROVIDER=disabled: nothing could take a payment. ' +
        'Name a provider, or leave billing off.',
    );
  }
  const liveEnabled = cfg.BILLING_LIVE_ENABLED === 'true';
  const liveMarkets = parseBillingLiveMarkets(cfg.BILLING_LIVE_MARKETS);
  const production = env === 'PRODUCTION';
  const has = (name: string) => {
    const v = cfg[name];
    return typeof v === 'string' && v.trim() !== '';
  };
  const value = (name: string, fallback?: string): string =>
    String((has(name) ? cfg[name] : fallback && has(fallback) ? cfg[fallback] : '') ?? '').trim();

  if (!production) {
    if (liveEnabled) {
      errors.push(
        `  - BILLING_LIVE_ENABLED=true is refused in ${env}: live billing runs in PRODUCTION only.`,
      );
    }
    if (liveMarkets.length > 0) {
      errors.push(
        `  - BILLING_LIVE_MARKETS is refused in ${env}: live billing runs in PRODUCTION only. ` +
          'Leave it empty.',
      );
    }
  }
  if (enabled && env === 'STAGING') {
    errors.push(
      `  - BILLING_ENABLED=true is refused in ${env}: no real billing provider configuration is ` +
        'approved here yet. Leave billing off until the owner approves one.',
    );
  }
  if (enabled && production && !liveEnabled) {
    errors.push(
      '  - BILLING_ENABLED=true is refused in PRODUCTION without BILLING_LIVE_ENABLED=true ' +
        '(the live billing master switch). Leave billing off until the owner approves it.',
    );
  }
  if (production && liveEnabled) {
    if (cfg.BILLING_PROVIDER !== 'providers') {
      errors.push(
        '  - BILLING_LIVE_ENABLED=true needs BILLING_PROVIDER=providers: nothing else can take a ' +
          'live payment.',
      );
    }
    if (liveMarkets.length === 0) {
      errors.push(
        '  - BILLING_LIVE_ENABLED=true but BILLING_LIVE_MARKETS lists no market. List US, IN ' +
          'or both.',
      );
    }
    for (const m of liveMarkets) {
      if (!(BILLING_LIVE_MARKET_CODES as readonly string[]).includes(m)) {
        errors.push(
          `  - BILLING_LIVE_MARKETS names ${m.replace(/[^A-Z0-9_-]/g, '?').slice(0, 8)}: only ` +
            `${BILLING_LIVE_MARKET_CODES.join(' and ')} have a billing provider.`,
        );
      }
    }
    // Live billing reads its own credentials directly: no ticket-key fallback, no _REF.
    for (const name of [
      'STRIPE_BILLING_SECRET_KEY',
      'STRIPE_BILLING_WEBHOOK_SECRET',
      'RAZORPAY_BILLING_KEY_SECRET',
      'RAZORPAY_BILLING_WEBHOOK_SECRET',
    ]) {
      if (has(`${name}_REF`)) {
        errors.push(
          `  - ${name}_REF is refused in PRODUCTION: live billing credentials are set directly ` +
            `in ${name} so their kind can be checked at boot.`,
        );
      }
    }
    const missing = (name: string) => `  - ${name} is not set. BILLING_LIVE_MARKETS lists `;
    if (liveMarkets.includes('US')) {
      if (!has('STRIPE_BILLING_SECRET_KEY')) {
        errors.push(
          `${missing('STRIPE_BILLING_SECRET_KEY')}US. Live billing never uses STRIPE_SECRET_KEY.`,
        );
      }
      if (!has('STRIPE_BILLING_WEBHOOK_SECRET')) {
        errors.push(`${missing('STRIPE_BILLING_WEBHOOK_SECRET')}US.`);
      } else if (!value('STRIPE_BILLING_WEBHOOK_SECRET').startsWith('whsec_')) {
        errors.push(
          '  - STRIPE_BILLING_WEBHOOK_SECRET is not a Stripe webhook signing secret (whsec_).',
        );
      }
    }
    if (liveMarkets.includes('IN')) {
      if (!has('RAZORPAY_BILLING_KEY_ID')) {
        errors.push(
          `${missing('RAZORPAY_BILLING_KEY_ID')}IN. Live billing never uses RAZORPAY_KEY_ID.`,
        );
      }
      if (!has('RAZORPAY_BILLING_KEY_SECRET')) {
        errors.push(
          `${missing('RAZORPAY_BILLING_KEY_SECRET')}IN. Live billing never uses RAZORPAY_KEY_SECRET.`,
        );
      }
      if (!has('RAZORPAY_BILLING_WEBHOOK_SECRET')) {
        errors.push(`${missing('RAZORPAY_BILLING_WEBHOOK_SECRET')}IN.`);
      }
      // The seller facts the declared GST status needs (billing-seller.ts): REGISTERED needs
      // GSTIN, SAC, address and state; UNREGISTERED needs address and state and NO GSTIN;
      // UNVERIFIED (the default) is refused until the owner declares one.
      for (const problem of indiaSellerProblems((name) => value(name))) {
        errors.push(`  - ${problem} BILLING_LIVE_MARKETS lists IN.`);
      }
    }
    // Any billing key present in PRODUCTION must be live, listed market or not.
    const stripeBillingKey = value('STRIPE_BILLING_SECRET_KEY');
    if (stripeBillingKey !== '' && !/^(sk|rk)_live_/.test(stripeBillingKey)) {
      errors.push(
        '  - STRIPE_BILLING_SECRET_KEY is not a LIVE key (sk_live_ or rk_live_). PRODUCTION ' +
          'billing uses live keys only.',
      );
    }
    const rzpBillingKey = value('RAZORPAY_BILLING_KEY_ID');
    if (rzpBillingKey !== '' && !rzpBillingKey.startsWith('rzp_live_')) {
      errors.push(
        '  - RAZORPAY_BILLING_KEY_ID is not a LIVE key (rzp_live_). PRODUCTION billing uses ' +
          'live keys only.',
      );
    }
  }
  if (cfg.BILLING_PROVIDER === 'providers') {
    if (!testDoubleEnv && !(production && liveEnabled)) {
      errors.push(
        `  - BILLING_PROVIDER=providers is refused in ${env}: billing providers run on test keys ` +
          'in LOCAL, DEV and QA only' +
          (production ? ', and on live keys here only with BILLING_LIVE_ENABLED=true' : '') +
          '. Use BILLING_PROVIDER=disabled.',
      );
    }
    if (!production) {
      const stripeKey = value('STRIPE_BILLING_SECRET_KEY', 'STRIPE_SECRET_KEY');
      const rzpKey = value('RAZORPAY_BILLING_KEY_ID', 'RAZORPAY_KEY_ID');
      if (/^(sk|rk)_live_/.test(stripeKey)) {
        errors.push(
          '  - The Stripe key billing would use (STRIPE_BILLING_SECRET_KEY, else STRIPE_SECRET_KEY) ' +
            'is a LIVE key. Billing uses test keys only.',
        );
      }
      if (rzpKey.startsWith('rzp_live_')) {
        errors.push(
          '  - The Razorpay key billing would use (RAZORPAY_BILLING_KEY_ID, else RAZORPAY_KEY_ID) ' +
            'is a LIVE key. Billing uses test keys only.',
        );
      }
      const stripeReady =
        (has('STRIPE_BILLING_SECRET_KEY_REF') || stripeKey !== '') &&
        (has('STRIPE_BILLING_WEBHOOK_SECRET') || has('STRIPE_BILLING_WEBHOOK_SECRET_REF'));
      const razorpayReady =
        rzpKey !== '' &&
        (has('RAZORPAY_BILLING_KEY_SECRET') ||
          has('RAZORPAY_BILLING_KEY_SECRET_REF') ||
          has('RAZORPAY_KEY_SECRET')) &&
        (has('RAZORPAY_BILLING_WEBHOOK_SECRET') || has('RAZORPAY_BILLING_WEBHOOK_SECRET_REF'));
      if (enabled && !stripeReady && !razorpayReady) {
        errors.push(
          '  - BILLING_ENABLED=true with BILLING_PROVIDER=providers, but neither provider is ' +
            'configured. Stripe needs a key (STRIPE_BILLING_SECRET_KEY or STRIPE_SECRET_KEY) and ' +
            'STRIPE_BILLING_WEBHOOK_SECRET; Razorpay needs RAZORPAY_BILLING_KEY_ID (or ' +
            'RAZORPAY_KEY_ID), its secret and RAZORPAY_BILLING_WEBHOOK_SECRET.',
        );
      }
    }
  }
  return errors;
}

function assertBillingConfiguration(cfg: AppConfig): void {
  const errors = billingConfigurationErrors(
    cfg as unknown as Parameters<typeof billingConfigurationErrors>[0],
  );
  if (errors.length) {
    throw new Error(`Unsafe billing configuration:\n${errors.join('\n')}`);
  }
}

function assertPaymentEnvironmentKeySafety(cfg: AppConfig): void {
  const env = cfg.APP_ENV;
  const allowLiveInLowerEnv = cfg.PAYMENT_ALLOW_LIVE_KEYS_LOWER_ENV === 'true';
  const lowerEnv = ['LOCAL', 'DEV', 'QA', 'UAT'].includes(env);
  const errors: string[] = [];

  const credentials = [
    {
      name: 'STRIPE_SECRET_KEY',
      class: classifyKey(cfg.STRIPE_SECRET_KEY, 'sk_test_', 'sk_live_'),
      testHint: 'sk_test_',
      liveHint: 'sk_live_',
    },
    {
      name: 'RAZORPAY_KEY_ID',
      class: classifyKey(cfg.RAZORPAY_KEY_ID, 'rzp_test_', 'rzp_live_'),
      testHint: 'rzp_test_',
      liveHint: 'rzp_live_',
    },
  ];

  for (const cred of credentials) {
    if (cred.class === 'absent' || cred.class === 'unknown') continue;
    if (env === 'PRODUCTION' && cred.class === 'test') {
      errors.push(
        `  - ${cred.name} is a TEST key (${cred.testHint}) but APP_ENV=PRODUCTION — production must use live credentials.`,
      );
    }
    if (lowerEnv && cred.class === 'live' && !allowLiveInLowerEnv) {
      errors.push(
        `  - ${cred.name} is a LIVE key (${cred.liveHint}) in APP_ENV=${env} — live credentials are refused outside STAGING/PRODUCTION (set PAYMENT_ALLOW_LIVE_KEYS_LOWER_ENV=true only for a deliberate, supervised test).`,
      );
    }
  }

  // The simulated gateway must never be the active adapter where real money is expected.
  if (env === 'PRODUCTION' && cfg.PAYMENT_PROVIDER_NAME === 'mock') {
    errors.push(
      '  - PAYMENT_PROVIDER_NAME=mock is not permitted in APP_ENV=PRODUCTION (the dummy gateway cannot take real payments).',
    );
  }

  // Webhook secrets are per-environment by construction; a shared value would let a QA webhook
  // replay be accepted as authentic by production.
  if (
    cfg.STRIPE_WEBHOOK_SECRET &&
    cfg.PAYMENT_WEBHOOK_SECRET &&
    cfg.STRIPE_WEBHOOK_SECRET === cfg.PAYMENT_WEBHOOK_SECRET
  ) {
    errors.push(
      '  - STRIPE_WEBHOOK_SECRET must be DISTINCT from PAYMENT_WEBHOOK_SECRET (separate signature domains).',
    );
  }

  if (errors.length) {
    throw new Error(`Unsafe payment credentials for this environment:\n${errors.join('\n')}`);
  }
}

/**
 * Platform-foundation safety (ADR-037/039/040/041). Fails fast on unsafe feature-flag
 * combinations so no deployment can half-activate a dangerous path. Runs in every
 * environment for env-independent hazards; production-only for the rest.
 */
function assertPlatformConfigConsistency(cfg: AppConfig): void {
  const isProdLike =
    cfg.NODE_ENV === 'production' || ['STAGING', 'PRODUCTION'].includes(cfg.APP_ENV);
  const errors: string[] = [];

  // The dev/test-only mock aggregator must NEVER run in production.
  if (isProdLike && cfg.INVENTORY_SYNC_MOCK_PROVIDER_ENABLED) {
    errors.push(
      '  - INVENTORY_SYNC_MOCK_PROVIDER_ENABLED must be false in production (dev/test only).',
    );
  }

  // Enabling inventory sync ingress/processing with no allowlist accepts nothing and is
  // always a misconfiguration (every env).
  const syncActive =
    cfg.INVENTORY_SYNC_ENABLED &&
    (cfg.INVENTORY_SYNC_WEBHOOKS_ENABLED ||
      cfg.INVENTORY_SYNC_POLLING_ENABLED ||
      cfg.INVENTORY_SYNC_PROCESSING_ENABLED);
  const allowlistEmpty = !(cfg.INVENTORY_SYNC_PROVIDER_ALLOWLIST ?? '').trim();
  if (syncActive && allowlistEmpty) {
    errors.push(
      '  - INVENTORY_SYNC_* is enabled but INVENTORY_SYNC_PROVIDER_ALLOWLIST is empty — no provider can be accepted.',
    );
  }

  // outbox mode with the dispatcher off silently accrues undelivered events in prod.
  // (Lower envs may record-only for rollout testing; dual_write_shadow is preferred.)
  if (
    isProdLike &&
    cfg.DOMAIN_EVENT_DELIVERY_MODE === 'outbox' &&
    !cfg.DOMAIN_EVENT_OUTBOX_DISPATCH_ENABLED
  ) {
    errors.push(
      '  - DOMAIN_EVENT_DELIVERY_MODE=outbox requires DOMAIN_EVENT_OUTBOX_DISPATCH_ENABLED in production (else events never deliver).',
    );
  }

  // Active booking orchestration (ADR-042). Fail startup rather than allowing a partially
  // active platform (ADR-042 §18, P5.2A).
  const orchestratorActive =
    cfg.BOOKING_ORCHESTRATOR_ENABLED && cfg.BOOKING_ORCHESTRATOR_MODE === 'active';
  if (orchestratorActive) {
    // The resolver selects the provider — sourcing must be on (every env).
    if (!cfg.INVENTORY_SOURCING_ENABLED) {
      errors.push(
        '  - BOOKING_ORCHESTRATOR_MODE=active requires INVENTORY_SOURCING_ENABLED (the resolver selects the provider).',
      );
    }
    // Real deployments cannot run active bookings on the mock gateway, and confirmation
    // events must actually deliver (the atomic confirm records the outbox fact).
    if (isProdLike && cfg.PAYMENT_PROVIDER_NAME === 'mock') {
      errors.push(
        '  - BOOKING_ORCHESTRATOR_MODE=active requires a real PAYMENT_PROVIDER_NAME in production (mock cannot take live payments).',
      );
    }
    if (
      isProdLike &&
      cfg.DOMAIN_EVENT_DELIVERY_MODE === 'outbox' &&
      !cfg.DOMAIN_EVENT_OUTBOX_DISPATCH_ENABLED
    ) {
      errors.push(
        '  - BOOKING_ORCHESTRATOR_MODE=active with DOMAIN_EVENT_DELIVERY_MODE=outbox requires DOMAIN_EVENT_OUTBOX_DISPATCH_ENABLED (confirmation events must deliver).',
      );
    }
  } else if (isProdLike && cfg.INVENTORY_LOCKS_ENABLED && cfg.INVENTORY_LOCKS_MODE === 'active') {
    // Active locking is only meaningful once active orchestration wires it in.
    errors.push(
      '  - INVENTORY_LOCKS_MODE=active requires BOOKING_ORCHESTRATOR_MODE=active (booking path is not otherwise lock-wired).',
    );
  }

  // External provider booking (ADR-042 §25, P5.2B). Keep unsafe remote combinations from
  // booting.
  if (isProdLike && cfg.BOOKING_PROVIDER_CONFIRMATION_MOCK_ENABLED) {
    errors.push(
      '  - BOOKING_PROVIDER_CONFIRMATION_MOCK_ENABLED must be false in production (dev/test only).',
    );
  }
  /*
    The Qube sandbox, in all three of its guises — inventory authority, booking lifecycle,
    catalogue sync. A sandbox provider serving a real customer sells seats in a cinema that
    does not exist, and the customer finds out at a door that has never heard of them. The
    docs already said "never in production"; until now nothing enforced it at boot.
  */
  if (isProdLike && cfg.INVENTORY_QUBE_MOCK_ENABLED) {
    errors.push('  - INVENTORY_QUBE_MOCK_ENABLED must be false in production (sandbox only).');
  }
  if (isProdLike && cfg.INVENTORY_SANDBOX_MATERIALIZATION_ENABLED) {
    errors.push(
      '  - INVENTORY_SANDBOX_MATERIALIZATION_ENABLED must be false in production (real provider catalogues are operator-approved).',
    );
  }
  if (cfg.INVENTORY_SANDBOX_MATERIALIZATION_ENABLED && !cfg.INVENTORY_QUBE_MOCK_ENABLED) {
    errors.push(
      '  - INVENTORY_SANDBOX_MATERIALIZATION_ENABLED requires INVENTORY_QUBE_MOCK_ENABLED (there is no other sandbox catalogue to materialize).',
    );
  }
  // Provider confirmation needs a provider adapter. The only adapter today is the mock, so
  // enabling confirmation requires the mock in non-prod, and is unsupported in prod (no real
  // adapter exists yet — fail rather than silently do nothing).
  if (cfg.BOOKING_PROVIDER_CONFIRMATION_ENABLED) {
    if (isProdLike) {
      errors.push(
        '  - BOOKING_PROVIDER_CONFIRMATION_ENABLED is not supported in production yet (no real external booking provider is integrated).',
      );
    } else if (
      !cfg.BOOKING_PROVIDER_CONFIRMATION_MOCK_ENABLED &&
      !cfg.INVENTORY_QUBE_MOCK_ENABLED
    ) {
      // Confirmation needs SOME external booking adapter to drive. Both of today's are
      // sandboxes; naming them individually keeps this honest about the fact that no real
      // provider adapter exists yet, rather than implying one might.
      errors.push(
        '  - BOOKING_PROVIDER_CONFIRMATION_ENABLED requires an external booking provider: BOOKING_PROVIDER_CONFIRMATION_MOCK_ENABLED or INVENTORY_QUBE_MOCK_ENABLED (both dev/test only).',
      );
    }
  }
  // Allocated inventory is locally authoritative within a provider allocation — it needs the
  // sourcing resolver and P4 sync data to validate allocation boundaries.
  if (cfg.BOOKING_ALLOCATED_INVENTORY_ENABLED && !cfg.INVENTORY_SOURCING_ENABLED) {
    errors.push(
      '  - BOOKING_ALLOCATED_INVENTORY_ENABLED requires INVENTORY_SOURCING_ENABLED (allocation resolution).',
    );
  }

  // Compensation foundation (ADR-043 §21, P5.3A). No half-activated or unsafe money movement.
  if (cfg.BOOKING_COMPENSATION_EXECUTION_ENABLED && !cfg.BOOKING_COMPENSATION_PLANNING_ENABLED) {
    errors.push(
      '  - BOOKING_COMPENSATION_EXECUTION_ENABLED requires BOOKING_COMPENSATION_PLANNING_ENABLED.',
    );
  }
  if (cfg.BOOKING_COMPENSATION_PLANNING_ENABLED && !cfg.BOOKING_COMPENSATION_ENABLED) {
    errors.push('  - BOOKING_COMPENSATION_PLANNING_ENABLED requires BOOKING_COMPENSATION_ENABLED.');
  }
  // Money movement (refund/void) — Phase 5/6, still off + production-forbidden in this
  // increment. Provider RESERVATION cancellation (Phase 4) is NOT money movement and is
  // handled separately below.
  const anyAutoMoney =
    cfg.BOOKING_COMPENSATION_AUTO_REFUND_ENABLED || cfg.BOOKING_COMPENSATION_AUTO_VOID_ENABLED;
  const anyAuto = anyAutoMoney || cfg.BOOKING_COMPENSATION_AUTO_PROVIDER_CANCEL_ENABLED;
  if (anyAuto && !cfg.BOOKING_COMPENSATION_EXECUTION_ENABLED) {
    errors.push(
      '  - Automatic refund/void/provider-cancel requires BOOKING_COMPENSATION_EXECUTION_ENABLED.',
    );
  }
  if (isProdLike && anyAutoMoney) {
    errors.push(
      '  - Automatic refund/void is not permitted in production yet (P5.3B Phase 5/6 — needs policy + staging + idempotency proof).',
    );
  }
  // Auto-void (Phase 5) requires a void-capable ACTIVE payment provider. Today only the mock
  // adapter genuinely supports idempotent void (Stripe/PayPal/Square are not void-wired in the
  // booking flow; Razorpay is immediate-capture), so auto-void is a dev/test-only path.
  if (cfg.BOOKING_COMPENSATION_AUTO_VOID_ENABLED && cfg.PAYMENT_PROVIDER_NAME !== 'mock') {
    errors.push(
      '  - BOOKING_COMPENSATION_AUTO_VOID_ENABLED requires a void-capable active payment provider (only the mock supports idempotent void today).',
    );
  }
  // Auto-refund (Phase 6) — fail-closed. Off by default; MANUAL_ONLY policy means nothing
  // auto-refunds; only a provider with proven idempotent full refund (the mock today) qualifies;
  // production is forbidden until policy + staging + monitoring are approved.
  if (cfg.BOOKING_COMPENSATION_AUTO_REFUND_ENABLED) {
    if (cfg.BOOKING_REFUND_POLICY_MODE === 'MANUAL_ONLY') {
      errors.push(
        '  - BOOKING_COMPENSATION_AUTO_REFUND_ENABLED cannot run with BOOKING_REFUND_POLICY_MODE=MANUAL_ONLY (set an explicit approved policy).',
      );
    }
    if (cfg.BOOKING_REFUND_POLICY_MODE === 'TICKET_ONLY') {
      errors.push(
        '  - BOOKING_REFUND_POLICY_MODE=TICKET_ONLY is not approved for automatic refunds (component split needs finance sign-off).',
      );
    }
    if (cfg.PAYMENT_PROVIDER_NAME !== 'mock') {
      errors.push(
        '  - BOOKING_COMPENSATION_AUTO_REFUND_ENABLED requires a provider with proven idempotent full refund (only the mock qualifies today).',
      );
    }
  }
  // Phase 4: automatic provider RESERVATION cancellation needs a registered capable provider —
  // today that requires provider confirmation enabled (which registers the external adapter).
  if (
    cfg.BOOKING_COMPENSATION_AUTO_PROVIDER_CANCEL_ENABLED &&
    !cfg.BOOKING_PROVIDER_CONFIRMATION_ENABLED
  ) {
    errors.push(
      '  - BOOKING_COMPENSATION_AUTO_PROVIDER_CANCEL_ENABLED requires BOOKING_PROVIDER_CONFIRMATION_ENABLED (a registered capable provider).',
    );
  }

  if (errors.length) {
    throw new Error(`Unsafe platform configuration:\n${errors.join('\n')}`);
  }
}

/**
 * Notification configuration that is internally contradictory.
 *
 * -- WHAT THIS DOES AND DOES NOT REFUSE TO BOOT FOR --------------------------------
 * It refuses only CONTRADICTIONS -- configuration that cannot be right whatever the operator
 * intended. Incompleteness is not a contradiction: a market half-way through its provider
 * setup is the normal state of a launch, it is what the readiness endpoint exists to report,
 * and refusing to boot for it would mean an operator cannot run the very report that would
 * tell them what is missing.
 *
 * The one exception is inherited and stays: `assertDeliverabilityHardening` refuses a
 * production boot with EMAIL_PROVIDER=log, because that configuration charges customers and
 * sends them nothing.
 */
/**
 * India DLT values that cannot be right, whatever the operator meant.
 *
 * Each is a value that is SET and wrong. An unset one is incompleteness, which readiness
 * reports as BLOCKED_DLT; refusing to boot for it would stop the report that says so.
 *
 * Only where MSG91 carries SMS. With India SMS still in log mode none of these values reaches
 * a carrier, and refusing to boot over a leftover value would turn a harmless typo into an
 * outage; readiness still reports it.
 */
export function dltConfigContradictions(cfg: AppConfig): string[] {
  const errors: string[] = [];
  const msg91Sms =
    cfg.SMS_PROVIDER === 'msg91' ||
    Object.values(parseMarketProviderMap(cfg.SMS_PROVIDER_BY_MARKET)).includes('msg91');
  if (!msg91Sms) return errors;

  /*
    A header the portal rejected (REJECTED_SENDER_HEADERS; empty today). Messages under one are
    dropped by the carrier exactly like unregistered wording -- while MSG91 reports them sent.
  */
  for (const key of ['DLT_SENDER_HEADER', 'MSG91_SENDER_ID'] as const) {
    const header = cfg[key]?.trim();
    if (!header) continue;
    if (REJECTED_SENDER_HEADERS.includes(header.toUpperCase())) {
      errors.push(
        `  - ${key}=${header} was REJECTED on the DLT portal. Use an approved header ` +
          `(${DOCUMENTED_APPROVED_SENDER_HEADERS.join(' or ')}).`,
      );
    } else if (!/^[A-Za-z]{6}$/.test(header)) {
      // A transactional or service header is exactly six letters; anything else is a typo.
      errors.push(`  - ${key} must be the six-letter DLT header, e.g. ETKTGO.`);
    }
  }

  // Ids the portal issues are 19 digits. A shorter or longer value was mistyped or truncated.
  const ids: (keyof AppConfig)[] = [
    'DLT_PRINCIPAL_ENTITY_ID',
    ...([...Object.values(DLT_SMS_TEMPLATES), ...DLT_SMS_REPLACEMENTS].map(
      (t) => t.dltTemplateIdEnv,
    ) as (keyof AppConfig)[]),
  ];
  for (const key of ids) {
    const value = String(cfg[key] ?? '').trim();
    if (value && !DLT_ID_PATTERN.test(value)) {
      errors.push(`  - ${String(key)} must be the 19-digit id from the DLT portal.`);
    }
  }

  /*
    Keys whose behaviour was removed. Setting one means somebody expects it to work, and it
    would quietly do nothing -- so it is named instead.
  */
  for (const key of ['MSG91_SMS_TEMPLATE_ID', 'MSG91_SMS_BODY_VAR'] as const) {
    if (cfg[key]?.trim()) {
      errors.push(
        `  - ${key} is no longer used: one shared template, or the whole body as one ` +
          `variable, cannot match a DLT approval. Set the per-template keys instead ` +
          `(docs/notifications/INDIA-DLT-TEMPLATES.md).`,
      );
    }
  }

  /*
    A custom OTP text where MSG91 carries the code. The transport would refuse every code it
    produced, so phone sign-in would fail for every Indian buyer at once; it is one line here.
  */
  if (cfg.OTP_SMS_TEMPLATE) {
    const asDlt = cfg.OTP_SMS_TEMPLATE.replace('{code}', DLT_VARIABLE).replace(
      '{minutes}',
      DLT_VARIABLE,
    );
    if (asDlt !== DLT_SMS_TEMPLATES[OTP_SMS_KIND].text) {
      errors.push(
        '  - OTP_SMS_TEMPLATE differs from the registered DLT sign-in text, so MSG91 would ' +
          'refuse every code. Unset it, or make it match templates/dlt-sms-templates.ts.',
      );
    }
  }
  return errors;
}

function assertNotificationConfigConsistency(cfg: AppConfig): void {
  const errors: string[] = [];
  const enabled = parseEnabledMarkets(cfg.NOTIFICATION_MARKETS);

  /*
    A market that routes to a provider it is not enabled for. The routing table would send
    real messages into a market this deployment says it is not open in -- one of the two
    statements is wrong, and no default can pick which.
  */
  for (const [key, label] of [
    ['SMS_PROVIDER_BY_MARKET', 'SMS'],
    ['WHATSAPP_PROVIDER_BY_MARKET', 'WhatsApp'],
  ] as const) {
    const routed = Object.keys(parseMarketProviderMap(cfg[key]));
    const stray = routed.filter((m) => !enabled.includes(m));
    if (stray.length > 0) {
      errors.push(
        `  - ${key} routes ${label} for ${stray.join(', ')}, which NOTIFICATION_MARKETS does ` +
          `not enable. Add the market or remove the route -- do not leave both.`,
      );
    }
  }

  /*
    A provider name the transports do not know. The SMS and WhatsApp builders fall through to
    the LOG transport for anything unrecognised, so `US=twillio` booted clean and sent every
    North American message nowhere -- a typo presented as a working route.
  */
  for (const [key, label, known] of [
    ['SMS_PROVIDER_BY_MARKET', 'SMS', ['log', 'twilio', 'msg91']],
    ['WHATSAPP_PROVIDER_BY_MARKET', 'WhatsApp', ['log', 'cloud', 'msg91']],
  ] as const) {
    for (const [market, provider] of Object.entries(parseMarketProviderMap(cfg[key]))) {
      if (!(known as readonly string[]).includes(provider)) {
        errors.push(
          `  - ${key} routes ${market} to "${provider}", which is not a ${label} provider ` +
            `(${known.join(' | ')}).`,
        );
      }
    }
  }

  /*
    PUBLIC_API_URL is an ORIGIN. The callback route is appended to it and Twilio signs the
    whole URL, so a path here (`https://api.example.com/api`) doubles the prefix and every
    callback fails verification with a 401 that looks exactly like an attack.
  */
  if (cfg.PUBLIC_API_URL) {
    let problem: string | null = null;
    try {
      const url = new URL(cfg.PUBLIC_API_URL);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') problem = 'is not an http(s) URL';
      else if (url.pathname !== '/' || url.search || url.hash) {
        problem = `has a path or query (${url.pathname}${url.search}${url.hash})`;
      }
    } catch {
      problem = 'is not a URL';
    }
    if (problem) {
      errors.push(
        `  - PUBLIC_API_URL ${problem}. It must be the public origin only, e.g. ` +
          'https://api.eticketsgo.com — the webhook path is appended to it.',
      );
    }
  }

  /*
    Opt-in enforcement with nothing that can collect an opt-in. Switching this on removes
    WhatsApp from everybody who has not consented, and if consent cannot be recorded that is
    everybody, permanently -- a silent shutdown of a channel, presented as a policy setting.
  */
  /*
    A name that is not eligible is refused at boot, not ignored: PASSWORD_RESET_REQUESTED in
    particular has an approved wording with a code in it, and the reset flow sends a link.
  */
  const badSmsTypes = invalidSmsTransactionalTypes(cfg.SMS_TRANSACTIONAL_TYPES);
  if (badSmsTypes.length > 0) {
    errors.push(
      `  - SMS_TRANSACTIONAL_TYPES names ${badSmsTypes.join(', ')}, which may not send an SMS. ` +
        `Allowed: ${SMS_TRANSACTIONAL_ELIGIBLE.join(', ')}.`,
    );
  }

  const badSmsMarkets = invalidSmsTransactionalMarkets(cfg.SMS_TRANSACTIONAL_MARKETS);
  if (badSmsMarkets.length > 0) {
    errors.push(
      `  - SMS_TRANSACTIONAL_MARKETS names ${badSmsMarkets.join(', ')}, which has no SMS path. ` +
        `Allowed: ${SMS_TRANSACTIONAL_MARKETS_SUPPORTED.join(', ')}.`,
    );
  }

  if (cfg.WHATSAPP_TRANSACTIONAL_OPT_IN_REQUIRED === 'true') {
    const anyWhatsApp =
      (cfg.WHATSAPP_PROVIDER ?? 'log') !== 'log' ||
      Object.keys(parseMarketProviderMap(cfg.WHATSAPP_PROVIDER_BY_MARKET)).length > 0;
    if (!anyWhatsApp) {
      errors.push(
        '  - WHATSAPP_TRANSACTIONAL_OPT_IN_REQUIRED=true with no WhatsApp provider routed. ' +
          'It would suppress a channel that is not configured to send anything.',
      );
    }
  }

  /*
    A DLT header that disagrees with the sender id actually used on the wire. Both are
    present, so this is not incompleteness -- it is two answers to one question, and the
    carrier will believe the one this platform sends, not the one recorded for readiness.
  */
  if (
    cfg.DLT_SENDER_HEADER &&
    cfg.MSG91_SENDER_ID &&
    cfg.DLT_SENDER_HEADER.trim() !== cfg.MSG91_SENDER_ID.trim()
  ) {
    errors.push(
      '  - DLT_SENDER_HEADER and MSG91_SENDER_ID disagree. The registered header and the ' +
        'header actually sent must be the same string.',
    );
  }

  errors.push(...dltConfigContradictions(cfg));

  /*
    A binding naming a provider no channel routes to. Harmless at runtime and almost always
    a typo in a provider name, which would otherwise present as "the template is not bound"
    long after anybody remembers editing it.
  */
  const bindings = parseTemplateBindings(cfg.NOTIFICATION_TEMPLATE_BINDINGS);
  const knownProviders = new Set(
    [
      cfg.SMS_PROVIDER,
      cfg.WHATSAPP_PROVIDER,
      ...Object.values(parseMarketProviderMap(cfg.SMS_PROVIDER_BY_MARKET)),
      ...Object.values(parseMarketProviderMap(cfg.WHATSAPP_PROVIDER_BY_MARKET)),
    ].filter((v): v is string => Boolean(v)),
  );
  if (knownProviders.size > 0) {
    const orphan = [
      ...new Set(bindings.filter((b) => !knownProviders.has(b.provider)).map((b) => b.provider)),
    ];
    if (orphan.length > 0) {
      errors.push(
        `  - NOTIFICATION_TEMPLATE_BINDINGS names provider(s) ${orphan.join(', ')} that no ` +
          `channel routes to. Check the spelling against SMS_PROVIDER_BY_MARKET / ` +
          `WHATSAPP_PROVIDER_BY_MARKET.`,
      );
    }
  }

  if (errors.length) {
    throw new Error(`Contradictory notification configuration:\n${errors.join('\n')}`);
  }
}

/**
 * Object storage is configured completely, or not at all.
 *
 * A half-filled set is the failure this prevents: `OBJECT_STORE_DRIVER=r2` with no bucket name
 * boots happily and then throws on the first poster somebody uploads, which is a long way from
 * the person who set the variable. The same applies in reverse - credentials left behind after
 * a driver is switched back are a live key sitting in an environment that does not use it.
 */
function assertObjectStoreConsistency(cfg: AppConfig): void {
  const required = [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_PUBLIC_BUCKET',
    'R2_PRIVATE_BUCKET',
  ] as const;
  const missing = required.filter((k) => !(cfg[k] ?? '').toString().trim());

  if (cfg.OBJECT_STORE_DRIVER === 'r2' && missing.length > 0) {
    throw new Error(
      `OBJECT_STORE_DRIVER=r2 needs the whole R2 account, and these are unset:\n` +
        missing.map((k) => `  - ${k}`).join('\n') +
        `\n\nSet them, or leave OBJECT_STORE_DRIVER unset to keep objects in the database.`,
    );
  }

  if (
    cfg.OBJECT_STORE_DRIVER === 'r2' &&
    cfg.R2_PUBLIC_BUCKET &&
    cfg.R2_PUBLIC_BUCKET === cfg.R2_PRIVATE_BUCKET
  ) {
    throw new Error(
      'R2_PUBLIC_BUCKET and R2_PRIVATE_BUCKET must be DIFFERENT buckets. R2 grants public ' +
        'access per bucket, so one bucket for both would publish every identity document.',
    );
  }
}

export function loadConfig(): AppConfig {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  assertProductionHardening(parsed.data);
  assertAdminMfaArmed(parsed.data);
  assertDeliverabilityHardening(parsed.data);
  assertSesProductionReadiness(parsed.data);
  assertOfflineCheckinWindow(parsed.data);
  assertRazorpayConsistency(parsed.data);
  assertPaymentEnvironmentKeySafety(parsed.data);
  assertPaymentActivationPending(parsed.data);
  assertBillingConfiguration(parsed.data);
  assertPlatformConfigConsistency(parsed.data);
  assertNotificationConfigConsistency(parsed.data);
  assertObjectStoreConsistency(parsed.data);
  // Warned, never refused: a generated Railway host still answers (common/email-host-warnings.ts).
  for (const warning of railwayEmailHostWarnings(process.env)) {
    new Logger('Config').warn(warning);
  }
  return parsed.data;
}
