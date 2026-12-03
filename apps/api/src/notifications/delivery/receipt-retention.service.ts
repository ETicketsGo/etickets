import { Injectable } from '@nestjs/common';
import { Prisma, WebhookProcessingStatus } from '@prisma/client';
import { DeliveryState, suppressionFor } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { LEDGER_PREFIX, TWILIO_INBOUND, ledgerKey } from './webhook/provider-event-ledger';

/**
 * Retention for email/SMS delivery receipts: the `notification:*` rows of `WebhookEvent`
 * (SES, Twilio, MSG91 status callbacks and Twilio inbound keywords).
 *
 * ── WHAT A RECEIPT HOLDS ───────────────────────────────────────────────────────────
 * Minimised at write: delivery state, provider status, provider message id, failure code and a
 * sanitised reason, a timestamp, and `destinationRef` = the recipient's fingerprint(s) plus a
 * mask (last four digits; first two characters and the domain of an email). Only
 * `destinationRef` relates to a person, and it is what this service removes.
 *
 * ── THE RULES (periods are configurable and NOT legally approved) ───────────────────
 *   matched   PROCESSED / IGNORED receipts: `destinationRef` removed after
 *             NOTIFICATION_RECEIPT_MATCHED_REDACT_DAYS (default 30). The delivery outcome is
 *             already on NotificationDelivery; the recipient link has done its job.
 *   unmatched DEAD_LETTER receipts (no message of ours carried the id within the correlation
 *             window): `destinationRef` removed after NOTIFICATION_RECEIPT_UNMATCHED_REDACT_DAYS
 *             (default 7). They can never be applied, so the recipient link serves nothing.
 *   delete    whole settled rows older than NOTIFICATION_RECEIPT_DELETE_DAYS (default 365).
 *             COUNTED ONLY unless NOTIFICATION_RECEIPT_DELETE_ENABLED=true, which stays off until
 *             counsel confirms the retention obligations (CERT-In, DPDP Rule 8(3)).
 *
 * ── NEVER TOUCHED (held until counsel confirms) ─────────────────────────────────────
 *   - Twilio inbound STOP / START / HELP: opt-out and opt-in evidence. Kept whole.
 *   - Receipts that produce a suppression: a state that suppresses (bounce, complaint, provider
 *     rejection - `suppressionFor`) or an explicit `suppressionReason`. The evidence behind a
 *     blocked recipient. (Production stores `suppressionReason: null` on bounces, so the state is
 *     what identifies them.)
 *   - Anything not settled (RECEIVED, PROCESSING, AWAITING_CORRELATION) or FAILED: the
 *     processor or an operator still needs it.
 *
 * ── SAFETY ─────────────────────────────────────────────────────────────────────────
 *   - DRY RUN by default: counts only. Redacts only with NOTIFICATION_RECEIPT_REDACTION_ENABLED=true.
 *     This flag is separate from RETENTION_PURGE_ENABLED (authentication records).
 *   - Bounded batches; eligibility re-checked in the UPDATE/DELETE itself.
 *   - The report is counts per provider and rule: never a fingerprint, mask or address.
 */

export const RECEIPT_RETENTION_DEFAULTS = {
  matchedRedactDays: 30,
  unmatchedRedactDays: 7,
  deleteDays: 365,
  batchSize: 500,
} as const;
const MAX_BATCHES = 200;
const DAY_MS = 24 * 3600_000;

