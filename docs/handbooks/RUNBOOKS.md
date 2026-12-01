# ETicketsGo — Runbooks

> Operational task recipes for **local / dev** work. Honest about what exists:
> anything not yet built is marked **planned**. Companions:
> [Developer Handbook](./DEVELOPER-HANDBOOK.md),
> [Architecture Handbook](./ARCHITECTURE-HANDBOOK.md).

---

## Start the full stack

```bash
docker compose up -d          # Postgres :5432 + Redis :6379 (healthchecked)
npm run dev                   # API :4000, customer :3000, organizer :3001, admin :3002
npm run dev -w @eticketsgo/worker   # worker (health :4100) — separate terminal
```

`npm run dev` runs the API and all three web apps under Turbo in watch mode. The
worker is a separate process; run it when you need hold expiry / notification
dispatch. Verify: `curl http://localhost:4000/api/health`.

## Stop the full stack

- Stop `npm run dev` / worker with `Ctrl+C` in each terminal. The worker handles
  `SIGINT`/`SIGTERM` gracefully (closes the BullMQ worker + queue, Redis, health
  server, then the Nest context).
- Stop the databases: `docker compose stop` (keeps data) or `docker compose down`
  (keeps the named volumes `db-data` / `redis-data`; add `-v` to wipe them).

> **Windows:** stop the API and worker **before** any Prisma command — a running
> Node process locks the Prisma query engine and `migrate`/`generate` will fail.

## Apply a migration

```bash
# stop API + worker first (Windows engine lock)
npm run db:migrate            # prisma migrate dev — create + apply, prompts for a name
```

To apply already-committed migrations without prompts (CI / a fresh clone):

```bash
npm run db:deploy             # prisma migrate deploy
```

Migrations live in `apps/api/prisma/migrations/`. Keep every migration **additive**
where possible (new columns/tables, nullable FKs, no drops) — that is the
backward-compatibility rule the Experience/Movie/Seat ADRs rely on.

## Roll back across a new notification type

A new `NotificationType` value is additive, but an older api/worker cannot read a row that
carries it: Prisma throws on the unknown enum value and the notification feed, delivery retries
and the ops console fail. Before rolling the api or worker back past such a release, move those
rows aside, then put them back once you roll forward again:

```bash
# before the rollback (database owner, errors fatal; one transaction)
ssh <pg instance> 'psql -v ON_ERROR_STOP=1 -U postgres -d railway' < scripts/deploy/rollback/notification-types-park.sql
# after rolling forward to a release that knows the types again
ssh <pg instance> 'psql -v ON_ERROR_STOP=1 -U postgres -d railway' < scripts/deploy/rollback/notification-types-unpark.sql
```

Rows are moved, never changed: exact JSON copies in the `etg_rollback` schema, restored as they
were. Each script ends with a count to paste into the release log. A migration that adds a
`NotificationType` value must add it to the list in `notification-types-park.sql`;
`notification-rollback.integration-postgres.spec.ts` fails until it does.

## Seed / reset the database

```bash
npm run db:seed               # ts-node prisma/seed.ts — users, orgs, events, bookings, tickets
npm run db:reset              # prisma migrate reset --force — DROP, re-migrate, then re-seed
```

`db:reset` is destructive (drops the schema). Seed accounts use password
`Password123!` on `@eticketsgo.test` locally (see the Developer Handbook); deployed QA and UAT use
their own `SEED_USER_PASSWORD` from the team secrets store.

## Regenerate the Prisma client

```bash
# stop API + worker first (Windows engine lock)
npm run db:generate           # prisma generate
```

Run after editing `schema.prisma` or after a fresh `npm install` if the client
looks stale (type errors referencing missing models).

## Rebuild + restart a single app

```bash
npm run build -w @eticketsgo/api            # or customer-web / organizer-web / admin-web / worker
npm run dev   -w @eticketsgo/<app>          # restart it
```

If you rebuilt a **shared package**, rebuild it first and restart the consumers:

```bash
npm run packages:build
# then restart the running *-web apps (see next recipe)
```

## Recover from the stale-frontend blank-page issue

Symptom (Windows especially): after rebuilding a shared package or an app, a
frontend serves **old JS chunks** and pages render blank / throw chunk-load errors.

1. Stop the affected `*-web` process (`Ctrl+C`).
2. If a shared package changed, `npm run packages:build`.
3. (If it persists) remove the app's stale build output, e.g.
   `rm -rf apps/customer-web/.next`.
4. Restart the app: `npm run dev -w @eticketsgo/customer-web`.
5. Hard-refresh the browser (Ctrl+F5) to drop cached chunks.

