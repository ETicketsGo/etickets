-- Event lifecycle: an organizer's "delete" of an event the platform team has seen becomes an
-- archive, and admins are told about cancellations, archives, pauses and reschedules.
-- Additive only: one enum value and three nullable columns. No existing row is changed, and
-- the previous release never reads the new columns or writes the new type.
-- Code older than this cannot read notification rows of the new type (see LATE_PAYMENT_UPDATE).

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EVENT_LIFECYCLE_CHANGED';

-- AlterTable
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "archivedByUserId" TEXT;
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "archiveReason" TEXT;
