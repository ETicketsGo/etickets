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
  const raisesBeyondLive =
    confirmedLatest === null
      ? true
      : compareVersions(input.minimumSupportedVersion, confirmedLatest) > 0;
  if (raisesBeyondLive && !input.liveInStore) {
    return {
      code: 'NOT_CONFIRMED_LIVE',
      message:
        'Tick "This version is live in the store" first. The minimum cannot go above a version people can download.',
    };
  }
  return null;
}

/** The newest confirmed-live version after a save. */
export function nextConfirmedLatest(
  input: Pick<AppVersionInput, 'latestVersion' | 'liveInStore'>,
  confirmedLatest: string | null,
): string | null {
  if (!input.liveInStore) return confirmedLatest;
  if (confirmedLatest === null || compareVersions(input.latestVersion, confirmedLatest) > 0) {
    return input.latestVersion.trim();
  }
  return confirmedLatest;
}
