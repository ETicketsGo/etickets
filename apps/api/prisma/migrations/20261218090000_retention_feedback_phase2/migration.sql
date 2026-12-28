-- Retention and feedback, phase 2. Additive only: two columns with defaults, three enum values.
-- The previous release never reads them; nothing writes them until FEEDBACK_REQUESTS_ENABLED,
-- EXIT_FEEDBACK_ENABLED or ADMIN_DIRECT_EMAIL_ENABLED is switched on.

-- "How was it?" send failures are recorded and capped, so persistent failures cannot starve
-- the queue.
ALTER TABLE "EventFeedbackRequest" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "EventFeedbackRequest" ADD COLUMN "lastError" TEXT;

-- Why people delete their account, and why organizers cancel, delete or pause events.
ALTER TYPE "FeedbackKind" ADD VALUE IF NOT EXISTS 'ACCOUNT_DELETION';
ALTER TYPE "FeedbackKind" ADD VALUE IF NOT EXISTS 'EVENT_CHANGE';

-- A personal service email from an administrator to one person.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ADMIN_MESSAGE';
