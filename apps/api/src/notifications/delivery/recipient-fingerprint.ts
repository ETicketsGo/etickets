import { createHash, createHmac } from 'node:crypto';
import { Prisma } from '@prisma/client';

/**
 * The one way a recipient (an email address or a phone number) is turned into the value the
 * suppression lists, the consent evidence, campaign recipients and the delivery-receipt ledger
 * are keyed by.
 *
 * ── WHY KEYED ──────────────────────────────────────────────────────────────────────
 * The original fingerprint was a plain sha256 of `channel:normalized`. Nothing secret goes into
 * it, so anybody holding a row can test guesses offline. For a phone number that is trivial: the
 * rows also keep a mask with the last four digits, which leaves about a million candidates per
 * country. The fingerprint was pseudonymous, never anonymous.
 *
 * The keyed form is HMAC-SHA256 under a secret that lives only in the service environment, so a
 * row (or a backup of it) without the key cannot be reversed by guessing.
 *
 * ── WHY IT IS AN HMAC OF THE OLD FINGERPRINT, NOT OF THE ADDRESS ───────────────────
 *     keyed = "k1:" + hex(HMAC-SHA256(key, legacyHex))
 * Existing rows hold only the old fingerprint; the address itself was never stored. Keying the
 * old fingerprint is what lets every existing row be converted WITHOUT the address, and lets
 * every reader derive both forms from whatever it has: an address gives the old form and so the
 * keyed one, a stored old form gives the keyed one. Security is the HMAC's: without the key, a
 * guess cannot be checked.
 *
 * ── THE TWO SWITCHES ───────────────────────────────────────────────────────────────
 *   RECIPIENT_FINGERPRINT_KEY    32+ random bytes, hex (64+ chars) or base64. When set, every
 *                                LOOKUP matches both forms, so old and converted rows are equally
 *                                found. It never changes what is written.
 *   RECIPIENT_FINGERPRINT_WRITE  `legacy` (default) or `keyed`: the form NEW rows are written in.
 *                                `keyed` without a key refuses to start, because rows written in
 *                                that form could then never be matched.
 *
 * Rollout: deploy with neither (identical to before) -> set the key (dual read, legacy writes)
 * -> run the rekey (`rekeyRecipientFingerprints`) -> set WRITE=keyed -> run the rekey again for
 * anything written in between. Backing out at any stage is WRITE=legacy with the key still set;
 * once rows are converted, the key must never be removed (they would stop matching).
 *
 * The prefix leaves room for a `k2:` rotation later; nothing in the old format starts with "k".
 */

export const KEYED_PREFIX = 'k1:';
export type FingerprintWrite = 'legacy' | 'keyed';

export interface FingerprintConfig {
  key: Buffer | null;
  write: FingerprintWrite;
}

export class FingerprintConfigError extends Error {
  override name = 'FingerprintConfigError';
}

/** Parse and validate. Throws on anything that would leave stored rows unmatchable. */
export function parseFingerprintConfig(
  env: Record<string, string | undefined> = process.env,
): FingerprintConfig {
  const rawKey = (env.RECIPIENT_FINGERPRINT_KEY ?? '').trim();
  const rawWrite = (env.RECIPIENT_FINGERPRINT_WRITE ?? '').trim().toLowerCase() || 'legacy';
  if (rawWrite !== 'legacy' && rawWrite !== 'keyed') {
    throw new FingerprintConfigError('RECIPIENT_FINGERPRINT_WRITE must be "legacy" or "keyed"');
  }
  let key: Buffer | null = null;
  if (rawKey) {
    key =
      /^[0-9a-fA-F]+$/.test(rawKey) && rawKey.length % 2 === 0
        ? Buffer.from(rawKey, 'hex')
        : Buffer.from(rawKey, 'base64');
    // Never echo the value: only its length is safe to mention.
    if (key.length < 32 || key.length > 64) {
      throw new FingerprintConfigError(
        'RECIPIENT_FINGERPRINT_KEY must decode to 32-64 bytes (64-128 hex chars)',
      );
    }
  }
  if (rawWrite === 'keyed' && !key) {
    throw new FingerprintConfigError(
      'RECIPIENT_FINGERPRINT_WRITE=keyed needs RECIPIENT_FINGERPRINT_KEY',
    );
  }
  return { key, write: rawWrite };
}

let cached: FingerprintConfig | null = null;

export function fingerprintConfig(): FingerprintConfig {
  cached ??= parseFingerprintConfig();
  return cached;
}

/** Tests only: pin a configuration, or `null` to re-read the environment. */
export function setFingerprintConfigForTests(config: FingerprintConfig | null): void {
  cached = config;
}

/**
 * Normalize before hashing, or the same destination hashes two ways. Email is lower-cased;
 * a phone number keeps digits only (`+91 98765 43210` and `919876543210` are one number).
 */
export function normalizeDestination(channel: string, destination: string): string {
  const trimmed = destination.trim();
  if (channel === 'email') return trimmed.toLowerCase();
  return trimmed.replace(/[^\d]/g, '');
}

/** The original, unkeyed form. Still the source every keyed value is derived from. */
export function legacyFingerprint(channel: string, destination: string): string {
  return createHash('sha256')
    .update(`${channel}:${normalizeDestination(channel, destination)}`)
    .digest('hex');
}

export function isKeyed(fingerprint: string): boolean {
  return fingerprint.startsWith(KEYED_PREFIX);
}

