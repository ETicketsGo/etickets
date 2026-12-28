import { compareVersions, decideUpdate, parseVersion } from '../app-version';

const cfg = {
  minimumSupportedVersion: '1.1.0',
  latestVersion: '1.3.0',
  storeUrl: 'https://play.google.com/store/apps/details?id=x',
  mandatoryEnabled: true,
  message: null,
};

describe('version comparison', () => {
  it('compares numbers, not text', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.9.9', '1.0.0')).toBeLessThan(0);
  });
  it('gives null for anything not x.y.z', () => {
    expect(compareVersions('1.0', '1.0.0')).toBeNull();
    expect(compareVersions('1.0.0-beta', '1.0.0')).toBeNull();
    expect(parseVersion(undefined)).toBeNull();
  });
});

describe('decideUpdate', () => {
  it('blocks below the minimum when mandatory updates are on', () => {
    expect(decideUpdate('1.0.0', cfg)).toMatchObject({ kind: 'blocked', storeUrl: cfg.storeUrl });
  });
  it('never blocks when no store version meets the minimum (nothing to install)', () => {
    // An older API, or a hand-edited row: minimum above the version confirmed live.
    expect(decideUpdate('1.0.0', { ...cfg, minimumSupportedVersion: '1.5.0' }).kind).not.toBe(
      'blocked',
    );
    expect(decideUpdate('1.0.0', { ...cfg, latestVersion: null }).kind).toBe('none');
  });
  it('never blocks when the kill switch is off; offers the optional update instead', () => {
    expect(decideUpdate('1.0.0', { ...cfg, mandatoryEnabled: false })).toMatchObject({
      kind: 'optional',
      latestVersion: '1.3.0',
    });
  });
  it('is optional between the minimum and the latest', () => {
    expect(decideUpdate('1.1.0', cfg).kind).toBe('optional');
    expect(decideUpdate('1.2.9', cfg).kind).toBe('optional');
  });
  it('stays quiet once that latest version was dismissed, and returns for a newer one', () => {
    expect(decideUpdate('1.2.0', cfg, '1.3.0').kind).toBe('none');
    expect(decideUpdate('1.2.0', { ...cfg, latestVersion: '1.4.0' }, '1.3.0').kind).toBe(
      'optional',
    );
  });
  it('shows nothing at or above the latest', () => {
    expect(decideUpdate('1.3.0', cfg).kind).toBe('none');
    expect(decideUpdate('2.0.0', cfg).kind).toBe('none');
  });
  it('shows nothing when nothing is configured', () => {
    expect(
      decideUpdate('1.0.0', {
        minimumSupportedVersion: null,
        latestVersion: null,
        storeUrl: null,
        mandatoryEnabled: false,
        message: null,
      }).kind,
    ).toBe('none');
  });
  it.each([
    ['not an object', 'oops'],
    ['null', null],
    ['wrong types', { minimumSupportedVersion: 5, mandatoryEnabled: 'yes' }],
    ['bad version text', { ...cfg, minimumSupportedVersion: 'latest', latestVersion: '1.x' }],
    ['no store link', { ...cfg, storeUrl: null }],
    ['a non-web store link', { ...cfg, storeUrl: 'javascript:alert(1)' }],
  ])('shows nothing for a bad response: %s', (_n, raw) => {
    expect(decideUpdate('1.0.0', raw).kind).toBe('none');
  });
  it('shows nothing when the installed version is unknown', () => {
    expect(decideUpdate(null, cfg).kind).toBe('none');
    expect(decideUpdate('dev', cfg).kind).toBe('none');
  });
});
