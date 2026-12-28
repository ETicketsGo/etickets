-- ROLLBACK HELPER (READ ONLY): cancellation money an older release does not see.
--
-- Why: from 20261212180000 (#770) payouts account for two things a release older than that
-- (e.g. 4592c73f) ignores:
--   1. CancellationProcessingCost - the provider fee an organizer bears on a cancellation.
--      Main DEDUCTS a CHARGED cost from the organizer, and HOLDS a booking whose cost is still
--      PENDING or UNDECIDED out of payouts. The older release does neither.
--   2. Refund.organizerFeeReturnedMinor - the platform fee ETicketsGo took from the organizer,
--      returned to the organizer when the booking is cancelled. Main takes it OFF the organizer's
--      refund share. The older release does not, so it charges the organizer that amount too much.
-- Refunds themselves are safe: the older release opens a cancellation refund only for a booking
-- with no refund at all, so nothing is refunded twice.
--
-- While rolled back, before paying any organization listed below from the older release:
--   query 1 -> DEDUCT these amounts from what the older release says is owed;
--   query 2 -> HOLD these bookings (amount not known yet); do not pay them;
--   query 3 -> ADD these amounts back to what the older release says is owed.
-- Or simply hold those organizations' payouts until the roll-forward. Main recomputes payouts
-- from the refund and cost rows (not from settlement entries written while rolled back), so the
-- first payout after the roll-forward corrects any difference once.
--
-- Run with errors fatal; it opens a READ ONLY transaction and changes nothing:
--   psql -v ON_ERROR_STOP=1 -U postgres -d railway -f cancellation-costs-check.sql
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

-- 1. DEDUCT: charged costs the organizer bears (minor units).
SELECT o.name AS organization, c.currency, count(*) AS bookings,
       sum(c."amountMinor") AS deduct_minor
FROM "CancellationProcessingCost" c
JOIN "Organization" o ON o.id = c."organizationId"
WHERE c.status::text = 'CHARGED'
GROUP BY o.name, c.currency
ORDER BY o.name, c.currency;

-- 2. HOLD: bookings whose cost is not settled yet. Main keeps them out of payouts.
SELECT o.name AS organization, c.currency, c.status::text AS status, c."bookingId" AS booking_id
FROM "CancellationProcessingCost" c
JOIN "Organization" o ON o.id = c."organizationId"
WHERE c.status::text IN ('PENDING', 'UNDECIDED')
ORDER BY o.name, c.currency, c.status;

-- 3. ADD BACK: organizer fees returned to the organizer on completed cancellation refunds.
SELECT o.name AS organization, b.currency, count(*) AS refunds,
       sum(r."organizerFeeReturnedMinor") AS add_back_minor
FROM "Refund" r
JOIN "Booking" b ON b.id = r."bookingId"
JOIN "Event" e ON e.id = b."eventId"
JOIN "Organization" o ON o.id = e."organizationId"
WHERE r."organizerFeeReturnedMinor" > 0 AND r.status::text = 'COMPLETED'
GROUP BY o.name, b.currency
ORDER BY o.name, b.currency;

-- 4. For the record: costs ETicketsGo absorbed. No organizer impact.
SELECT c.currency, count(*) AS bookings, coalesce(sum(c."amountMinor"), 0) AS absorbed_minor
FROM "CancellationProcessingCost" c
WHERE c.status::text = 'ABSORBED'
GROUP BY c.currency;

ROLLBACK;