export function keyedFromLegacy(legacy: string, key: Buffer): string {
  return KEYED_PREFIX + createHmac('sha256', key).update(legacy, 'utf8').digest('hex');
}

/** The form a NEW row is written in. */
export function fingerprint(
  channel: string,
  destination: string,
  config: FingerprintConfig = fingerprintConfig(),
): string {
  return canonicalFingerprint(legacyFingerprint(channel, destination), config);
}

/** A stored fingerprint in the form new rows are written in (an old one is keyed when writing keyed). */
export function canonicalFingerprint(
  stored: string,
  config: FingerprintConfig = fingerprintConfig(),
): string {
  if (isKeyed(stored) || config.write === 'legacy' || !config.key) return stored;
  return keyedFromLegacy(stored, config.key);
}

/**
 * Every form a row for this stored fingerprint may be held in. An old form yields itself and
 * its keyed form; a keyed form yields only itself (the old one cannot be recovered from it,
 * which is the point).
 */
export function fingerprintVariants(
  stored: string,
  config: FingerprintConfig = fingerprintConfig(),
): string[] {
  if (isKeyed(stored) || !config.key) return [stored];
  return [stored, keyedFromLegacy(stored, config.key)];
}

/** Every form a row for this destination may be held in. */
export function destinationVariants(
  channel: string,
  destination: string,
  config: FingerprintConfig = fingerprintConfig(),
): string[] {
  return fingerprintVariants(legacyFingerprint(channel, destination), config);
}

/** A Prisma filter matching any stored form. */
export function matchFingerprint(
  channel: string,
  destination: string,
  config: FingerprintConfig = fingerprintConfig(),
): { in: string[] } {
  return { in: destinationVariants(channel, destination, config) };
}

/** A Prisma filter matching any form of a stored fingerprint. */
export function matchStoredFingerprint(
  stored: string,
  config: FingerprintConfig = fingerprintConfig(),
): { in: string[] } {
  return { in: fingerprintVariants(stored, config) };
}

// ── SQL ─────────────────────────────────────────────────────────────────────────────
//
// The campaign audience is classified inside the database so addresses never leave it, which
// means the database has to compute the same fingerprints. Postgres has sha256() built in but
// no HMAC without pgcrypto, so the HMAC is spelled out from its definition (RFC 2104):
//     HMAC(K, m) = H((K0 ^ opad) || H((K0 ^ ipad) || m)),  K0 = K zero-padded to 64 bytes.
// The two padded keys are bound parameters, never part of the statement text. The integration
// suite proves this agrees with node:crypto byte for byte.

function pads(key: Buffer): { ipad: string; opad: string } {
  const k0 = Buffer.alloc(64);
  key.copy(k0);
  const ipad = Buffer.alloc(64);
  const opad = Buffer.alloc(64);
  for (let i = 0; i < 64; i += 1) {
    ipad[i] = k0[i] ^ 0x36;
    opad[i] = k0[i] ^ 0x5c;
  }
  return { ipad: ipad.toString('hex'), opad: opad.toString('hex') };
}

/** SQL: the old form of an email column. */
export function legacyEmailFingerprintSql(column: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`encode(sha256(convert_to('email:' || lower(btrim(${column})), 'UTF8')), 'hex')`;
}

/** SQL: the keyed form of an expression holding an OLD fingerprint. */
export function keyedFromLegacySql(legacy: Prisma.Sql, key: Buffer): Prisma.Sql {
  const { ipad, opad } = pads(key);
  return Prisma.sql`(${KEYED_PREFIX} || encode(sha256(decode(${opad}, 'hex') || sha256(decode(${ipad}, 'hex') || convert_to(${legacy}, 'UTF8'))), 'hex'))`;
}

/**
 * SQL for an email column: the form written (`write`) and the two forms a row may be held in
 * (`legacy`, `keyed`; `keyed` is `legacy` again when there is no key, so `IN (legacy, keyed)`
 * is always valid).
 */
export function emailFingerprintSql(
  column: Prisma.Sql,
  config: FingerprintConfig = fingerprintConfig(),
): { write: Prisma.Sql; legacy: Prisma.Sql; keyed: Prisma.Sql } {
  const legacy = legacyEmailFingerprintSql(column);
  if (!config.key) return { write: legacy, legacy, keyed: legacy };
  const keyed = keyedFromLegacySql(legacy, config.key);
  return { write: config.write === 'keyed' ? keyed : legacy, legacy, keyed };
}

/**
 * SQL for an expression that already holds the OLD form (e.g. a CTE column): its keyed form
 * (itself again with no key) and the form written.
 */
export function fromLegacySql(
  legacy: Prisma.Sql,
  config: FingerprintConfig = fingerprintConfig(),
): { write: Prisma.Sql; keyed: Prisma.Sql } {
  if (!config.key) return { write: legacy, keyed: legacy };
  const keyed = keyedFromLegacySql(legacy, config.key);
  return { write: config.write === 'keyed' ? keyed : legacy, keyed };
}

/**
 * SQL: a STORED fingerprint column in canonical (keyed, when there is a key) form, so two stored
 * values of either form can be compared. Not index-friendly; for small per-organizer sets only.
 */
export function canonicalStoredSql(
  column: Prisma.Sql,
  config: FingerprintConfig = fingerprintConfig(),
): Prisma.Sql {
  if (!config.key) return column;
  return Prisma.sql`(CASE WHEN ${column} LIKE 'k1:%' THEN ${column} ELSE ${keyedFromLegacySql(column, config.key)} END)`;
}
