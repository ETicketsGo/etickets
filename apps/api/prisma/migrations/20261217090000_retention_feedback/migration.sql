-- Customer and organizer retention + feedback, phase 1.
-- Additive only: one enum value and two new tables. The previous release never reads them,
-- and nothing writes to them until FEEDBACK_REQUESTS_ENABLED / ORGANIZER_PLATFORM_FEEDBACK_ENABLED
-- are switched on.

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'FEEDBACK_REQUEST';

-- CreateTable
CREATE TABLE "EventFeedbackRequest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "skippedReason" TEXT,
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventFeedbackRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizerPlatformFeedback" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "organizationId" TEXT NOT NULL,
    "score" INTEGER,
    "comment" TEXT,
    "dismissed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganizerPlatformFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EventFeedbackRequest_eventId_idx" ON "EventFeedbackRequest"("eventId");

-- CreateIndex
CREATE INDEX "EventFeedbackRequest_createdAt_idx" ON "EventFeedbackRequest"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EventFeedbackRequest_userId_eventId_key" ON "EventFeedbackRequest"("userId", "eventId");

-- CreateIndex
CREATE INDEX "OrganizerPlatformFeedback_userId_createdAt_idx" ON "OrganizerPlatformFeedback"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "OrganizerPlatformFeedback_createdAt_idx" ON "OrganizerPlatformFeedback"("createdAt");

-- AddForeignKey
ALTER TABLE "EventFeedbackRequest" ADD CONSTRAINT "EventFeedbackRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventFeedbackRequest" ADD CONSTRAINT "EventFeedbackRequest_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizerPlatformFeedback" ADD CONSTRAINT "OrganizerPlatformFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizerPlatformFeedback" ADD CONSTRAINT "OrganizerPlatformFeedback_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
