import { assertEnvironmentConsistency, environmentConsistency } from './environment-consistency';

const on = (railway: string | undefined, app: string | undefined) =>
  environmentConsistency({
    ...(railway === undefined ? {} : { RAILWAY_ENVIRONMENT_NAME: railway }),
    ...(app === undefined ? {} : { APP_ENV: app }),
  } as NodeJS.ProcessEnv);

describe('environmentConsistency', () => {
  it('allows each deployed environment as it is configured today', () => {
    expect(on('QA', 'QA').ok).toBe(true);
    expect(on('UAT', 'UAT').ok).toBe(true);
    // Railway calls it PROD; the application calls it PRODUCTION.
    expect(on('PROD', 'PRODUCTION').ok).toBe(true);
    expect(on('production', 'production').ok).toBe(true);
  });

  it('refuses a production service that believes it is QA (the etg:qa leftovers)', () => {
    const v = on('PROD', 'QA');
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/APP_ENV is QA but the platform says this is PROD/);
    expect(v.reason).toMatch(/expected APP_ENV=PRODUCTION/);
    expect(on('QA', 'PRODUCTION').ok).toBe(false);
    expect(on('UAT', 'QA').ok).toBe(false);
  });

  it('wants the canonical spelling, so two services cannot pick two namespaces', () => {
    // etg:prod and etg:production would be two different keyspaces in one environment.
    expect(on('PROD', 'PROD').ok).toBe(false);
  });

  it('refuses a deployed service with no APP_ENV (it would fall back to etg:local)', () => {
    expect(on('QA', undefined).ok).toBe(false);
    expect(on('QA', '  ').ok).toBe(false);
  });

  it('changes nothing off Railway: local, CI and compose', () => {
    expect(on(undefined, undefined).ok).toBe(true);
    expect(on(undefined, 'LOCAL').ok).toBe(true);
    expect(on('', 'QA').ok).toBe(true);
  });

  it('allows a preview environment, but never under the production name', () => {
    expect(on('etickets-pr-701', 'QA').ok).toBe(true);
    expect(on('etickets-pr-701', 'PRODUCTION').ok).toBe(false);
  });

  it('throws with the reason, naming environments only', () => {
    expect(() =>
      assertEnvironmentConsistency({
        RAILWAY_ENVIRONMENT_NAME: 'PROD',
        APP_ENV: 'QA',
        REDIS_URL: 'redis://:secret@host:6379',
      } as NodeJS.ProcessEnv),
    ).toThrow(/^Refusing to start: APP_ENV is QA/);
    try {
      assertEnvironmentConsistency({
        RAILWAY_ENVIRONMENT_NAME: 'PROD',
        APP_ENV: 'QA',
        REDIS_URL: 'redis://:secret@host:6379',
      } as NodeJS.ProcessEnv);
    } catch (e) {
      expect((e as Error).message).not.toMatch(/secret/);
    }
    expect(() =>
      assertEnvironmentConsistency({
        RAILWAY_ENVIRONMENT_NAME: 'PROD',
        APP_ENV: 'PRODUCTION',
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });
});
