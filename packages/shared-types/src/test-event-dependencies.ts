/**
 * Test events: what still points at an event, and what a super admin may therefore do with it.
 *
 * ── ONE DEFINITION, THREE READERS ────────────────────────────────────────────────────
 * The admin API's dependency panel, its archive and permanent-delete guards (re-checked inside
 * the transaction) and the read-only ops script (`scripts/ops/test-event-candidates.mjs`) all
 * count with `TEST_EVENT_DEPENDENCY_SQL` and decide with `testEventVerdict`. A count added here
 * reaches all three at once, so the panel can never say "deletable" for an event the delete
 * would refuse, or the other way round.
 *
 * ── THE TWO VERDICTS ─────────────────────────────────────────────────────────────────
 *  - DELETABLE: nothing at all refers to the event but its own set-up (dates, ticket types,
 *    stock, seats, images, add-ons). Removing the row loses no record of anybody.
 *  - ARCHIVE_ONLY: something does - a booking (even an expired hold), a payment, a refund, a
 *    receipt or credit note, a settlement or payout line, a check-in, a dispute, a review, an
 *    offline door record, a campaign or a fee rule. Those are records of people and money, so
 *    the event can only be archived: hidden everywhere operational, kept in finance.
 *
 * ── WHAT STOPS AN ARCHIVE ────────────────────────────────────────────────────────────
 * Archiving is not allowed while money or a sale is in motion: a date still to come with sales
 * live, a payment not finished, a booking hold, a refund not finished or failed, a late capture
 * nobody has decided, an open dispute, a settlement still to be paid, or a payout not yet paid
 * or failed - and never for a CANCELLED event, whose money belongs to its buyers. Each of
 * those needs the event visible to the people who finish it.
 *
 * There is no waitlist table in the schema; when one is added it belongs in this list.
 */

/** Counts that make an event ARCHIVE_ONLY. Every one of them is a record to keep. */
export const TEST_EVENT_DEPENDENCIES = [
  'bookings',
  'tickets',
  'payments',
  'refunds',
  'receipts',
  'creditNotes',
  'settlements',
  'payouts',
  'payoutAllocations',
  'checkIns',
  'disputes',
  'reviews',
  'lateCaptures',
  'offlineDoorRecords',
  'campaigns',
  'feePolicies',
] as const;
export type TestEventDependency = (typeof TEST_EVENT_DEPENDENCIES)[number];

/** Counts that stop an archive until they are finished. */
export const TEST_EVENT_IN_FLIGHT = [
  'liveSalesShows',
  'pendingPayments',
  'heldBookings',
  'openRefunds',
  'undecidedLateCaptures',
  'openDisputes',
  'unsettledSettlements',
  'unpaidPayouts',
] as const;
export type TestEventInFlight = (typeof TEST_EVENT_IN_FLIGHT)[number];

export type TestEventCounts = Record<TestEventDependency | TestEventInFlight, number>;

/** The words for each count, for the admin panel and the ops script. Plain ASCII. */
export const TEST_EVENT_COUNT_WORDS: Record<TestEventDependency | TestEventInFlight, string> = {
  bookings: 'Bookings (any status, holds included)',
  tickets: 'Tickets',
  payments: 'Payments',
  refunds: 'Refunds',
  receipts: 'Receipts and tax invoices',
  creditNotes: 'Credit notes',
  settlements: 'Settlements',
  payouts: 'Payouts',
  payoutAllocations: 'Payout lines',
  checkIns: 'Check-ins',
  disputes: 'Disputes',
  reviews: 'Reviews',
  lateCaptures: 'Late payments',
  offlineDoorRecords: 'Offline door records (activations, reconciliations, drills, alerts)',
  campaigns: 'Campaigns',
  feePolicies: 'Event fee rules',
  liveSalesShows: 'Dates still to come with sales live',
  pendingPayments: 'Payments not finished',
  heldBookings: 'Bookings waiting for payment',
  openRefunds: 'Refunds not finished (failed ones included)',
  undecidedLateCaptures: 'Late payments nobody has settled',
  openDisputes: 'Open disputes',
  unsettledSettlements: 'Settlements still to be paid',
  unpaidPayouts: 'Payouts not yet paid (failed ones included)',
};

export type TestEventVerdictCode = 'DELETABLE' | 'ARCHIVE_ONLY';

