/** Pure rules for the mobile app version settings. No database, no Nest. */

export const APP_PLATFORMS = ['android', 'ios'] as const;
export type AppPlatform = (typeof APP_PLATFORMS)[number];

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/** "1.2.3" to [1, 2, 3], or null when it is not x.y.z. */
export function parseVersion(v: string): [number, number, number] | null {
  const s = v.trim();
  if (!VERSION.test(s)) return null;
  const [a, b, c] = s.split('.').map(Number);
  return [a!, b!, c!];
}

/** Negative when a < b, 0 when equal, positive when a > b. Both must already be valid. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error('compareVersions needs x.y.z versions');
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i]! - y[i]!;
  }
  return 0;
}

export interface AppVersionInput {
  latestVersion: string;
  minimumSupportedVersion: string;
  storeUrl: string;
  mandatoryEnabled: boolean;
  message?: string | null;
  /** The administrator ticked "This version is live in the store" for latestVersion. */
  liveInStore: boolean;
}

/**
 * The newest version confirmed live in the store after a save.
 *
 * - Ticked "live in the store": exactly the version entered, up OR down, so a mistyped version
 *   (QA once read 99.0.0) is corrected by saving the right one with the box ticked.
 * - Not ticked: the previous confirmed version, but never above the version entered. Lowering
 *   the latest version therefore always lowers what the app is offered; raising it without the
 *   tick offers nothing new until the store has it.
 */
export function nextConfirmedLatest(
  input: Pick<AppVersionInput, 'latestVersion' | 'liveInStore'>,
  confirmedLatest: string | null,
): string | null {
  const latest = input.latestVersion.trim();
  if (input.liveInStore) return latest;
  if (confirmedLatest === null) return null;
  return compareVersions(confirmedLatest, latest) > 0 ? latest : confirmedLatest;
}

/**
 * Why a save is refused, in plain words, or null when it is fine.
 * `confirmedLatest` is the newest version previously confirmed live (null if none).
 */
export function appVersionProblem(
  input: AppVersionInput,
  confirmedLatest: string | null,
): { code: string; message: string } | null {
  if (!parseVersion(input.latestVersion) || !parseVersion(input.minimumSupportedVersion)) {
    return { code: 'VERSION_FORMAT', message: 'Versions must look like 1.2.3.' };
  }
  if (compareVersions(input.minimumSupportedVersion, input.latestVersion) > 0) {
    return {
      code: 'MINIMUM_ABOVE_LATEST',
      message: 'The minimum supported version cannot be higher than the latest version.',
    };
  }
  if (!/^https:\/\/\S+$/i.test(input.storeUrl.trim())) {
    return { code: 'STORE_URL', message: 'The store link must start with https://.' };
  }
  // Never require a version people cannot download: the minimum must be at or below the
  // version that will be confirmed live once this save is applied.
  const live = nextConfirmedLatest(input, confirmedLatest);
  if (live === null || compareVersions(input.minimumSupportedVersion, live) > 0) {
    return {
      code: 'NOT_CONFIRMED_LIVE',
      message:
        'Tick "This version is live in the store" first. The minimum cannot go above a version people can download.',
    };
  }
  return null;
}
