import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { redisEnvRoot } from '../common/redis-namespace';
import { RedisService } from '../redis/redis.service';
import { OpsAlertService } from './alerts/ops-alert.service';

/**
 * Daily: does this environment's Redis hold keys that belong to ANOTHER environment?
 *
 * ── WHY IT EXISTS ─────────────────────────────────────────────────────────────────
 * Each environment has its own Redis and writes only under `etg:<app_env>:`. In December 2026
 * production's Redis was found holding 55 `etg:qa:` keys (QA's hold-expiry schedule among them),
 * frozen since the day production was provisioned. They were found by accident. Any `etg:` root
 * other than our own means some process was, or is, running here under the wrong APP_ENV - the
 * startup check (common/environment-consistency.ts) now refuses that, and this is the net under
 * it for anything that predates it or slips past it.
 *
 * ── WHAT IT DOES ──────────────────────────────────────────────────────────────────
 * SCANs `etg:*` (incremental, bounded; never KEYS), counts keys per root (`etg:<env>`), and if
 * any root is not this environment's, raises one REDIS_FOREIGN_NAMESPACE ops alert: the foreign
 * roots and their key counts, nothing else. The alert service throttles it to one email a day
 * per set of roots, so a leftover that nobody has cleaned up yet reminds daily, not hourly.
 *
 * ── WHAT IT NEVER DOES ────────────────────────────────────────────────────────────
 * It never deletes, renames or reads a value - cleanup is a reviewed, per-key operator action.
 * It never throws: a Redis that cannot be read gives `unknown`. It does not run where several
 * local namespaces legitimately share one Redis (LOCAL, DEV, TEST).
 */
export const REDIS_NAMESPACE_SCAN_MATCH = 'etg:*';
/** Safety bound: SCAN pages of 1000, at most this many pages (a million keys) per check. */
const MAX_SCAN_PAGES = 1000;
const SHARED_REDIS_ENVS = ['LOCAL', 'DEV', 'TEST'];

export interface RedisNamespaceReport {
  action: 'disabled' | 'unknown' | 'clean' | 'alerted';
  ownRoot: string;
  /** `etg:<env>` -> key count, for every root that is not ours. */
  foreign: Record<string, number>;
  scanned: number;
  /** True when the bound stopped the scan before the cursor returned to 0. */
  truncated: boolean;
}

/** `etg:qa:bull:holds:repeat` -> `etg:qa`. A bare `etg:x` key is its own root. */
export function namespaceRoot(key: string): string {
  return key.split(':').slice(0, 2).join(':');
}

@Injectable()
export class RedisNamespaceMonitorService {
  private readonly logger = new Logger('RedisNamespaceMonitor');
  private readonly appEnv: string;

  constructor(
    private readonly alerts: OpsAlertService,
    @Optional() private readonly redis?: RedisService,
    @Optional() config?: ConfigService,
  ) {
    this.appEnv = (config?.get<string>('APP_ENV') ?? 'LOCAL').trim().toUpperCase() || 'LOCAL';
  }

  async check(): Promise<RedisNamespaceReport> {
    const ownRoot = redisEnvRoot(this.appEnv);
    const report: RedisNamespaceReport = {
      action: 'clean',
      ownRoot,
      foreign: {},
      scanned: 0,
      truncated: false,
    };
    if (SHARED_REDIS_ENVS.includes(this.appEnv) || !this.redis) {
      return { ...report, action: 'disabled' };
    }
    try {
      let cursor = '0';
      let pages = 0;
      do {
        const [next, keys] = await this.redis.client.scan(
          cursor,
          'MATCH',
          REDIS_NAMESPACE_SCAN_MATCH,
          'COUNT',
          1000,
        );
        cursor = next;
        pages += 1;
        report.scanned += keys.length;
        for (const key of keys) {
          const root = namespaceRoot(key);
          if (root !== ownRoot) report.foreign[root] = (report.foreign[root] ?? 0) + 1;
        }
      } while (cursor !== '0' && pages < MAX_SCAN_PAGES);
      report.truncated = cursor !== '0';
    } catch (err) {
      this.logger.warn(
        `Redis namespace check could not read Redis: ${err instanceof Error ? err.name : 'error'}`,
      );
      return { ...report, action: 'unknown', foreign: {} };
    }

    const roots = Object.keys(report.foreign).sort();
    if (roots.length === 0) return report;

    await this.alerts.notify({
      kind: 'REDIS_FOREIGN_NAMESPACE',
      key: roots.join(','),
      summary: `${this.appEnv} Redis holds keys from another environment (${roots.join(', ')})`,
      facts: {
        environment: this.appEnv,
        ownNamespace: ownRoot,
        foreignNamespaces: roots.map((r) => `${r} (${report.foreign[r]} keys)`).join(', '),
        scannedKeys: report.scanned,
        scanComplete: report.truncated ? 'no (bounded)' : 'yes',
      },
      where:
        'A process here once ran, or is running, with the wrong APP_ENV. Check every service ' +
        'in this environment for APP_ENV and the Redis it points at, and the Redis CLIENT LIST. ' +
        'Nothing was deleted: remove leftovers key by key after review (RUNBOOKS: "Keys from ' +
        'another environment in Redis").',
    });
    return { ...report, action: 'alerted' };
  }
}
