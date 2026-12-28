-- Automatic payouts: READ-ONLY eligibility report. Safe on PRODUCTION.
--
-- Run (read-only session; nothing can be written):
--   psql ... -v ON_ERROR_STOP=1 -f scripts/finance/automatic-payout-eligibility.sql
-- or via Railway SSH:
--   ssh ... 'psql -U postgres -d railway -At' < scripts/finance/automatic-payout-eligibility.sql
--
-- What it answers (docs/finance/AUTOMATED-PAYOUTS.md, "Existing records"):
--   1. Which organizers COULD be switched to automatic payouts (provider account verified).
--   2. Every event that already has a manual payout claim (payout, allocation or external
--      payment). These are never paid automatically, whatever is switched on.
--   3. Outstanding (sold, not yet paid out) organizer money per event. Listed for the operator to
--      pay MANUALLY; automatic payouts only ever apply to events whose first sale comes AFTER an
--      organizer is switched on, so none of these rows will be picked up.
--   4. After the migration: settlements by payout mode (expects AUTOMATIC = 0 until someone opts in).
--
-- Works before and after migration 20261223090000_automated_payouts (section 4 is skipped
-- before it).

SET default_transaction_read_only = on;
\pset footer off

\echo '== 1. Provider accounts (could be switched on only when verified) =='
SELECT o.name AS organizer, a.provider, a."onboardingStatus" AS onboarding,
       a."payoutsEnabled" AS payouts_enabled,
       (a."providerAccountId" IS NOT NULL AND a."onboardingStatus" = 'ENABLED'
        AND (a.provider = 'razorpay' OR a."payoutsEnabled")) AS verified
FROM "OrganizerPaymentAccount" a JOIN "Organization" o ON o.id = a."organizationId"
ORDER BY verified DESC, o.name;

\echo '== 2. Events with a manual payout claim (never automatic) =='
SELECT o.name AS organizer, e.title AS event, p.status AS payout_status, p.currency,
       p."netMinor" AS payout_net_minor, (x."payoutId" IS NOT NULL) AS external_payment,
       p."allocatedFrom" IS NULL AS legacy_unallocated
FROM "Payout" p
JOIN "Organization" o ON o.id = p."organizationId"
LEFT JOIN "ExternalPayoutRecord" x ON x."payoutId" = p.id
LEFT JOIN LATERAL (
  SELECT DISTINCT pa."eventId" FROM "PayoutAllocation" pa WHERE pa."payoutId" = p.id
) al ON TRUE
LEFT JOIN "Event" e ON e.id = COALESCE(p."eventId", al."eventId")
WHERE p.status IN ('PENDING', 'SCHEDULED', 'PAID')
ORDER BY o.name, e.title;

\echo '== 3. Outstanding organizer money per event (pay manually; never auto-migrated) =='
WITH captured AS (
  SELECT b."eventId", upper(py.currency) AS currency,
         sum(py."organizerNetMinor") AS organizer_net_minor,
         count(*) AS payments
  FROM "Payment" py JOIN "Booking" b ON b.id = py."bookingId"
  WHERE py.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED')
  GROUP BY 1, 2
), allocated AS (
  SELECT pa."eventId", upper(pa.currency) AS currency, sum(pa."allocatedNetMinor") AS allocated_minor
  FROM "PayoutAllocation" pa JOIN "Payout" p ON p.id = pa."payoutId"
  WHERE p.status IN ('PENDING', 'SCHEDULED', 'PAID')
  GROUP BY 1, 2
)
SELECT o.name AS organizer, e.title AS event, e.status AS event_status, c.currency,
       c.payments, c.organizer_net_minor, COALESCE(s."refundsMinor", 0) AS refunds_minor,
       COALESCE(a.allocated_minor, 0) AS in_manual_payouts_minor,
       c.organizer_net_minor - COALESCE(s."refundsMinor", 0) - COALESCE(a.allocated_minor, 0)
         AS outstanding_minor_estimate,
       s.status AS settlement_status
FROM captured c
JOIN "Event" e ON e.id = c."eventId"
JOIN "Organization" o ON o.id = e."organizationId"
LEFT JOIN "Settlement" s ON s."eventId" = c."eventId" AND upper(s.currency) = c.currency
LEFT JOIN allocated a ON a."eventId" = c."eventId" AND a.currency = c.currency
ORDER BY outstanding_minor_estimate DESC, o.name;

\echo '== 4. Settlements by payout mode (after the migration only) =='
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_name = 'Settlement' AND column_name = 'payoutMode'
) THEN 'payoutMode column present' ELSE 'payoutMode column absent (migration not applied): every settlement is MANUAL' END AS state;
SELECT format('SELECT "payoutMode", status, count(*) FROM "Settlement" GROUP BY 1, 2 ORDER BY 1, 2')
WHERE EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_name = 'Settlement' AND column_name = 'payoutMode'
) \gexec