Root cause: a running `next start`/dev server keeps serving compiled chunks from
before the rebuild. Restarting the frontend after any rebuild avoids it.

## Inspect the worker jobs (hold expiry + notification dispatch)

The worker (`apps/worker/src/main.ts`) registers two BullMQ **repeatable** jobs on
the `holds` queue:

| Job                      | Default interval | Env override                     | Action                                                                          |
| ------------------------ | ---------------- | -------------------------------- | ------------------------------------------------------------------------------- |
| `expire-holds`           | 60 000 ms        | `HOLD_EXPIRY_INTERVAL_MS`        | `BookingsService.releaseExpiredHolds()` + `EventsService.completePastEvents()`. |
| `dispatch-notifications` | 30 000 ms        | `NOTIFICATION_SWEEP_INTERVAL_MS` | `NotificationService.dispatchDue()` — deliver due SCHEDULED rows, retry ≤3.     |

- Both jobs are **idempotent** (releasing an already-released hold / dispatching an
  already-sent row is a no-op) and retried up to 3× with exponential backoff.
- On boot the worker runs one immediate hold-expiry + past-event sweep so restarts
  clear any backlog.
- Structured JSON logs go to stdout (`service:"worker"`). Watch the worker terminal;
  it only logs when a sweep actually did work (`released`, `completed`,
  `dispatched scheduled notifications`).
- Health: `curl http://localhost:4100/health` (liveness),
  `curl http://localhost:4100/ready` (Postgres + Redis).
- Note: hold expiry also runs **lazily** inside `BookingsService.create` for the
  session being booked, so the customer flow is correct even if the worker is down.

## Keys from another environment in Redis

Every key is written under `etg:<app_env>:`. The worker's daily `redis-namespace-check` job
(also run a minute after each worker start) SCANs `etg:*` and raises a `REDIS_FOREIGN_NAMESPACE`
ops alert when it finds any other root, for example `etg:qa:` keys in production. It never
deletes anything.

1. Find the cause before touching keys. For every service in the environment, compare
   `APP_ENV` with the Railway environment (QA = `QA`, UAT = `UAT`, PROD = `PRODUCTION`) and
   check which Redis `REDIS_URL` resolves to. The API and worker now refuse to start when the
   two disagree (`common/environment-consistency.ts`), so a live mismatch shows as a crashed
   deploy whose log says `Refusing to start: APP_ENV is ...`.
2. Check that nothing is writing them: `CLIENT LIST` shows no client named for that
   environment, and `OBJECT IDLETIME` on the keys is days, not seconds.
3. Export the exact key list (name, type, TTL, idle time; no values) and keep it with the
   change record.
4. Delete them one by one by exact name (`DEL <key>` per listed key) after owner approval.
   Never `FLUSHDB`/`FLUSHALL`, never a pattern delete. Re-scan: the foreign root count is 0 and
   this environment's own repeatable jobs (`etg:<env>:bull:holds:repeat`) are unchanged.

## Feature-flag toggles

Flags resolve from `packages/shared-types/src/features.ts` with env overrides.

```bash
# enable an enterprise capability for a dev session
FEATURE_AI_RECOMMENDATIONS=1 npm run dev -w @eticketsgo/api
# turn a shipped feature off
FEATURE_COMMUNITY=false npm run dev -w @eticketsgo/api
```

- Env key = `FEATURE_<UPPER_SNAKE>` (or `NEXT_PUBLIC_FEATURE_<…>` for web); truthy
  values `1` / `true`. Key names: see the Developer Handbook §3.
- Check resolved state: `curl http://localhost:4000/api/capabilities`.
- Enterprise flags (`memberships`, `organizerCrm`, `sponsors`, …) default **off**
  and only surface as placeholders on the organizer Premium & enterprise page.

## Health / readiness probes

| Probe              | Meaning                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| `GET /api/health`  | API liveness (`{ status: "ok", uptime }`).                                     |
| `GET /api/ready`   | API readiness — checks Postgres + Redis; `degraded` + `503` if either is down. |
| `GET /api/metrics` | Prometheus exposition (default process + `etg_*` metrics). Ops-only.           |
| `GET :4100/health` | Worker liveness.                                                               |
| `GET :4100/ready`  | Worker readiness — Postgres + Redis.                                           |

> `/api/metrics` is public (unauthenticated) so a scraper can reach it — in
> production it must be network-restricted to the Prometheus scraper. See the
> [Operations Runbook](../reports/OPERATIONS.md) for the metrics catalog, alert
> rules, and Grafana panels.

## Backup & Restore (dev)

Logical `pg_dump` of the compose Postgres:

