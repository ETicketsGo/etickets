import { Prisma, WebhookProcessingStatus, type PrismaClient } from '@prisma/client';
import {
  fingerprintConfig,
  isKeyed,
  keyedFromLegacy,
  keyedFromLegacySql,
  type FingerprintConfig,
} from './recipient-fingerprint';
import { LEDGER_PREFIX } from './webhook/provider-event-ledger';

/**
 * Convert every stored recipient fingerprint from the old (unkeyed sha256) form to the keyed
 * form, WITHOUT the address or number: keyed = HMAC(key, old), see recipient-fingerprint.ts.
 *
 * ── WHAT IT TOUCHES ────────────────────────────────────────────────────────────────
 *   SuppressedDestination.destinationHash   bounces, complaints, SMS STOP (unique per channel+scope)
 *   OrganizerSuppression.destinationHash    per-organizer unsubscribes (unique per org+channel)
 *   CommunicationConsent.subjectHash        consent evidence (append-only; the row is otherwise kept)
 *   CampaignRecipient.emailHash             campaign recipients (unique per campaign)
 *   WebhookEvent notification:* payloads    `destinationRef.hashes` in delivery receipts
 * Only the fingerprint column (or the hashes inside the receipt payload). No row is deleted,
 * no reason, scope, timestamp, consent decision or lift is changed.
 *
 * ── SAFETY ─────────────────────────────────────────────────────────────────────────
 * - DRY RUN by default: counts only. Writes only with `apply`.
 * - Needs RECIPIENT_FINGERPRINT_KEY. Readers must already match both forms (the key set on the
 *   api AND worker) BEFORE this runs, or converted rows would stop matching.
 * - The four tables convert in ONE transaction: all or nothing.
 * - A row whose keyed twin already exists under the same unique key is NOT converted and is
 *   counted as a conflict for an operator; it still matches, because readers match both forms.
 * - Idempotent: an already-keyed value is skipped, so it is run again after WRITE=keyed to
 *   pick up anything written in the old form in between.
 * - Prints counts only: never a fingerprint, an address, a number or the key.
 *
 * ── ROLLBACK ───────────────────────────────────────────────────────────────────────
 * The conversion is one-way by design (an HMAC cannot be undone). Backing out is
 * RECIPIENT_FINGERPRINT_WRITE=legacy with the key kept: every reader still matches both forms.
 * Running code from before this change against converted rows would NOT match them; that
 * needs the pre-run backup's fingerprint columns restored.
 */

interface TableSpec {
  table: string;
  column: string;
  /** Columns that, with the fingerprint, form a unique key. Empty: none. */
  unique: string[];
}

export const REKEY_TABLES: readonly TableSpec[] = [
  { table: 'SuppressedDestination', column: 'destinationHash', unique: ['channel', 'scope'] },
  {
    table: 'OrganizerSuppression',
    column: 'destinationHash',
    unique: ['organizationId', 'channel'],
  },
  { table: 'CommunicationConsent', column: 'subjectHash', unique: [] },
  { table: 'CampaignRecipient', column: 'emailHash', unique: ['campaignId'] },
];

/** Receipts the processor or the replay may hold right now are left for the next run. */
const BUSY: WebhookProcessingStatus[] = [
  WebhookProcessingStatus.RECEIVED,
  WebhookProcessingStatus.PROCESSING,
];
const BATCH = 200;

export interface RekeyTableCount {
  /** Rows still in the old form before the run. */
  legacy: number;
  /** Of those, rows whose keyed twin already exists (left as they are). */
  conflicts: number;
  /** Rows converted (0 in a dry run). */
  converted: number;
}

export interface RekeySummary {
  dryRun: boolean;
  write: 'legacy' | 'keyed';
  tables: Record<string, RekeyTableCount>;
  receipts: {
    /** Receipt rows holding at least one old-form hash. */
    legacyRows: number;
    /** Of those, rows skipped because the processor holds them (next run). */
    busy: number;
    converted: number;
    skippedChangedMeanwhile: number;
  };
}

type Db = Pick<PrismaClient, '$transaction' | '$queryRaw' | '$executeRaw' | 'webhookEvent'>;
type Tx = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

const ident = (name: string) => Prisma.raw(`"${name.replace(/"/g, '')}"`);

function twinExists(t: TableSpec, key: Buffer): Prisma.Sql {
  const col = ident(t.column);
  const same = t.unique.map((u) => Prisma.sql` AND t2.${ident(u)} = t.${ident(u)}`);
  return Prisma.sql`EXISTS (SELECT 1 FROM ${ident(t.table)} t2
    WHERE t2.${col} = ${keyedFromLegacySql(Prisma.sql`t.${col}`, key)}${Prisma.join(
      same.length ? same : [Prisma.empty],
      '',
    )})`;
}

