-- Marketing hub (additive): tracked share-link source on bookings, featured event requests.
ALTER TABLE "Booking" ADD COLUMN "source" TEXT;
CREATE INDEX "Booking_eventId_source_idx" ON "Booking"("eventId", "source");

ALTER TABLE "Event" ADD COLUMN "featuredFrom" TIMESTAMP(3), ADD COLUMN "featuredUntil" TIMESTAMP(3);

CREATE TYPE "FeaturedRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN');

CREATE TABLE "FeaturedEventRequest" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "status" "FeaturedRequestStatus" NOT NULL DEFAULT 'PENDING',
  "openEventId" TEXT,
  "preferredFrom" TIMESTAMP(3),
  "preferredUntil" TIMESTAMP(3),
  "note" TEXT,
  "requestedByUserId" TEXT NOT NULL,
  "decidedByUserId" TEXT,
  "decidedAt" TIMESTAMP(3),
  "decisionReason" TEXT,
  "approvedFrom" TIMESTAMP(3),
  "approvedUntil" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FeaturedEventRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FeaturedEventRequest_openEventId_key" ON "FeaturedEventRequest"("openEventId");
CREATE INDEX "FeaturedEventRequest_organizationId_createdAt_idx" ON "FeaturedEventRequest"("organizationId", "createdAt");
CREATE INDEX "FeaturedEventRequest_status_createdAt_idx" ON "FeaturedEventRequest"("status", "createdAt");
CREATE INDEX "FeaturedEventRequest_eventId_status_idx" ON "FeaturedEventRequest"("eventId", "status");

ALTER TABLE "FeaturedEventRequest" ADD CONSTRAINT "FeaturedEventRequest_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
