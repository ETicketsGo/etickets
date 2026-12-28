-- ROLLBACK HELPER: park notification rows an OLDER release cannot read.
--
-- Why: Prisma reads an enum column strictly. Once a row carries a NotificationType value the
-- older release does not know (LATE_PAYMENT_UPDATE from migration 162, PAYOUT_READY and
-- PAYOUT_PAID from 163, EVENT_CANCELLED_BY_ADMIN from 20261212180000,
-- EVENT_LIFECYCLE_CHANGED from 20261213120000, FEEDBACK_REQUEST from 20261217090000,
-- ADMIN_MESSAGE from 20261218090000), the older api and worker throw on every query that loads it - the
-- notification feed, delivery retries, the ops console. The enum VALUE cannot be removed from
-- Postgres, but the ROWS can be moved aside and put back afterwards, unchanged.
--
-- What it does, in ONE transaction: copies every Notification row of the types below, their
-- NotificationDelivery rows and any NotificationPreference rows into the etg_rollback schema as
-- JSON (exact copies), then deletes them from the live tables. Nothing is changed, only moved.
-- Run notification-types-unpark.sql after rolling FORWARD again to restore them.
--
-- Also parks Feedback rows of the kinds an older release cannot read (ACCOUNT_DELETION and
-- EVENT_CHANGE from 20261218090000): the old support inbox loads every Feedback row. Switch
-- EXIT_FEEDBACK_ENABLED off BEFORE running this, so no new ones are written meanwhile.
--
-- When: immediately BEFORE redeploying an api/worker that predates the newest type listed.
-- Run as the database owner, with errors fatal (an unasserted transaction once committed half
-- a change on QA):
--   psql -v ON_ERROR_STOP=1 -U postgres -d railway -f notification-types-park.sql
--
-- KEEP THIS LIST CURRENT: every NotificationType value added by a migration since 2026-11-25.
-- notification-rollback.integration-postgres.spec.ts fails when a newer migration adds one
-- that is missing here.
\set ON_ERROR_STOP on
BEGIN;

CREATE SCHEMA IF NOT EXISTS etg_rollback;
CREATE TABLE IF NOT EXISTS etg_rollback.parked_notification (
  id text PRIMARY KEY,
  type text NOT NULL,
  row jsonb NOT NULL,
  parked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS etg_rollback.parked_notification_delivery (
  id text PRIMARY KEY,
  notification_id text NOT NULL,
  row jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS etg_rollback.parked_notification_preference (
  id text PRIMARY KEY,
  type text NOT NULL,
  row jsonb NOT NULL
);

CREATE TEMP TABLE park_types (t text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO park_types (t) VALUES
  ('LATE_PAYMENT_UPDATE'),
  ('PAYOUT_READY'),
  ('PAYOUT_PAID'),
  ('EVENT_CANCELLED_BY_ADMIN'),
  ('EVENT_LIFECYCLE_CHANGED'),
  ('FEEDBACK_REQUEST'),
  ('ADMIN_MESSAGE'),
  ('ORGANIZER_DAILY_SALES_SUMMARY'),
  ('ORGANIZATION_CHANGES_REQUESTED'),
  ('ORGANIZER_ANNOUNCEMENT');

INSERT INTO etg_rollback.parked_notification (id, type, row)
SELECT n.id, n.type::text, to_jsonb(n)
FROM "Notification" n
WHERE n.type::text IN (SELECT t FROM park_types)
ON CONFLICT (id) DO NOTHING;

INSERT INTO etg_rollback.parked_notification_delivery (id, notification_id, row)
SELECT d.id, d."notificationId", to_jsonb(d)
FROM "NotificationDelivery" d
WHERE d."notificationId" IN (SELECT id FROM etg_rollback.parked_notification)
ON CONFLICT (id) DO NOTHING;

INSERT INTO etg_rollback.parked_notification_preference (id, type, row)
SELECT p.id, p.type::text, to_jsonb(p)
FROM "NotificationPreference" p
WHERE p.type::text IN (SELECT t FROM park_types)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS etg_rollback.parked_feedback (
  id text PRIMARY KEY,
  kind text NOT NULL,
  row jsonb NOT NULL,
  parked_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO etg_rollback.parked_feedback (id, kind, row)
SELECT f.id, f.kind::text, to_jsonb(f)
FROM "Feedback" f
WHERE f.kind::text IN ('ACCOUNT_DELETION', 'EVENT_CHANGE')
ON CONFLICT (id) DO NOTHING;
DELETE FROM "Feedback" WHERE id IN (SELECT id FROM etg_rollback.parked_feedback);

-- Deliveries go with their notification (ON DELETE CASCADE), after being copied above.
DELETE FROM "Notification" WHERE id IN (SELECT id FROM etg_rollback.parked_notification);
DELETE FROM "NotificationPreference" WHERE id IN (SELECT id FROM etg_rollback.parked_notification_preference);

-- Proof, for the release log: nothing of these types is left where the old release looks.
SELECT 'live rows of parked types (must be 0)' AS check,
       (SELECT count(*) FROM "Notification" WHERE type::text IN (SELECT t FROM park_types))
     + (SELECT count(*) FROM "NotificationPreference" WHERE type::text IN (SELECT t FROM park_types)) AS n
UNION ALL
SELECT 'parked notifications', count(*) FROM etg_rollback.parked_notification
UNION ALL
SELECT 'parked deliveries', count(*) FROM etg_rollback.parked_notification_delivery
UNION ALL
SELECT 'parked preferences', count(*) FROM etg_rollback.parked_notification_preference
UNION ALL
SELECT 'live feedback rows of parked kinds (must be 0)',
       (SELECT count(*) FROM "Feedback" WHERE kind::text IN ('ACCOUNT_DELETION', 'EVENT_CHANGE'))
UNION ALL
SELECT 'parked feedback', count(*) FROM etg_rollback.parked_feedback;

COMMIT;
