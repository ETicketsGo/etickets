-- Additive only: follower push announcements ("Tell your followers").
-- A new notification type, one new enum and one new table. Nothing is sent until
-- FOLLOWER_PUSH_ANNOUNCEMENTS_ENABLED is "true". The previous release never reads any of it,
-- so a rollback of the API is safe.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ORGANIZER_ANNOUNCEMENT';

CREATE TYPE "OrganizerAnnouncementStatus" AS ENUM ('SCHEDULED', 'QUEUED', 'SKIPPED');

CREATE TABLE "OrganizerAnnouncement" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "status" "OrganizerAnnouncementStatus" NOT NULL DEFAULT 'SCHEDULED',
  "sendAt" TIMESTAMP(3) NOT NULL,
  "eligibleAtConfirm" INTEGER NOT NULL,
  "queuedCount" INTEGER,
  "queuedAt" TIMESTAMP(3),
  "skipReason" TEXT,
  "requestedByUserId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OrganizerAnnouncement_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OrganizerAnnouncement_eventId_key" ON "OrganizerAnnouncement"("eventId");
CREATE INDEX "OrganizerAnnouncement_organizationId_createdAt_idx" ON "OrganizerAnnouncement"("organizationId", "createdAt");
CREATE INDEX "OrganizerAnnouncement_status_sendAt_idx" ON "OrganizerAnnouncement"("status", "sendAt");

ALTER TABLE "OrganizerAnnouncement" ADD CONSTRAINT "OrganizerAnnouncement_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
