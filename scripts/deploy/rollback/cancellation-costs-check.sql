-- ROLLBACK HELPER (READ ONLY): money the older release cannot see.
--
-- Why: from 20261212180000 (#770) the api records who bears a cancellation's processing fee
-- (CancellationProcessingCost) and how much of the organizer's own fee went back to the buyer
-- (Refund.organizerFeeReturnedMinor). A release older than that ignores both when it computes
-- payouts and reports. Refunds are safe either way: the older release opens a cancellation refund
-- only for a booking with no refund at all, so nothing is refunded twice.
--
-- What can go wrong while rolled back: a payout run from the older release pays an organizer
-- WITHOUT deducting the costs listed below (the organizer is overpaid by at most that amount).
-- Nothing is lost: the rows stay, and after rolling forward the next payout deducts them once.
--
-- When: before and during any rollback of api/worker below 20261212180000. Before paying any
-- organization listed here from the older release, deduct its total by hand or wait for the
-- roll-forward. Run with errors fatal; it opens a READ ONLY transaction and changes nothing:
--   psql -v ON_ERROR_STOP=1 -U postgres -d railway -f cancellation-costs-check.sql
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

-- 1. Costs the organizer bears or may bear, per organization and currency (minor units).
SELECT o.name AS organization, c.currency, c.status::text AS status,
       count(*) AS bookings, coalesce(sum(c."amountMinor"), 0) AS amount_minor
FROM "CancellationProcessingCost" c
JOIN "Organization" o ON o.id = c."organizationId"
WHERE c.status::text IN ('CHARGED', 'PENDING', 'UNDECIDED')
GROUP BY o.name, c.currency, c.status
ORDER BY o.name, c.currency, c.status;

-- 2. Organizer fees handed back to buyers on cancellation, which older reports do not subtract.
SELECT o.name AS organization, b.currency, count(*) AS refunds,
       sum(r."organizerFeeReturnedMinor") AS organizer_fee_returned_minor
FROM "Refund" r
JOIN "Booking" b ON b.id = r."bookingId"
JOIN "Event" e ON e.id = b."eventId"
JOIN "Organization" o ON o.id = e."organizationId"
WHERE r."organizerFeeReturnedMinor" > 0
GROUP BY o.name, b.currency
ORDER BY o.name, b.currency;

-- 3. Absorbed costs (ETicketsGo bears them): no organizer impact, listed for the record.
SELECT c.currency, count(*) AS bookings, coalesce(sum(c."amountMinor"), 0) AS absorbed_minor
FROM "CancellationProcessingCost" c
WHERE c.status::text = 'ABSORBED'
GROUP BY c.currency;

ROLLBACK;
