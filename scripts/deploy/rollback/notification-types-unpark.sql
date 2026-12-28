-- ROLLBACK HELPER: put parked notification rows back, AFTER rolling forward again.
--
-- The reverse of notification-types-park.sql. Run only once the api and worker are on a release
-- that knows every parked type again; on the older release the restored rows break the same
-- queries the park was protecting.
--
--   psql -v ON_ERROR_STOP=1 -U postgres -d railway -f notification-types-unpark.sql
--
-- Rows are restored exactly as parked. A row that can no longer go back (a conflict on a unique
-- key, e.g. the same dedupe key written again meanwhile) stays parked and is counted below, for a
-- person to look at; it is never overwritten.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO "Notification"
SELECT (jsonb_populate_record(NULL::"Notification", row)).*
FROM etg_rollback.parked_notification
ON CONFLICT DO NOTHING;

INSERT INTO "NotificationDelivery"
SELECT (jsonb_populate_record(NULL::"NotificationDelivery", d.row)).*
FROM etg_rollback.parked_notification_delivery d
WHERE EXISTS (SELECT 1 FROM "Notification" n WHERE n.id = d.notification_id)
ON CONFLICT DO NOTHING;

INSERT INTO "NotificationPreference"
SELECT (jsonb_populate_record(NULL::"NotificationPreference", row)).*
FROM etg_rollback.parked_notification_preference
ON CONFLICT DO NOTHING;

-- Exit feedback parked by the same script (created there; IF NOT EXISTS for older parks).
CREATE TABLE IF NOT EXISTS etg_rollback.parked_feedback (
  id text PRIMARY KEY,
  kind text NOT NULL,
  row jsonb NOT NULL,
  parked_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO "Feedback"
SELECT (jsonb_populate_record(NULL::"Feedback", row)).*
FROM etg_rollback.parked_feedback
ON CONFLICT DO NOTHING;
DELETE FROM etg_rollback.parked_feedback p
WHERE EXISTS (SELECT 1 FROM "Feedback" x WHERE x.id = p.id);

DELETE FROM etg_rollback.parked_notification_delivery d
WHERE EXISTS (SELECT 1 FROM "NotificationDelivery" x WHERE x.id = d.id);
DELETE FROM etg_rollback.parked_notification p
WHERE EXISTS (SELECT 1 FROM "Notification" x WHERE x.id = p.id)
  AND NOT EXISTS (SELECT 1 FROM etg_rollback.parked_notification_delivery d WHERE d.notification_id = p.id);
DELETE FROM etg_rollback.parked_notification_preference p
WHERE EXISTS (SELECT 1 FROM "NotificationPreference" x WHERE x.id = p.id);

SELECT 'still parked notifications (expect 0)' AS check, count(*) AS n FROM etg_rollback.parked_notification
UNION ALL
SELECT 'still parked deliveries (expect 0)', count(*) FROM etg_rollback.parked_notification_delivery
UNION ALL
SELECT 'still parked preferences (expect 0)', count(*) FROM etg_rollback.parked_notification_preference
UNION ALL
SELECT 'still parked feedback (expect 0)', count(*) FROM etg_rollback.parked_feedback;

COMMIT;