/** Test isolation only: restrict to these row ids. Production runs pass nothing. */
function idScope(onlyIds?: string[]): Prisma.Sql {
  return onlyIds
    ? Prisma.sql`AND t.id IN (${Prisma.join(onlyIds.length ? onlyIds : [''])})`
    : Prisma.empty;
}

async function countTable(db: Tx, t: TableSpec, key: Buffer, onlyIds?: string[]) {
  const col = ident(t.column);
  const [r] = await db.$queryRaw<{ legacy: number; conflicts: number }[]>(Prisma.sql`
    SELECT count(*)::int AS legacy,
           ${t.unique.length ? Prisma.sql`count(*) FILTER (WHERE ${twinExists(t, key)})::int` : Prisma.sql`0`} AS conflicts
    FROM ${ident(t.table)} t
    WHERE t.${col} NOT LIKE 'k1:%' ${idScope(onlyIds)}`);
  return r ?? { legacy: 0, conflicts: 0 };
}

async function convertTable(
  db: Tx,
  t: TableSpec,
  key: Buffer,
  onlyIds?: string[],
): Promise<number> {
  const col = ident(t.column);
  return db.$executeRaw(Prisma.sql`
    UPDATE ${ident(t.table)} t
    SET ${col} = ${keyedFromLegacySql(Prisma.sql`t.${col}`, key)}
    WHERE t.${col} NOT LIKE 'k1:%' ${idScope(onlyIds)}
      ${t.unique.length ? Prisma.sql`AND NOT ${twinExists(t, key)}` : Prisma.empty}`);
}

/** The receipt payload with every old-form hash keyed; `null` when nothing changes. */
export function rekeyReceiptPayload(payload: unknown, key: Buffer): Record<string, unknown> | null {
  const p = payload as { destinationRef?: { hashes?: Record<string, unknown> } } | null;
  const hashes = p?.destinationRef?.hashes;
  if (!hashes || typeof hashes !== 'object') return null;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [channel, value] of Object.entries(hashes)) {
    if (typeof value === 'string' && !isKeyed(value)) {
      next[channel] = keyedFromLegacy(value, key);
      changed = true;
    } else next[channel] = value;
  }
  if (!changed) return null;
  return {
    ...(p as Record<string, unknown>),
    destinationRef: { ...p!.destinationRef, hashes: next },
  };
}

export async function rekeyRecipientFingerprints(
  db: Db,
  apply: boolean,
  config: FingerprintConfig = fingerprintConfig(),
  /** Tests only: touch just these row ids (any table). */
  onlyIds?: string[],
): Promise<RekeySummary> {
  const key = config.key;
  if (!key) throw new Error('RECIPIENT_FINGERPRINT_KEY is not set: nothing can be rekeyed');

  const summary: RekeySummary = {
    dryRun: !apply,
    write: config.write,
    tables: {},
    receipts: { legacyRows: 0, busy: 0, converted: 0, skippedChangedMeanwhile: 0 },
  };

  await db.$transaction(
    async (tx) => {
      for (const t of REKEY_TABLES) {
        const c = await countTable(tx, t, key, onlyIds);
        summary.tables[t.table] = {
          ...c,
          converted: apply ? await convertTable(tx, t, key, onlyIds) : 0,
        };
      }
    },
    { timeout: 120_000 },
  );

  let cursor: string | undefined;
  for (;;) {
    const rows = await db.webhookEvent.findMany({
      where: {
        provider: { startsWith: LEDGER_PREFIX },
        ...(onlyIds ? { id: { in: onlyIds } } : {}),
      },
      select: { id: true, payload: true, processingStatus: true, updatedAt: true },
      orderBy: { id: 'asc' },
      take: BATCH,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    for (const row of rows) {
      const next = rekeyReceiptPayload(row.payload, key);
      if (!next) continue;
      summary.receipts.legacyRows += 1;
      if (BUSY.includes(row.processingStatus)) {
        summary.receipts.busy += 1;
        continue;
      }
      if (!apply) continue;
      // Conditional on what was read: a row the replay touched in between is left for next run.
      const r = await db.webhookEvent.updateMany({
        where: { id: row.id, processingStatus: row.processingStatus, updatedAt: row.updatedAt },
        data: { payload: next as Prisma.InputJsonValue },
      });
      if (r.count === 1) summary.receipts.converted += 1;
      else summary.receipts.skippedChangedMeanwhile += 1;
    }
  }
  return summary;
}
