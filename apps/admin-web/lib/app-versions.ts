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

/**
 * The version the app will be offered after saving, mirroring the server's
 * nextConfirmedLatest: ticked = exactly the latest entered (up or down); unticked = the
 * current confirmed version, but never above the latest entered (lowering always corrects).
 */
export function liveAfterSave(form: AppVersionForm, confirmedLatest: string | null): string | null {
  if (!isVersion(form.latestVersion)) return confirmedLatest;
  const latest = form.latestVersion.trim();
  if (form.liveInStore) return latest;
  if (confirmedLatest === null) return null;
  return compareVersions(confirmedLatest, latest) > 0 ? latest : confirmedLatest;
}

/** True when saving would put the minimum above the version live after the save. */
export function needsLiveTick(form: AppVersionForm, confirmedLatest: string | null): boolean {
  if (!isVersion(form.minimumSupportedVersion)) return false;
  const live = liveAfterSave({ ...form, liveInStore: false }, confirmedLatest);
  if (live === null) return true;
  return compareVersions(form.minimumSupportedVersion, live) > 0;
}

/** Offer the "live in the store" tick whenever the latest entered is not what apps are offered. */
export function offerLiveTick(form: AppVersionForm, confirmedLatest: string | null): boolean {
  if (!isVersion(form.latestVersion)) return false;
  return confirmedLatest === null || compareVersions(form.latestVersion, confirmedLatest) !== 0;
}

/**
 * Whether the form is still empty (nothing set, or just reset). Saving stays disabled then, but
 * no error is shown before anything has been typed.
 */
export function isEmptyForm(form: AppVersionForm): boolean {
  return (
    !form.latestVersion.trim() && !form.minimumSupportedVersion.trim() && !form.storeUrl.trim()
  );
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
