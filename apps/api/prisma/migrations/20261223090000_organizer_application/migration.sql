-- Organizer application: registering an account and applying for approval become two steps.
-- Additive only: four nullable columns and one enum value. No existing row is changed, so every
-- organization keeps its status (APPROVED stays APPROVED), and a rollback of the API leaves the
-- columns unused.

-- When the organizer sent a complete application for approval. Null = not sent (or sent back).
ALTER TABLE "Organization" ADD COLUMN "submittedForReviewAt" TIMESTAMP(3);
-- The corrections a reviewer asked for, per checklist item: [{ key, note }].
ALTER TABLE "Organization" ADD COLUMN "reviewCorrections" JSONB;
ALTER TABLE "Organization" ADD COLUMN "correctionsRequestedAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "correctionsRequestedByUserId" TEXT;

-- The organizer is told what to correct, with a link to each item.
ALTER TYPE "NotificationType" ADD VALUE 'ORGANIZATION_CHANGES_REQUESTED';
