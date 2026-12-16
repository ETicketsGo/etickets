-- Additive only: one new notification type for the organizer daily sales summary.
-- Nothing is sent until ORGANIZER_DAILY_SALES_SUMMARY_ENABLED is "true". The previous release
-- never reads the value, so a rollback of the API is safe.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ORGANIZER_DAILY_SALES_SUMMARY';
