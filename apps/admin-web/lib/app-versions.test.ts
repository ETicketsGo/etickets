import { describe, expect, it } from 'vitest';
import {
  appVersionFormProblem,
  compareVersions,
  isEmptyForm,
  isVersion,
  liveAfterSave,
  offerLiveTick,
} from './app-versions';

const ok = {
  latestVersion: '1.2.0',
  minimumSupportedVersion: '1.0.0',
  storeUrl: 'https://play.google.com/store/apps/details?id=x',
  liveInStore: false,
};

describe('app version form', () => {
  it('reads x.y.z only', () => {
    expect(isVersion('1.2.3')).toBe(true);
    expect(isVersion('1.2')).toBe(false);
    expect(isVersion('v1.2.3')).toBe(false);
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
  });

  it('refuses a minimum above latest', () => {
    expect(appVersionFormProblem({ ...ok, minimumSupportedVersion: '1.3.0' }, '1.3.0')).toMatch(
      /cannot be higher/,
    );
  });

  it('needs the live tick to raise the minimum above the confirmed version', () => {
    const raise = { ...ok, minimumSupportedVersion: '1.2.0' };
    expect(appVersionFormProblem(raise, '1.0.0')).toMatch(/live in the store/);
    expect(appVersionFormProblem({ ...raise, liveInStore: true }, '1.0.0')).toBeNull();
    expect(appVersionFormProblem(ok, '1.0.0')).toBeNull();
  });

  it('wants an https store link', () => {
    expect(appVersionFormProblem({ ...ok, storeUrl: 'play.google.com' }, '1.0.0')).toMatch(/https/);
  });

  it('corrects a wrong live version: ticked sets it exactly, lowering unticked brings it down', () => {
    const fix = { ...ok, latestVersion: '1.0.0', minimumSupportedVersion: '1.0.0' };
    expect(liveAfterSave({ ...fix, liveInStore: true }, '99.0.0')).toBe('1.0.0');
    expect(liveAfterSave(fix, '99.0.0')).toBe('1.0.0');
    expect(appVersionFormProblem(fix, '99.0.0')).toBeNull();
    expect(liveAfterSave({ ...ok, latestVersion: '1.5.0' }, '1.2.0')).toBe('1.2.0');
  });

  it('offers the live tick whenever the latest differs from what apps are offered', () => {
    expect(offerLiveTick({ ...ok, latestVersion: '1.0.0' }, '99.0.0')).toBe(true);
    expect(offerLiveTick({ ...ok, latestVersion: '1.2.0' }, '1.2.0')).toBe(false);
    expect(offerLiveTick(ok, null)).toBe(true);
  });
});

describe('empty form', () => {
  it('shows no error before anything is typed, but still cannot be saved', () => {
    const empty = {
      latestVersion: '',
      minimumSupportedVersion: ' ',
      storeUrl: '',
      liveInStore: false,
    };
    expect(isEmptyForm(empty)).toBe(true);
    expect(appVersionFormProblem(empty, null)).not.toBeNull();
    expect(isEmptyForm({ ...empty, latestVersion: '1' })).toBe(false);
  });
});
