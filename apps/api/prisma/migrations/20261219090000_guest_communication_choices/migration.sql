-- Optional email choices for guest buyers. Additive only: new nullable columns, two unique
-- indexes that lead with a new column, and one NOT NULL dropped on a table nothing writes to
-- while FEEDBACK_REQUESTS_ENABLED is off. No existing row changes. The previous release never
-- reads the new columns, and never sees a row with a null "userId" (only guest requests have
-- one, and only this release writes them).

-- The evidence of a choice: which booking, which words, in which language.
ALTER TABLE "CommunicationConsent" ADD COLUMN "bookingId" TEXT;
ALTER TABLE "CommunicationConsent" ADD COLUMN "wordingVersion" TEXT;
ALTER TABLE "CommunicationConsent" ADD COLUMN "wordingText" TEXT;
ALTER TABLE "CommunicationConsent" ADD COLUMN "locale" TEXT;
-- One guest-checkout choice per booking and purpose, so two racing requests write one row.
-- Every existing row has a null "bookingId", and NULLs are distinct, so nothing can conflict.
CREATE UNIQUE INDEX "CommunicationConsent_bookingId_purpose_key" ON "CommunicationConsent"("bookingId", "purpose");

-- "How was it?" for guests who opted in: a request row keyed by the booking, not an account.
ALTER TABLE "EventFeedbackRequest" ALTER COLUMN "userId" DROP NOT NULL;
ALTER TABLE "EventFeedbackRequest" ADD COLUMN "bookingId" TEXT;
ALTER TABLE "EventFeedbackRequest" ADD COLUMN "guestRating" INTEGER;
ALTER TABLE "EventFeedbackRequest" ADD COLUMN "guestComment" TEXT;
CREATE UNIQUE INDEX "EventFeedbackRequest_bookingId_key" ON "EventFeedbackRequest"("bookingId");
