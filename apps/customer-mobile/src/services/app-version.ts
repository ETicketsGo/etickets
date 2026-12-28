import { z } from 'zod';

/**
 * Deciding whether this build must (or may) update. Pure: no network, no storage.
 *
 * Safe by default. Anything unclear (missing fields, a version that is not x.y.z, no store link)
 * gives `none`, so a broken or half-set-up response can never lock a customer out.
 */

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/** "1.2.3" to [1, 2, 3], or null. Anything else (including "1.2" and "1.2.3-beta") is null. */
export function parseVersion(v: unknown): [number, number, number] | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!VERSION.test(s)) return null;
  const [a, b, c] = s.split('.').map(Number);
  return [a!, b!, c!];
}

/** Negative when a < b, 0 when equal, positive when a > b. Null when either is not x.y.z. */
export function compareVersions(a: string, b: string): number | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i]! - y[i]!;
  }
  return 0;
}

/** What the API sends. Every field may be null (nothing configured); extras are ignored. */
export const appConfigSchema = z.object({
  minimumSupportedVersion: z.string().nullable().optional(),
  latestVersion: z.string().nullable().optional(),
  storeUrl: z.string().nullable().optional(),
  mandatoryEnabled: z.boolean().optional(),
  message: z.string().nullable().optional(),
});
export type AppConfig = z.infer<typeof appConfigSchema>;

export type UpdateDecision =
  | { kind: 'none' }
  | { kind: 'blocked'; storeUrl: string; message: string | null }
  | { kind: 'optional'; latestVersion: string; storeUrl: string; message: string | null };

const NONE: UpdateDecision = { kind: 'none' };

/** Only a web link may be opened from a server-supplied value. */
export function safeStoreUrl(url: unknown): string | null {
  return typeof url === 'string' && /^https:\/\/\S+$/i.test(url.trim()) ? url.trim() : null;
}

/**
 * - below the minimum AND the kill switch is on: blocked (no dismissal)
 * - else below the latest, and this latest was not already dismissed: optional
 * - else none
 */
export function decideUpdate(
  current: string | null | undefined,
  raw: unknown,
  dismissedVersion: string | null = null,
): UpdateDecision {
  const parsed = appConfigSchema.safeParse(raw);
  if (!parsed.success || !current || !parseVersion(current)) return NONE;
  const cfg = parsed.data;
  const storeUrl = safeStoreUrl(cfg.storeUrl);
  if (!storeUrl) return NONE;
  const message = cfg.message?.trim() ? cfg.message.trim() : null;

  if (cfg.mandatoryEnabled === true && cfg.minimumSupportedVersion && cfg.latestVersion) {
    const vsMin = compareVersions(current, cfg.minimumSupportedVersion);
    // Block only when the store really has a version that meets the minimum: `latestVersion` is
    // the version confirmed live. Otherwise the update screen would send people to a store page
    // with nothing to install, and they could not use the app at all.
    const storeMeetsMin = compareVersions(cfg.latestVersion, cfg.minimumSupportedVersion);
    if (vsMin !== null && vsMin < 0 && storeMeetsMin !== null && storeMeetsMin >= 0) {
      return { kind: 'blocked', storeUrl, message };
    }
  }
  if (cfg.latestVersion) {
    const vsLatest = compareVersions(current, cfg.latestVersion);
    if (vsLatest !== null && vsLatest < 0 && dismissedVersion !== cfg.latestVersion.trim()) {
      return { kind: 'optional', latestVersion: cfg.latestVersion.trim(), storeUrl, message };
    }
  }
  return NONE;
}
