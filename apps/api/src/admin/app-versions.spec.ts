import 'reflect-metadata';
import { AdminPermission } from '@eticketsgo/shared-types';
import { ADMIN_PERMISSION_KEY, MFA_RECENT_KEY } from '../common/decorators';
import { AppVersionsController } from './app-versions.controller';
import { AppVersionsService } from './app-versions.service';
import { appVersionProblem, compareVersions, nextConfirmedLatest } from './app-versions';

const base = {
  latestVersion: '1.2.0',
  minimumSupportedVersion: '1.0.0',
  storeUrl: 'https://play.google.com/store/apps/details?id=x',
  mandatoryEnabled: true,
  liveInStore: false,
};

describe('app version rules', () => {
  it('compares x.y.z numerically, not as text', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('0.9.9', '1.0.0')).toBeLessThan(0);
  });

  it('refuses bad formats, a minimum above latest, and a non-https store link', () => {
    expect(appVersionProblem({ ...base, latestVersion: '1.2' }, '1.0.0')?.code).toBe(
      'VERSION_FORMAT',
    );
    expect(appVersionProblem({ ...base, latestVersion: 'v1.2.0' }, '1.0.0')?.code).toBe(
      'VERSION_FORMAT',
    );
    expect(appVersionProblem({ ...base, minimumSupportedVersion: '1.3.0' }, '1.3.0')?.code).toBe(
      'MINIMUM_ABOVE_LATEST',
    );
    expect(appVersionProblem({ ...base, storeUrl: 'http://x' }, '1.0.0')?.code).toBe('STORE_URL');
  });

  it('refuses a minimum above the last confirmed-live version unless ticked', () => {
    const raise = { ...base, minimumSupportedVersion: '1.2.0' };
    expect(appVersionProblem(raise, '1.1.0')?.code).toBe('NOT_CONFIRMED_LIVE');
    expect(appVersionProblem(raise, null)?.code).toBe('NOT_CONFIRMED_LIVE');
    expect(appVersionProblem({ ...raise, liveInStore: true }, '1.1.0')).toBeNull();
    // A minimum at or below what was confirmed needs no tick.
    expect(appVersionProblem({ ...base, minimumSupportedVersion: '1.1.0' }, '1.1.0')).toBeNull();
  });

  it('ticked sets the confirmed version exactly, up or down; unticked never raises it', () => {
    expect(nextConfirmedLatest({ latestVersion: '1.2.0', liveInStore: false }, '1.1.0')).toBe(
      '1.1.0',
    );
    expect(nextConfirmedLatest({ latestVersion: '1.2.0', liveInStore: true }, '1.1.0')).toBe(
      '1.2.0',
    );
    // A correction: QA was left at 99.0.0 and the API could not bring it back.
    expect(nextConfirmedLatest({ latestVersion: '1.0.0', liveInStore: true }, '99.0.0')).toBe(
      '1.0.0',
    );
    expect(nextConfirmedLatest({ latestVersion: '1.0.0', liveInStore: false }, '99.0.0')).toBe(
      '1.0.0',
    );
    expect(nextConfirmedLatest({ latestVersion: '1.0.0', liveInStore: false }, null)).toBeNull();
  });

  it('checks the minimum against the version live AFTER the save', () => {
    // Lowering latest (unticked) also lowers what is live, so a minimum above it is refused.
    expect(
      appVersionProblem(
        { ...base, latestVersion: '1.0.0', minimumSupportedVersion: '1.0.0', liveInStore: false },
        '99.0.0',
      ),
    ).toBeNull();
    expect(
      appVersionProblem(
        { ...base, latestVersion: '1.5.0', minimumSupportedVersion: '1.5.0', liveInStore: false },
        '1.2.0',
      )?.code,
    ).toBe('NOT_CONFIRMED_LIVE');
  });
});