export interface ReceiptRetentionConfig {
  redactEnabled: boolean;
  deleteEnabled: boolean;
  matchedRedactDays: number;
  unmatchedRedactDays: number;
  deleteDays: number;
  batchSize: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const t = (raw ?? '').trim();
  if (!/^\d+$/.test(t)) return fallback;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/** Only the exact string "true" enables a destructive step. Bad numbers fall back to defaults. */
export function parseReceiptRetentionConfig(
  env: Record<string, string | undefined> = process.env,
): ReceiptRetentionConfig {
  const on = (v: string | undefined) => (v ?? '').trim().toLowerCase() === 'true';
  const d = RECEIPT_RETENTION_DEFAULTS;
  const matched = positiveInt(env.NOTIFICATION_RECEIPT_MATCHED_REDACT_DAYS, d.matchedRedactDays);
  const unmatched = positiveInt(
    env.NOTIFICATION_RECEIPT_UNMATCHED_REDACT_DAYS,
    d.unmatchedRedactDays,
  );
  return {
    redactEnabled: on(env.NOTIFICATION_RECEIPT_REDACTION_ENABLED),
    deleteEnabled: on(env.NOTIFICATION_RECEIPT_DELETE_ENABLED),
    matchedRedactDays: matched,
    unmatchedRedactDays: unmatched,
    // Deletion can never come before redaction would have.
    deleteDays: Math.max(positiveInt(env.NOTIFICATION_RECEIPT_DELETE_DAYS, d.deleteDays), matched),
    batchSize: Math.min(positiveInt(env.NOTIFICATION_RECEIPT_RETENTION_BATCH, d.batchSize), 5000),
  };
}

export type ReceiptRule = 'redactMatched' | 'redactUnmatched' | 'delete';

export interface ReceiptRetentionReport {
  mode: { redact: 'dry-run' | 'enabled'; delete: 'dry-run' | 'enabled' };
  periodsDays: { matched: number; unmatched: number; delete: number };
  /** Rows eligible (dry run) or changed (enabled), per rule, per provider. */
  counts: Record<ReceiptRule, Record<string, number>>;
  /** Rows held back from every rule, by reason. Informational. */
  excluded: { optOutEvidence: number; suppressionEvidence: number; notSettled: number };
  truncated: boolean;
}

const MATCHED: WebhookProcessingStatus[] = [
  WebhookProcessingStatus.PROCESSED,
  WebhookProcessingStatus.IGNORED,
];
const UNMATCHED: WebhookProcessingStatus[] = [WebhookProcessingStatus.DEAD_LETTER];
const SETTLED = [...MATCHED, ...UNMATCHED];
/** Delivery states that put the recipient on the suppression list. */
export const SUPPRESSING_STATES: string[] = Object.values(DeliveryState).filter(
  (s) => !!suppressionFor(s as DeliveryState),
);
/** SQL: this receipt is evidence for a suppression. */
const IS_SUPPRESSION_EVIDENCE = Prisma.sql`(coalesce(jsonb_typeof(payload->'suppressionReason'), 'null') <> 'null'
    OR coalesce(payload->>'state', '') IN (${Prisma.join(SUPPRESSING_STATES)}))`;

/** The rows a rule applies to, as SQL (re-applied inside every write). */
export function ruleWhere(rule: ReceiptRule, now: Date, c: ReceiptRetentionConfig): Prisma.Sql {
  // Opt-out keywords and suppression evidence are excluded from every rule.
  const keep = Prisma.sql`(provider LIKE ${LEDGER_PREFIX + '%'}
    AND provider <> ${ledgerKey(TWILIO_INBOUND)}
    AND NOT (coalesce(payload, '{}'::jsonb) ? 'kind')
    AND NOT ${IS_SUPPRESSION_EVIDENCE})`;
  const statuses = (s: WebhookProcessingStatus[]) =>
    Prisma.sql`"processingStatus"::text IN (${Prisma.join(s.map((x) => x as string))})`;
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
  switch (rule) {
    case 'redactMatched':
      return Prisma.sql`${keep} AND ${statuses(MATCHED)} AND jsonb_typeof(payload->'destinationRef') = 'object'
        AND "createdAt" < ${before(c.matchedRedactDays)}`;
    case 'redactUnmatched':
      return Prisma.sql`${keep} AND ${statuses(UNMATCHED)} AND jsonb_typeof(payload->'destinationRef') = 'object'
        AND "createdAt" < ${before(c.unmatchedRedactDays)}`;
    case 'delete':
      return Prisma.sql`${keep} AND ${statuses(SETTLED)} AND "createdAt" < ${before(c.deleteDays)}`;
  }
}

@Injectable()
export class ReceiptRetentionService {
  constructor(private readonly prisma: PrismaService) {}

