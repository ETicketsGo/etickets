/* eslint-disable no-console */
import { assertDestructiveResetAllowed, destructiveResetVerdict } from './destructive-guard';
import {
  destructiveAuthorisationUntil,
  destructiveAuthorisationVerdict,
} from './destructive-authorisation';
import {
  BACKUP_DIR,
  classifyBackupFailure,
  listBackups,
  prune,
  recordBackupFailure,
  restoreDrill,
  takeBackup,
} from './backup';
import { uploadOffsite, type OffsiteResult } from './backup-offsite';
import { evidenceLine, resolveOperation } from './scheduled-operation';
/**
 * The single entry point the `db-seed` Railway service runs.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * `db-seed` used to be wired straight to `prisma/seed.ts`, whose first act is to empty every
 * table. Deploying that service — for any reason, including redeploying it to run something
 * else — wiped the environment. That is not a hypothetical: it happened to QA, and it took
 * the events, bookings, tax rules and payment configuration with it.
 *
 * The start command lives in `deploy/railway/db-seed.railway.json`, which is config-as-code
 * and therefore OVERRIDES anything set through the Railway API or dashboard. So "just set a
 * different start command for one run" does not work, and quietly runs the destructive seed
 * instead. That is the trap this file closes: the service now always runs the same command,
 * and an environment variable — which config-as-code does not override — selects the work.
 *
 * ── THE DEFAULT IS READ-ONLY, ON PURPOSE ───────────────────────────────────────────
 * With no SEED_OPERATION set, this prints a census and changes nothing. A stray redeploy is
 * then a no-op that tells you what is in the database, rather than an event that empties it.
 *
 *   SEED_OPERATION=status         (default)  read-only census
 *   SEED_OPERATION=india-cinema              write AP + TG policies, all DRAFT, idempotent
 *   SEED_OPERATION=payment-routes            match payment routes to this env's real credentials
 *   SEED_OPERATION=backfill-objects          move images from the database into object storage
 *   SEED_OPERATION=rekey-fingerprints        key stored recipient fingerprints (dry run unless applied)
 *   SEED_OPERATION=full-reset                EMPTY EVERY TABLE and reseed demo data
 *
 * `full-reset` additionally requires SEED_ALLOW_DESTRUCTIVE=yes-until-<ISO timestamp>, no more
 * than an hour ahead. One variable can be set by accident; two, one of which says what it does,
 * is a decision — and a decision that expires cannot be replayed by the nightly schedule after
 * an interrupted run forgot to clear it (see destructive-authorisation.ts).
 */
/*
  WHAT THIS RUN DOES, and whether it is allowed to.

  The resolution used to live here as two `??` expressions. It now lives in
  `scheduled-operation.ts`, because it needed a rule it could not express: an explicit
  SEED_OPERATION is a MANUAL invocation and has to expire. Production went five days with no
  backup because a left-behind `payment-providers` outranked the scheduled fallback every night,
  and every one of those nights was a green deployment.

  Refusing here exits non-zero, which turns that silent green cron into a failed one on the
  first night instead of the fifth day.
*/
const resolved = resolveOperation();
const operation = resolved.operation;

/** Set by the backup branch, so the closing evidence line can name what it produced. */
let artifact: {
  name: string;
  bytes: number;
  verified: boolean;
  offsite?: Omit<OffsiteResult, 'error'> & { error?: string };
} | null = null;

/** Work that must finish before the closing evidence line (the optional off-platform upload). */
let afterwards: Promise<void> | null = null;

console.log(`seed-operation: ${operation}`);
console.log(`  requested        ${resolved.requested || '(unset)'}`);
console.log(`  source           ${resolved.source} - ${resolved.reason}`);

if (!resolved.allowed) {
  console.error(`REFUSED: ${resolved.reason}`);
  /*
    On the backup service a refusal IS a missed nightly backup (a left-behind SEED_OPERATION
    once replaced it for five nights). Leave failure evidence so the alert monitor mails the
    same morning instead of when freshness goes stale. Reason code only; best effort.
  */
  if ((process.env.SEED_DEFAULT_OPERATION ?? '').trim() === 'backup') {
    recordBackupFailure('RUN_REFUSED');
  }
  console.log(
    evidenceLine({
      requested: resolved.requested,
      resolved: null,
      source: resolved.source,
      appEnv: process.env.APP_ENV ?? null,
      railwayEnv: process.env.RAILWAY_ENVIRONMENT_NAME ?? null,
      allowed: false,
      completed: false,
      reason: resolved.reason,
    }),
  );
  process.exit(1);
}