```bash
docker exec -t eticketsgo-db pg_dump -U eticketsgo -d eticketsgo -Fc \
  > backups/eticketsgo-$(date +%Y%m%d-%H%M%S).dump
# restore (stop API + worker first):
docker exec -i eticketsgo-db pg_restore -U eticketsgo -d eticketsgo --clean --if-exists \
  < backups/eticketsgo-YYYYMMDD-HHMMSS.dump
```

Redis holds no source of truth (holds re-derive), so it needs no backup. Full
procedure, cadence, and the recommended managed-Postgres PITR for production are
in the [Operations Runbook](../reports/OPERATIONS.md#5-backups--restore). For a
destructive local reset (not a restore), use `npm run db:reset` above.

## Toggle mock payments

The mock "simulate payment" path (`POST /api/payments/:bookingId/mock-pay`) is
allowed unless `PAYMENTS_MOCK_ENABLED=false` **or** `NODE_ENV=production`. Leave it
enabled in dev; set `PAYMENTS_MOCK_ENABLED=false` (or run as production) to force
the signed-webhook path only.

---

## Record a payment already made to an organizer

Use this only when money has ALREADY left outside ETicketsGo (UPI, PhonePe, NEFT, IMPS, RTGS or
another bank transfer) and you hold the receipt. Recording sends nothing.

1. Admin > Payouts > the organizer's "Pay organizer" page > "Record a payment already made…".
2. Choose the bookings the payment covered (all of them for a full payment, a subset for a partial
   one). The amount you type must equal what those bookings are owed, to the paisa.
3. Enter the method, the transaction reference exactly as on the receipt, when it was paid, whose
   money it was (company, or the owner's own as an advance), who received it, why, and attach the
   receipt (PDF or picture, 5 MB). Confirm it was already paid; your authenticator code is asked.

What it does: writes a PAID payout (origin EXTERNAL) with allocations to those bookings, an
immutable evidence row and an audit entry `PAYOUT_RECORDED_EXTERNAL`; mails the ops inbox
(`EXTERNAL_PAYOUT_RECORDED`) and tells the organizer. Those bookings are never prepared again,
by hand or by the automatic run. The payment provider's own settlement of the buyers' payments
is NOT marked received; it is still tracked per payment and shown on the payout.

Refused: anyone but a Super Admin with PAYOUT_EXECUTE; the organizer's own members; a reference
or receipt already used; bookings already paid, in a prepared payout or under an open chargeback;
an amount above (or not equal to) what the chosen bookings are owed; a future payment date.

Mistakes: the record cannot be edited. If it was wrong, record the payout as failed ("Returned by
the bank…") with the reason; its bookings return to the unpaid pool and the record stays as
history. An owner-funded advance shows as owed to the owner until "Record reimbursement to the
owner…" is used on the payout (once).

Rollback: migration `20261202120000_external_payout` is additive. An older release reads an
EXTERNAL payout as an ordinary PAID payout with allocations, so nobody is paid twice.

## Planned — not yet built

These are **not** implemented; documented so their absence is a decision, not a
surprise. Tracked for the Operations sprint.

- **Real production deploy to a live host** (staged rollout). The
  infrastructure-as-code now exists — per-service multi-stage Dockerfiles,
  `docker-compose.prod.yml`, backup/restore scripts, and a build-push-deploy
  pipeline (`.github/workflows/deploy.yml`) — see the
  [Deployment Guide](../guides/DEPLOYMENT.md). What remains is wiring it to a
  concrete registry + host (the deploy step is a labelled placeholder) and
  provisioning managed Postgres/Redis + a TLS reverse proxy. CI
  (`.github/workflows/ci.yml`) still only verifies; it does not deploy.
- **Backup / restore automation** for Postgres (a manual `pg_dump`/`pg_restore`
  procedure now exists — see "Backup & Restore (dev)" above and the
  [Operations Runbook](../reports/OPERATIONS.md); scheduled/automated backups and
  managed-Postgres PITR remain planned).
- **Real payment provider** (Stripe/Razorpay) behind the existing
  `PaymentProvider` interface — today only the mock provider exists.
- **Real notification delivery** (SendGrid/Twilio/FCM) behind the
  `NotificationChannel` stubs — channels are log-only today.
- **S3/MinIO storage** — the storage abstraction defaults to a local driver.
- **AI model bindings** behind the `ai.ports.ts` ports — Noop implementations only.
- **Single-band fee writes** (`POST/PATCH/DELETE /admin/fee-rules`) — retired: they answer
  410 `FEE_RULE_ENDPOINT_GONE` (with `Deprecation`/`Sunset` headers) and change nothing. Fee
  bands change only through `/admin/fee-schedules` (draft, check, publish).
