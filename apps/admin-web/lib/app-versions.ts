/** Checks for the "App versions" form. Plain words, ASCII only. Mirrors the server's rules. */

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export function isVersion(v: string): boolean {
  return VERSION.test(v.trim());
}

export function compareVersions(a: string, b: string): number {
  const x = a.trim().split('.').map(Number);
  const y = b.trim().split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  }
  return 0;
}

export interface AppVersionForm {
  latestVersion: string;
  minimumSupportedVersion: string;
  storeUrl: string;
  liveInStore: boolean;
}

/** True when saving would put the minimum above the newest version confirmed live. */
export function needsLiveTick(form: AppVersionForm, confirmedLatest: string | null): boolean {
  if (!isVersion(form.minimumSupportedVersion)) return false;
  if (confirmedLatest === null) return true;
  return compareVersions(form.minimumSupportedVersion, confirmedLatest) > 0;
}

/** The first thing wrong with the form, or null when it can be saved. */
export function appVersionFormProblem(
  form: AppVersionForm,
  confirmedLatest: string | null,
): string | null {
  if (!isVersion(form.latestVersion) || !isVersion(form.minimumSupportedVersion)) {
    return 'Versions must look like 1.2.3.';
  }
  if (compareVersions(form.minimumSupportedVersion, form.latestVersion) > 0) {
    return 'The minimum supported version cannot be higher than the latest version.';
  }
  if (!/^https:\/\/\S+$/i.test(form.storeUrl.trim())) {
    return 'The store link must start with https://.';
  }
  if (needsLiveTick(form, confirmedLatest) && !form.liveInStore) {
    return 'Tick "This version is live in the store" first. The minimum cannot go above a version people can download.';
  }
  return null;
}