function harness(row: Record<string, unknown> | null) {
  const upsert = jest.fn();
  const deleteMany = jest.fn();
  const tx = {
    appVersionConfig: { findUnique: jest.fn().mockResolvedValue(row), upsert, deleteMany },
  };
  const prisma = {
    appVersionConfig: {
      findUnique: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([]),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const audit = { recordInTransaction: jest.fn(), afterCommit: jest.fn() };
  return {
    service: new AppVersionsService(prisma as never, audit as never),
    upsert,
    deleteMany,
    audit,
  };
}

describe('AppVersionsService', () => {
  it('says nothing (no prompt) when nothing is configured', async () => {
    const { service } = harness(null);
    expect(await service.publicConfig('android')).toEqual({
      platform: 'android',
      minimumSupportedVersion: null,
      latestVersion: null,
      storeUrl: null,
      mandatoryEnabled: false,
      message: null,
    });
  });

  it('offers only the version confirmed live in the store, never an unreleased one', async () => {
    const { service } = harness({
      platform: 'android',
      minimumSupportedVersion: '1.0.0',
      latestVersion: '1.3.0',
      confirmedLatestVersion: '1.2.0',
      storeUrl: 'https://play.google.com/store/apps/details?id=com.eticketsgo.customer',
      mandatoryEnabled: false,
      message: null,
    });
    expect(await service.publicConfig('android')).toMatchObject({ latestVersion: '1.2.0' });
  });

  it('refuses the guard breach and writes nothing', async () => {
    const { service, upsert, audit } = harness({ confirmedLatestVersion: '1.0.0' });
    await expect(
      service.update('u1', 'android', { ...base, minimumSupportedVersion: '1.2.0' }),
    ).rejects.toMatchObject({ details: { reason: 'NOT_CONFIRMED_LIVE' } });
    expect(upsert).not.toHaveBeenCalled();
    expect(audit.recordInTransaction).not.toHaveBeenCalled();
  });

  it('saves a confirmed change and audits who, before and after', async () => {
    const { service, upsert, audit } = harness(null);
    await service.update('u1', 'ios', {
      ...base,
      minimumSupportedVersion: '1.2.0',
      liveInStore: true,
    });
    expect(upsert.mock.calls[0][0].create).toMatchObject({
      platform: 'ios',
      confirmedLatestVersion: '1.2.0',
      updatedByUserId: 'u1',
    });
    expect(audit.recordInTransaction.mock.calls[0][1]).toMatchObject({
      action: 'APP_VERSION_CONFIG_UPDATED',
      actorUserId: 'u1',
      entityId: 'ios',
    });
    expect(audit.afterCommit).toHaveBeenCalled();
  });
});

describe('AppVersionsService reset', () => {
  it('removes the platform settings (no prompt again) and audits it', async () => {
    const { service, audit, deleteMany } = harness({
      platform: 'android',
      latestVersion: '99.0.0',
      minimumSupportedVersion: '1.0.0',
      confirmedLatestVersion: '99.0.0',
      mandatoryEnabled: false,
      storeUrl: 'https://x',
      message: null,
    });
    await service.reset('u1', 'android');
    expect(deleteMany).toHaveBeenCalledWith({ where: { platform: 'android' } });
    expect(audit.recordInTransaction.mock.calls[0][1]).toMatchObject({
      action: 'APP_VERSION_CONFIG_RESET',
      actorUserId: 'u1',
      entityId: 'android',
    });
  });

  it('resetting a platform that was never set writes no audit', async () => {
    const { service, audit, deleteMany } = harness(null);
    await service.reset('u1', 'ios');
    expect(deleteMany).not.toHaveBeenCalled();
    expect(audit.recordInTransaction).not.toHaveBeenCalled();
  });
});

describe('AppVersionsController access', () => {
  it('edits need platform configuration and a fresh second factor; reads need the read duty', () => {
    const proto = AppVersionsController.prototype;
    expect(Reflect.getMetadata(ADMIN_PERMISSION_KEY, AppVersionsController)).toContain(
      AdminPermission.PLATFORM_CONFIG,
    );
    expect(Reflect.getMetadata(ADMIN_PERMISSION_KEY, proto.list)).toContain(
      AdminPermission.PLATFORM_CONFIG_READ,
    );
    expect(Reflect.getMetadata(MFA_RECENT_KEY, proto.update)).toBeTruthy();
    expect(Reflect.getMetadata(MFA_RECENT_KEY, proto.reset)).toBeTruthy();
  });
});