switch (operation) {
  case 'status': {
    /*
      The default, and it writes nothing.

      It reports which environment it believes it is in BEFORE anything else, because the most
      dangerous mistake available here is running a command against a database you think is
      somewhere else. Reporting the destructive verdict on a read-only run means the guard is
      exercised and visible every time, rather than only being consulted on the one run where
      being wrong is unrecoverable.
    */
    const verdict = destructiveResetVerdict();
    console.log(`  environment      APP_ENV=${verdict.appEnv ?? '(not set)'}`);
    if (verdict.railwayEnv) console.log(`  platform         ${verdict.railwayEnv}`);
    console.log(`  destructive      NOT REQUESTED (SEED_OPERATION=${operation})`);
    console.log(
      `  would a reset be permitted here?  ${verdict.allowed ? 'yes' : 'NO'} — ${verdict.reason}`,
    );
    console.log('');
    require('./policy-status');
    break;
  }

  case 'backup': {
    /*
      A verified recovery point, taken by the platform itself.

      Railway's own volume backups need account-level credentials that a project token does
      not have, so this is the only backup the deployment pipeline can actually guarantee.
    */
    /*
      `takeBackup` throws if pg_dump fails, writes nothing, or fails to read back - and it
      deletes an unverified dump rather than keeping it. So reaching the next line IS the
      verification result, and there is no path where this branch completes without one.
    */
    let b: ReturnType<typeof takeBackup>;
    try {
      b = takeBackup();
    } catch (e) {
      // Evidence for the alert monitor (reason code only), then fail the run exactly as before.
      recordBackupFailure(classifyBackupFailure(e));
      throw e;
    }
    const pruned = prune();
    artifact = { name: b.name, bytes: b.bytes, verified: true };
    console.log(`  backup written   ${b.name}`);
    console.log(`  size             ${(b.bytes / 1024 / 1024).toFixed(2)} MB`);
    console.log(`  verified         yes (read back with pg_restore --list)`);
    console.log(
      `  recovery points  ${listBackups().length}${pruned.length ? ` (pruned ${pruned.length})` : ''}`,
    );
    /*
      The OPTIONAL off-platform copy. It starts only now, after the local dump verified, and it
      cannot fail this run: `uploadOffsite` never rejects, never touches the local file except
      to read it, and does nothing at all unless BACKUP_OFFSITE_BUCKET is set. Its outcome joins
      BACKUP_JSON so one grep shows both copies; a failure is logged as BACKUP_OFFSITE_FAILED.
    */
    const kept = listBackups().length;
    afterwards = uploadOffsite(b).then((offsite) => {
      if (offsite.status !== 'disabled') {
        artifact!.offsite = offsite;
        console.log(
          `  off-platform     ${offsite.status}${offsite.key ? ` (${offsite.key})` : ''}`,
        );
      }
      console.log(
        `BACKUP_JSON ${JSON.stringify({
          name: b.name,
          bytes: b.bytes,
          kept,
          ...(offsite.status === 'disabled'
            ? {}
            : {
                offsite: {
                  status: offsite.status,
                  key: offsite.key,
                  sha256: offsite.sha256,
                  bytes: offsite.bytes,
                },
              }),
        })}`,
      );
    });
    break;
  }

  case 'backups': {
    // Read-only. What could this environment actually be restored to, and how old is it?
    const all = listBackups();
    console.log(`  directory        ${BACKUP_DIR}`);
    console.log(`  recovery points  ${all.length}`);
    for (const b of all.slice(0, 20)) {
      const ageH = ((Date.now() - b.createdAt.getTime()) / 3_600_000).toFixed(1);
      console.log(`    ${b.name}  ${(b.bytes / 1024 / 1024).toFixed(2)} MB  ${ageH}h old`);
    }
    console.log(
      `BACKUPS_JSON ${JSON.stringify({ dir: BACKUP_DIR, count: all.length, newest: all[0]?.name ?? null })}`,
    );
    break;
  }

  case 'restore-drill': {
    /*
      Proof that the newest recovery point can actually be RESTORED, not merely parsed.

      Restores into a scratch database created for the purpose and dropped afterwards, so live
      data is never touched, and reports row counts — a restore that "succeeds" into empty
      tables is a failure that only counting catches.
    */
    const r = restoreDrill();
    console.log(`  restored         ${r.backup}`);
    console.log(`  tables           ${r.tables}`);
    for (const [t, n] of Object.entries(r.rows)) {
      console.log(`    ${t.padEnd(22)} ${n < 0 ? 'MISSING FROM RESTORE' : n}`);
    }
    console.log(`RESTORE_DRILL_JSON ${JSON.stringify(r)}`);
    break;
  }

  case 'india-gst': {
    /*
      Writes the Indian GST rules INACTIVE, which is how that seed is designed: a tax rule
      that arrives active because somebody shipped a container is a tax position taken by a
      build pipeline, and the first anyone would know is a customer's receipt.

      Restoring them matters because a full reset deletes tax rules deliberately — a reseed
      must not leave a rule active that nobody set — and QA was then pricing every sale with
      no tax table at all, which is why its receipts said "No tax was charged on this sale".
    */
    require('./seed-india-gst');
    break;
  }

  case 'india-gst-activate': {
    /*
      Switches them on. Separate from writing them, and separate from every other operation,
      because activating a tax table is a decision about what customers are charged.

      The rates are transcribed from a documented source and have NOT been checked by anyone
      qualified to check them — the seed file says so in its own header. Fine for a QA
      environment settling test money; not a thing to run anywhere real without an accountant
      having read the table first.
    */
    process.argv.push('--activate');
    require('./seed-india-gst');
    break;
  }

  case 'india-cinema':
    // Additive and idempotent: existing rows are left alone, nothing is activated.
    require('./seed-india-cinema-policy');
    break;

  case 'payment-providers': {
    /*
      Enable the providers this environment holds credentials for, so a fail-closed environment
      can start with payments at all. Additive and idempotent, and it writes REFERENCES rather
      than credentials.

      It exists because the rows that let payments start were written only by the destructive
      seed - refused in production, correctly - or by a running API, which cannot start without
      them. A fresh production could never break that circle.
    */
    require('./payment-providers');
    break;
  }

  case 'db-roles': {
    /*
      Creates or refreshes the least-privilege logins etg_app and etg_readonly (db-roles.ts).
      DRY RUN unless DB_ROLES_APPLY=true. Adds roles and grants only; no service changes
      credentials until its DATABASE_URL is pointed at the new role.
    */
    const { applyDbRoles } = require('./apply-db-roles');
    const { PrismaClient } = require('@prisma/client');
    const db = new PrismaClient();
    afterwards = applyDbRoles(db, (process.env.DB_ROLES_APPLY ?? '').trim() === 'true')
      .then(() => undefined)
      .finally(() => db.$disconnect());
    break;
  }

  case 'review-catalogue': {
    /*
      A small, real catalogue for a production environment that has nothing in it yet. Additive
      and idempotent - it matches its own rows by slug, never deletes, and leaves anything it did
      not create alone, which is what makes it safe to run where the ordinary seed is refused.

      A freshly provisioned production storefront is empty, and an empty storefront is not
      something a payment gateway will approve.
    */
    require('./seed-review-catalogue');
    break;
  }

  case 'backfill-objects': {
    /*
      Moves images out of the database and into the object store, in batches, safely
      restartable. Needs to run inside the private network because that is where the database
      is, and it is long-running by nature - which is exactly why it is not a migration.
    */
    require('./backfill-object-storage');
    break;
  }

  case 'redact-webhooks': {
    /*
      Removes payer email, phone, UPI address and card details from payment webhook rows stored
      before redaction-on-write. Counts only in the log. DRY RUN unless WEBHOOK_REDACT_APPLY=true,
      and never deletes a row. See redact-webhook-payloads.ts.
    */
    const { redactStoredWebhookPayloads } = require('./redact-webhook-payloads');
    const { PrismaClient } = require('@prisma/client');
    const db = new PrismaClient();
    const apply = (process.env.WEBHOOK_REDACT_APPLY ?? '').trim() === 'true';
    afterwards = redactStoredWebhookPayloads(db, apply)
      .then((s: unknown) => console.log(`REDACT_WEBHOOKS_JSON ${JSON.stringify(s)}`))
      .finally(() => db.$disconnect());
    break;
  }

  case 'rekey-fingerprints': {
    /*
      Converts stored recipient fingerprints (suppressions, consent evidence, campaign
      recipients, delivery receipts) to the keyed HMAC form. Counts only in the log. DRY RUN
      unless RECIPIENT_FINGERPRINT_REKEY_APPLY=true; needs RECIPIENT_FINGERPRINT_KEY. Never
      deletes a row. See rekey-recipient-fingerprints.ts.
    */
    const { runRekey } = require('./rekey-recipient-fingerprints');
    afterwards = runRekey((process.env.RECIPIENT_FINGERPRINT_REKEY_APPLY ?? '').trim() === 'true');
    break;
  }

  case 'payment-routes': {
    /*
      Bring the payment route rows into line with what this environment can actually charge
      with. Touches nothing but `PaymentRoute`, and deactivates rather than deletes, so a
      settlement report can still read the route that chose yesterday's provider.

      Needed from inside the private network for the same reason every other operation here
      is: the database has no public proxy, which is correct. It exists as its own operation
      rather than riding along with a seed because it is the one thing that decides where
      real money is taken, and it should be possible to fix routing without touching a single
      other row.
    */
    require('./payment-routes');
    break;
  }

  case 'full-reset': {
    /*
      Order matters here, and it is the whole point.

      The environment is judged FIRST, from environment variables alone, before
      `require('./seed')` — which constructs a PrismaClient the moment it is loaded. A guard
      living inside the seed has already opened a connection to the database it is deciding
      whether to destroy. This one refuses and exits with nothing connected.

      It is an allowlist: an environment must be NAMED as resettable. Production is not on it,
      and cannot be put on it through configuration.
    */
    assertDestructiveResetAllowed();

    /*
      An authorisation that EXPIRES, checked second so a production refusal still names the
      environment. This service also runs nightly on a schedule, with whatever variables it
      holds: a bare `yes` left behind by an interrupted manual run would empty the database on
      every one of those runs. Refused here, a leftover costs one failed scheduled run that says
      why, and nothing is touched.
    */
    const authorisation = destructiveAuthorisationVerdict(process.env.SEED_ALLOW_DESTRUCTIVE);
    if (!authorisation.allowed) {
      console.error(
        'Refusing to run full-reset: it empties every table in this database.\n' +
          `  ${authorisation.reason}\n` +
          'If that is genuinely what you want, authorise it for the next half hour, e.g.\n' +
          `  SEED_ALLOW_DESTRUCTIVE=${destructiveAuthorisationUntil(new Date(), 30 * 60_000)}\n` +
          '  (scripts/deploy/run-seed-operation.mjs sets this for you).',
      );
      process.exit(1);
    }
    /*
      A verified recovery point BEFORE anything is emptied, every time, with no way to skip it.

      This is the single change that would have made the incident an inconvenience instead of a
      loss. There is no flag to bypass it: an operator who is about to destroy an environment is
      precisely the operator least able to judge whether they will want it back, and every
      "just this once" is how a database ends up with no way home.

      Failure to back up ABORTS the reset. "The backup failed but we carried on" is the
      sentence that precedes every unrecoverable incident.
    */
    console.log('  taking a recovery point before emptying anything...');
    try {
      const b = takeBackup();
      prune();
      console.log(
        `  recovery point   ${b.name} (${(b.bytes / 1024 / 1024).toFixed(2)} MB, verified)`,
      );
    } catch (e) {
      console.error(
        `
ABORTING: could not take a recovery point, so nothing has been touched.
  ${(e as Error).message}
`,
      );
      process.exit(1);
    }

    console.log('!! full-reset: every table in this database is about to be emptied.');
    require('./seed');
    break;
  }

  default:
    console.error(
      `Unknown SEED_OPERATION "${operation}". Expected one of: status, backups, backup, restore-drill, india-gst, india-gst-activate, india-cinema, payment-routes, payment-providers, review-catalogue, backfill-objects, redact-webhooks, rekey-fingerprints, full-reset.`,
    );
    process.exit(1);
}

/*
  ONE machine-readable line per run, whatever the run did.

  The old `BACKUP_JSON` was printed only by the backup branch, so five nights of
  `payment-providers` produced no line at all - and an absence is only evidence to somebody who
  already knows to look for it. This prints always, names the requested AND the resolved
  operation, and says whether a verified artifact exists. `resolved != "backup"` on a night that
  was supposed to be a backup is now a grep, not an investigation.
*/
const printEvidence = () =>
  console.log(
    evidenceLine({
      requested: resolved.requested,
      resolved: operation,
      source: resolved.source,
      appEnv: process.env.APP_ENV ?? null,
      railwayEnv: process.env.RAILWAY_ENVIRONMENT_NAME ?? null,
      allowed: true,
      completed: true,
      backup: artifact,
      recoveryPoints: operation === 'backup' ? listBackups().length : undefined,
    }),
  );

// Every other operation prints synchronously, exactly as before; only a backup waits, for the
// off-platform upload it started.
if (afterwards) void afterwards.then(printEvidence);
else printEvidence();
