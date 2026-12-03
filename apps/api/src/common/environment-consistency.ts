/**
 * Does this process agree with the platform about which environment it is in?
 *
 * ── WHY IT EXISTS ─────────────────────────────────────────────────────────────────
 * Every Redis key, BullMQ queue and lock is namespaced by APP_ENV (`etg:<app_env>:...`, see
 * redis-namespace.ts). APP_ENV is typed in by whoever configures a service; Railway sets
 * RAILWAY_ENVIRONMENT_NAME itself. In December 2026 production Redis was found holding 55 keys
 * under `etg:qa:` - frozen since the day production was provisioned, harmless, but exactly what
 * a production service started with APP_ENV=QA would leave behind. Such a process would resume
 * QA's scheduled jobs (hold expiry, sweeps) against PRODUCTION's database, and nothing would
 * look wrong: the queues are healthy, just the wrong ones.
 *
 * So the API and worker refuse to start when the two disagree. The database reset guard
 * (prisma/destructive-guard.ts) makes the same comparison for the same reason.
 *
 * ── THE RULES ─────────────────────────────────────────────────────────────────────
 * - Not on Railway (no RAILWAY_ENVIRONMENT_NAME): nothing to compare; allowed. Local, CI and
 *   docker compose are unchanged.
 * - On Railway with no APP_ENV: refused. The namespace would silently become `etg:local`.
 * - A Railway environment we know (QA, UAT, PROD, STAGING, DEV): APP_ENV must be its canonical
 *   name exactly (PROD -> PRODUCTION). Exact, so two services in one environment cannot pick
 *   two spellings and address two different queue keyspaces.
 * - Any other Railway environment (a preview or PR environment): allowed, except that it may
 *   never call itself PRODUCTION.
 *
 * Reads environment variables only; no I/O. Never echoes any other variable.
 */
const CANONICAL: Readonly<Record<string, string>> = {
  PROD: 'PRODUCTION',
  PRODUCTION: 'PRODUCTION',
  QA: 'QA',
  UAT: 'UAT',
  STAGING: 'STAGING',
  DEV: 'DEV',
  DEVELOPMENT: 'DEV',
};

export interface EnvironmentConsistency {
  ok: boolean;
  appEnv: string | null;
  platformEnv: string | null;
  reason: string;
}

export function environmentConsistency(
  env: NodeJS.ProcessEnv = process.env,
): EnvironmentConsistency {
  const appEnv = (env.APP_ENV ?? '').trim().toUpperCase() || null;
  const platformEnv = (env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toUpperCase() || null;
  const base = { appEnv, platformEnv };

  if (!platformEnv) {
    return { ...base, ok: true, reason: 'Not running on Railway; nothing to compare.' };
  }
  if (!appEnv) {
    return {
      ...base,
      ok: false,
      reason:
        `APP_ENV is not set, but the platform says this is ${platformEnv}. Every Redis key and ` +
        'queue would fall back to the local namespace. Set APP_ENV for this service.',
    };
  }
  const expected = CANONICAL[platformEnv];
  if (expected) {
    if (appEnv === expected) {
      return { ...base, ok: true, reason: `APP_ENV ${appEnv} matches platform ${platformEnv}.` };
    }
    return {
      ...base,
      ok: false,
      reason:
        `APP_ENV is ${appEnv} but the platform says this is ${platformEnv} (expected APP_ENV=` +
        `${expected}). This process would read and write the ${appEnv.toLowerCase()} Redis ` +
        'namespace and run its scheduled jobs here. Fix APP_ENV on this service.',
    };
  }
  if (appEnv === 'PRODUCTION') {
    return {
      ...base,
      ok: false,
      reason: `APP_ENV is PRODUCTION but the platform environment is ${platformEnv}, not production.`,
    };
  }
  return {
    ...base,
    ok: true,
    reason: `Platform environment ${platformEnv} is not one we map; APP_ENV ${appEnv} allowed.`,
  };
}

/** Throws (with the reason, which names environments only) when the two disagree. */
export function assertEnvironmentConsistency(env: NodeJS.ProcessEnv = process.env): void {
  const verdict = environmentConsistency(env);
  if (!verdict.ok) {
    throw new Error(`Refusing to start: ${verdict.reason}`);
  }
}
