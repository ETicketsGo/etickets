/**
 * Which events look like TEST events, and what could be done with each?
 *
 * ── WHAT IT IS FOR ─────────────────────────────────────────────────────────────────
 * Before the owner flags, archives or deletes test events in the admin console (Events > an
 * event > Test event tools), this lists the candidates with the same verdict the console will
 * give: DELETABLE (nothing refers to it) or ARCHIVE_ONLY (with the reasons), and whether an
 * archive would be refused right now because something is still in flight.
 *
 * Candidates: every event already flagged as a test, plus any whose title or organizer name
 * reads like a test (test, demo, dummy, sample, rehearsal, qa). The name match is a hint for a
 * person to check, never a decision.
 *
 * ── IT NEVER WRITES ────────────────────────────────────────────────────────────────
 * One connection (`connection_limit=1`), one `BEGIN TRANSACTION READ ONLY`, SELECTs only, and a
 * ROLLBACK at the end. It checks `transaction_read_only` is on before reading anything and
 * stops if it is not. The counts come from `TEST_EVENT_DEPENDENCY_SQL` in shared-types, the
 * statement the admin API uses.
 *
 * It prints no buyer data: no names, emails or phone numbers - only event ids, titles,
 * organizer names, statuses and counts. It prints no credential.
 *
 *   npm run build --workspace @eticketsgo/shared-types
 *   DATABASE_URL=<read-only or ordinary URL> node scripts/ops/test-event-candidates.mjs [--json] [--flagged-only]
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const {
  TEST_EVENT_DEPENDENCY_SQL,
  testEventCountsFromRow,
  testEventVerdict,
} = require('@eticketsgo/shared-types');

/** One connection, so BEGIN, every SELECT and ROLLBACK run on the same session. */
export function singleConnectionUrl(raw) {
  const u = new URL(raw);
  u.searchParams.set('connection_limit', '1');
  return u.toString();
}

/** The words a test listing tends to carry. A hint only. */
export const TEST_NAME_PATTERN =
  '(^|[^a-z])(test|testing|demo|dummy|sample|rehearsal|qa)([^a-z]|$)';

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set.');
  const asJson = process.argv.includes('--json');
  const flaggedOnly = process.argv.includes('--flagged-only');
  const prisma = new PrismaClient({
    datasources: { db: { url: singleConnectionUrl(process.env.DATABASE_URL) } },
  });
  let began = false;
  try {
    await prisma.$executeRawUnsafe('BEGIN TRANSACTION READ ONLY');
    began = true;
    const [{ transaction_read_only: ro }] = await prisma.$queryRawUnsafe(
      'SHOW transaction_read_only',
    );
    if (ro !== 'on') throw new Error('The transaction is not read-only; stopping before any read.');

    const candidates = await prisma.$queryRawUnsafe(
      `SELECT e.id, e.title, e.status::text AS status, o.name AS organizer,
              e."testMarkedAt" IS NOT NULL AS "testMarked"
         FROM "Event" e JOIN "Organization" o ON o.id = e."organizationId"
        WHERE e."testMarkedAt" IS NOT NULL
           OR ($1::boolean = false AND (LOWER(e.title) ~ $2 OR LOWER(o.name) ~ $2))
        ORDER BY e."testMarkedAt" IS NOT NULL DESC, e."createdAt" ASC`,
      flaggedOnly,
      TEST_NAME_PATTERN,
    );

    const now = new Date();
    const rows = [];
    for (const c of candidates) {
      const [raw] = await prisma.$queryRawUnsafe(TEST_EVENT_DEPENDENCY_SQL, c.id, now);
      const counts = testEventCountsFromRow(raw);
      const v = testEventVerdict(counts, {
        testMarked: c.testMarked,
        archived: c.status === 'ARCHIVED',
      });
      rows.push({
        id: c.id,
        title: c.title,
        organizer: c.organizer,
        status: c.status,
        testMarked: c.testMarked,
        verdict: v.verdict,
        reasons: v.reasons,
        archiveBlockers: v.archiveBlockers,
      });
    }

    if (asJson) {
      console.log(JSON.stringify({ readOnly: true, at: now.toISOString(), events: rows }, null, 2));
    } else {
      console.log(`Test event candidates (read-only transaction, ${rows.length} found)\n`);
      for (const r of rows) {
        console.log(
          `${r.testMarked ? '[flagged]' : '[name match]'} ${r.verdict}  ${r.status}  ${r.id}  "${r.title}" (${r.organizer})`,
        );
        for (const reason of r.reasons) console.log(`    keeps: ${reason}`);
        for (const b of r.archiveBlockers) console.log(`    archive waits on: ${b}`);
      }
      if (rows.length === 0) console.log('None.');
    }
  } finally {
    if (began) await prisma.$executeRawUnsafe('ROLLBACK').catch(() => undefined);
    await prisma.$disconnect();
  }
}

// Run only when executed directly, so a test can import the helpers.
if (process.argv[1]?.endsWith('test-event-candidates.mjs')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