/** Why a cancelled event is not archived (see `testEventVerdict`). */
export const CANCELLED_BLOCKER =
  'The event was cancelled: its money is owed back to buyers, so it cannot be archived';

export interface TestEventVerdict {
  verdict: TestEventVerdictCode;
  /** Why it cannot be deleted: one line per dependency with a count. Empty when DELETABLE. */
  reasons: string[];
  /** Why it cannot be archived right now: one line per in-flight count. */
  archiveBlockers: string[];
  canArchive: boolean;
  canDelete: boolean;
}

/**
 * The verdict for one event's counts. `archived` events can still be deleted when nothing
 * refers to them; `testMarked` is required for both actions, so an unmarked event is never
 * removed by this tool however empty it is.
 */
export function testEventVerdict(
  counts: TestEventCounts,
  opts: { testMarked: boolean; archived: boolean; status?: string },
): TestEventVerdict {
  const reasons = TEST_EVENT_DEPENDENCIES.filter((k) => (counts[k] ?? 0) > 0).map(
    (k) => `${TEST_EVENT_COUNT_WORDS[k]}: ${counts[k]}`,
  );
  const archiveBlockers = TEST_EVENT_IN_FLIGHT.filter((k) => (counts[k] ?? 0) > 0).map(
    (k) => `${TEST_EVENT_COUNT_WORDS[k]}: ${counts[k]}`,
  );
  /*
    A CANCELLED event is never archived here. The ledger pays out ARCHIVED events as finished
    (payouts.service), while a cancelled event's money is owed back to its buyers: archiving it
    would turn refunds into the organizer's payout.
  */
  if (opts.status === 'CANCELLED') archiveBlockers.unshift(CANCELLED_BLOCKER);
  const verdict: TestEventVerdictCode = reasons.length === 0 ? 'DELETABLE' : 'ARCHIVE_ONLY';
  return {
    verdict,
    reasons,
    archiveBlockers,
    canArchive: opts.testMarked && !opts.archived && archiveBlockers.length === 0,
    canDelete: opts.testMarked && verdict === 'DELETABLE',
  };
}

/** Normalise a raw SQL row (bigint or string counts) into numbers, missing keys as zero. */
export function testEventCountsFromRow(row: Record<string, unknown> | undefined): TestEventCounts {
  const out = {} as TestEventCounts;
  for (const k of [...TEST_EVENT_DEPENDENCIES, ...TEST_EVENT_IN_FLIGHT]) {
    out[k] = Number(row?.[k] ?? 0);
  }
  return out;
}

/** Least characters a reason for archiving or deleting must have. */
export const TEST_EVENT_REASON_MIN = 10;

/**
 * One row of counts for one event. `$1` is the event id, `$2` is "now" as a timestamp.
 *
 * Every count is a SELECT; the statement writes nothing and is safe inside
 * `BEGIN TRANSACTION READ ONLY`. Joins follow the event's own dates and bookings, so a row that
 * names a booking of the event counts even when it carries no event id of its own.
 */
