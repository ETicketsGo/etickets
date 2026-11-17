import { PrismaClient } from '@prisma/client';
import type * as Rekey from '../src/notifications/delivery/rekey-recipient-fingerprints';

/*
  The db-seed service and the api container carry prisma/ and the COMPILED API (dist/) but not
  src/. Locally and under jest it is src/. Same module either way.
*/
function loadRekey(): typeof Rekey {
  for (const path of [
    '../src/notifications/delivery/rekey-recipient-fingerprints',
    '../dist/notifications/delivery/rekey-recipient-fingerprints',
  ]) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require(path) as typeof Rekey;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  throw new Error('rekey-recipient-fingerprints module not found in src/ or dist/');
}

/**
 * Convert stored recipient fingerprints to the keyed form. See
 * src/notifications/delivery/rekey-recipient-fingerprints.ts for what it touches and why it is
 * safe. DRY RUN unless RECIPIENT_FINGERPRINT_REKEY_APPLY=true (or `--apply`). Needs
 * RECIPIENT_FINGERPRINT_KEY - the SAME value the api and worker hold. Counts only in the log.
 *
 *   SEED_OPERATION=rekey-fingerprints                                        (counts only)
 *   SEED_OPERATION=rekey-fingerprints RECIPIENT_FINGERPRINT_REKEY_APPLY=true  (converts)
 *   npx ts-node --transpile-only prisma/rekey-recipient-fingerprints.ts [--apply]
 */
export async function runRekey(apply: boolean): Promise<void> {
  const { rekeyRecipientFingerprints } = loadRekey();
  const db = new PrismaClient();
  try {
    const s = await rekeyRecipientFingerprints(db, apply);
    console.log(`REKEY_FINGERPRINTS_JSON ${JSON.stringify(s)}`);
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  const apply =
    process.argv.includes('--apply') ||
    (process.env.RECIPIENT_FINGERPRINT_REKEY_APPLY ?? '').trim() === 'true';
  runRekey(apply).catch((e) => {
    console.error(`rekey-fingerprints failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