  private async countByProvider(where: Prisma.Sql): Promise<Record<string, number>> {
    const rows = await this.prisma.$queryRaw<{ provider: string; n: number }[]>(Prisma.sql`
      SELECT provider, count(*)::int AS n FROM "WebhookEvent" WHERE ${where} GROUP BY provider`);
    return Object.fromEntries(rows.map((r) => [r.provider.slice(LEDGER_PREFIX.length), r.n]));
  }

  /** Run the rules. `now` and `config` are injectable for tests. */
  async run(
    now: Date = new Date(),
    config: ReceiptRetentionConfig = parseReceiptRetentionConfig(),
  ): Promise<ReceiptRetentionReport> {
    const counts = { redactMatched: {}, redactUnmatched: {}, delete: {} } as Record<
      ReceiptRule,
      Record<string, number>
    >;
    let truncated = false;

    // Delete first: a row about to be deleted needs no redaction (and is counted once).
    const order: ReceiptRule[] = ['delete', 'redactMatched', 'redactUnmatched'];
    for (const rule of order) {
      const where = ruleWhere(rule, now, config);
      const enabled = rule === 'delete' ? config.deleteEnabled : config.redactEnabled;
      if (!enabled) {
        counts[rule] = await this.countByProvider(where);
        continue;
      }
      const done: Record<string, number> = {};
      for (let batch = 0; ; batch += 1) {
        if (batch >= MAX_BATCHES) {
          truncated = true;
          break;
        }
        const changed = await this.prisma.$queryRaw<{ provider: string }[]>(
          rule === 'delete'
            ? Prisma.sql`
              DELETE FROM "WebhookEvent" WHERE id IN (
                SELECT id FROM "WebhookEvent" WHERE ${where} ORDER BY id LIMIT ${config.batchSize}
              ) AND ${where}
              RETURNING provider`
            : Prisma.sql`
              UPDATE "WebhookEvent"
              SET payload = (payload - 'destinationRef')
                            || jsonb_build_object('destinationRedactedAt', ${now.toISOString()}::text),
                  "updatedAt" = now()
              WHERE id IN (
                SELECT id FROM "WebhookEvent" WHERE ${where} ORDER BY id LIMIT ${config.batchSize}
              ) AND ${where}
              RETURNING provider`,
        );
        for (const r of changed) {
          const p = r.provider.slice(LEDGER_PREFIX.length);
          done[p] = (done[p] ?? 0) + 1;
        }
        if (changed.length < config.batchSize) break;
      }
      counts[rule] = done;
    }

    const [ex] = await this.prisma.$queryRaw<
      { optOut: number; suppression: number; notSettled: number }[]
    >(Prisma.sql`
      SELECT
        count(*) FILTER (WHERE provider = ${ledgerKey(TWILIO_INBOUND)}
                            OR coalesce(payload, '{}'::jsonb) ? 'kind')::int AS "optOut",
        count(*) FILTER (WHERE provider <> ${ledgerKey(TWILIO_INBOUND)}
                           AND NOT (coalesce(payload, '{}'::jsonb) ? 'kind')
                           AND ${IS_SUPPRESSION_EVIDENCE})::int AS suppression,
        count(*) FILTER (WHERE NOT ("processingStatus"::text IN (${Prisma.join(SETTLED.map((s) => s as string))})))::int AS "notSettled"
      FROM "WebhookEvent" WHERE provider LIKE ${LEDGER_PREFIX + '%'}`);

    return {
      mode: {
        redact: config.redactEnabled ? 'enabled' : 'dry-run',
        delete: config.deleteEnabled ? 'enabled' : 'dry-run',
      },
      periodsDays: {
        matched: config.matchedRedactDays,
        unmatched: config.unmatchedRedactDays,
        delete: config.deleteDays,
      },
      counts,
      excluded: {
        optOutEvidence: ex?.optOut ?? 0,
        suppressionEvidence: ex?.suppression ?? 0,
        notSettled: ex?.notSettled ?? 0,
      },
      truncated,
    };
  }
}