export const TEST_EVENT_DEPENDENCY_SQL = `
WITH b AS (SELECT id, status FROM "Booking" WHERE "eventId" = $1),
     s AS (SELECT id, status, "endsAt" FROM "EventSession" WHERE "eventId" = $1),
     e AS (SELECT status FROM "Event" WHERE id = $1)
SELECT
  (SELECT COUNT(*) FROM b)::int AS "bookings",
  (SELECT COUNT(*) FROM "Ticket" t WHERE t."eventSessionId" IN (SELECT id FROM s)
      OR t."bookingId" IN (SELECT id FROM b))::int AS "tickets",
  (SELECT COUNT(*) FROM "Payment" p WHERE p."bookingId" IN (SELECT id FROM b))::int AS "payments",
  (SELECT COUNT(*) FROM "Refund" r WHERE r."bookingId" IN (SELECT id FROM b))::int AS "refunds",
  (SELECT COUNT(*) FROM "Receipt" rc WHERE rc."bookingId" IN (SELECT id FROM b)
      AND rc.kind <> 'CREDIT_NOTE')::int AS "receipts",
  (SELECT COUNT(*) FROM "Receipt" rc WHERE rc."bookingId" IN (SELECT id FROM b)
      AND rc.kind = 'CREDIT_NOTE')::int AS "creditNotes",
  (SELECT COUNT(*) FROM "Settlement" st WHERE st."eventId" = $1)::int AS "settlements",
  (SELECT COUNT(*) FROM "Payout" po WHERE po."eventId" = $1)::int AS "payouts",
  (SELECT COUNT(*) FROM "PayoutAllocation" pa WHERE pa."eventId" = $1
      OR pa."bookingId" IN (SELECT id FROM b))::int AS "payoutAllocations",
  (SELECT COUNT(*) FROM "CheckIn" c WHERE c."eventSessionId" IN (SELECT id FROM s))::int AS "checkIns",
  (SELECT COUNT(*) FROM "Dispute" d WHERE d."eventId" = $1
      OR d."bookingId" IN (SELECT id FROM b))::int AS "disputes",
  (SELECT COUNT(*) FROM "Review" rv WHERE rv."eventId" = $1)::int AS "reviews",
  (SELECT COUNT(*) FROM "LateCapture" lc WHERE lc."bookingId" IN (SELECT id FROM b))::int AS "lateCaptures",
  ((SELECT COUNT(*) FROM "OfflineActivation" oa WHERE oa."eventId" = $1)
    + (SELECT COUNT(*) FROM "OfflineReconciliationRecord" orr WHERE orr."eventId" = $1
        OR orr."eventSessionId" IN (SELECT id FROM s))
    + (SELECT COUNT(*) FROM "OfflineDrillRun" odr WHERE odr."eventId" = $1
        OR odr."eventSessionId" IN (SELECT id FROM s))
    + (SELECT COUNT(*) FROM "OfflineAlertAck" oaa
        WHERE oaa."eventSessionId" IN (SELECT id FROM s)))::int AS "offlineDoorRecords",
  (SELECT COUNT(*) FROM "Campaign" cp WHERE cp."eventId" = $1)::int AS "campaigns",
  (SELECT COUNT(*) FROM "PlatformFeePolicy" fp WHERE fp."eventId" = $1)::int AS "feePolicies",
  (SELECT COUNT(*) FROM s WHERE s.status = 'SCHEDULED' AND s."endsAt" > $2
      AND (SELECT status FROM e) IN ('PUBLISHED', 'SOLD_OUT'))::int AS "liveSalesShows",
  (SELECT COUNT(*) FROM "Payment" p WHERE p."bookingId" IN (SELECT id FROM b)
      AND p.status IN ('REQUIRES_PAYMENT', 'PROCESSING', 'AUTHORIZED'))::int AS "pendingPayments",
  (SELECT COUNT(*) FROM b WHERE b.status = 'PENDING_PAYMENT')::int AS "heldBookings",
  (SELECT COUNT(*) FROM "Refund" r WHERE r."bookingId" IN (SELECT id FROM b)
      AND r.status IN ('REQUESTED', 'APPROVED', 'PROCESSING', 'FAILED'))::int AS "openRefunds",
  (SELECT COUNT(*) FROM "LateCapture" lc WHERE lc."bookingId" IN (SELECT id FROM b)
      AND lc.state IN ('DETECTED', 'AWAITING_DECISION', 'REFUND_SENDING', 'REFUND_PENDING',
                       'REFUND_FAILED', 'MANUAL_REVIEW'))::int AS "undecidedLateCaptures",
  (SELECT COUNT(*) FROM "Dispute" d WHERE (d."eventId" = $1 OR d."bookingId" IN (SELECT id FROM b))
      AND d.status IN ('NEEDS_RESPONSE', 'UNDER_REVIEW'))::int AS "openDisputes",
  (SELECT COUNT(*) FROM "Settlement" st WHERE st."eventId" = $1 AND st."payableMinor" > 0
      AND st.status IN ('PENDING', 'HELD', 'ELIGIBLE', 'APPROVED', 'TRANSFER_PROCESSING',
                        'BLOCKED', 'FAILED'))::int AS "unsettledSettlements",
  ((SELECT COUNT(*) FROM "Payout" po WHERE po."eventId" = $1
      AND po.status IN ('PENDING', 'SCHEDULED', 'FAILED'))
    + (SELECT COUNT(DISTINCT pa."payoutId") FROM "PayoutAllocation" pa
        JOIN "Payout" po ON po.id = pa."payoutId"
        WHERE (pa."eventId" = $1 OR pa."bookingId" IN (SELECT id FROM b))
          AND po.status IN ('PENDING', 'SCHEDULED', 'FAILED')
          AND (po."eventId" IS NULL OR po."eventId" <> $1)))::int AS "unpaidPayouts"
`;
