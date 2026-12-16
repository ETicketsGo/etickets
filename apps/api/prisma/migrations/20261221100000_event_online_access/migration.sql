-- The join link of an online or hybrid event (EVT-07). Additive only: one new table, nothing
-- existing changes. Its own table rather than a column on "Event", so no existing read of an
-- event row can carry the link into a public response.
CREATE TABLE "EventOnlineAccess" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "joinUrl" TEXT NOT NULL,
    "instructions" TEXT,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventOnlineAccess_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EventOnlineAccess_eventId_key" ON "EventOnlineAccess"("eventId");

ALTER TABLE "EventOnlineAccess" ADD CONSTRAINT "EventOnlineAccess_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
