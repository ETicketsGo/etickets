import { RedisNamespaceMonitorService, namespaceRoot } from './redis-namespace-monitor.service';

/** A fake Redis whose SCAN returns the given pages, recording every command it is sent. */
function fakeRedis(pages: string[][]) {
  const commands: string[] = [];
  const client = {
    scan: jest.fn(async (cursor: string, ...args: unknown[]) => {
      commands.push(['SCAN', cursor, ...args].join(' '));
      const i = Number(cursor);
      return [i + 1 < pages.length ? String(i + 1) : '0', pages[i] ?? []];
    }),
    del: jest.fn(),
    unlink: jest.fn(),
    flushdb: jest.fn(),
    keys: jest.fn(),
  };
  return { redis: { client } as never, client, commands };
}

const config = (appEnv: string) => ({ get: (k: string) => (k === 'APP_ENV' ? appEnv : undefined) });
const alerts = () => ({ notify: jest.fn(async () => ({ raised: true, count: 1, delivered: 1 })) });

describe('RedisNamespaceMonitorService', () => {
  it('finds the root of a key', () => {
    expect(namespaceRoot('etg:qa:bull:holds:repeat')).toBe('etg:qa');
    expect(namespaceRoot('etg:production:cache:x')).toBe('etg:production');
    expect(namespaceRoot('etg:maintenance')).toBe('etg:maintenance');
  });

  it('is quiet when every key is this environment', async () => {
    const { redis } = fakeRedis([
      ['etg:production:bull:holds:repeat', 'etg:production:cache:a'],
      ['etg:production:ops:maintenance'],
    ]);
    const a = alerts();
    const report = await new RedisNamespaceMonitorService(
      a as never,
      redis,
      config('PRODUCTION') as never,
    ).check();
    expect(report).toMatchObject({ action: 'clean', ownRoot: 'etg:production', scanned: 3 });
    expect(report.foreign).toEqual({});
    expect(a.notify).not.toHaveBeenCalled();
  });

  it('alerts once with the foreign roots and counts - the production etg:qa case', async () => {
    const { redis, client, commands } = fakeRedis([
      ['etg:production:bull:holds:1', 'etg:qa:bull:holds:repeat', 'etg:qa:bull:holds:meta'],
      ['etg:qa:bull:holds:events', 'etg:uat:cache:z'],
    ]);
    const a = alerts();
    const report = await new RedisNamespaceMonitorService(
      a as never,
      redis,
      config('PRODUCTION') as never,
    ).check();
    expect(report).toMatchObject({
      action: 'alerted',
      foreign: { 'etg:qa': 3, 'etg:uat': 1 },
      scanned: 5,
      truncated: false,
    });
    expect(a.notify).toHaveBeenCalledTimes(1);
    const alert = (a.notify.mock.calls[0] as unknown[])[0] as {
      kind: string;
      key: string;
      facts: Record<string, unknown>;
    };
    expect(alert.kind).toBe('REDIS_FOREIGN_NAMESPACE');
    // Keyed by the SET of roots: the same leftovers remind daily, a new root alerts at once.
    expect(alert.key).toBe('etg:qa,etg:uat');
    expect(alert.facts.foreignNamespaces).toBe('etg:qa (3 keys), etg:uat (1 keys)');
    // Read-only: SCAN with a MATCH, never KEYS, never a delete or a flush.
    expect(commands.every((c) => c.startsWith('SCAN ') && c.includes('MATCH etg:*'))).toBe(true);
    for (const write of [client.del, client.unlink, client.flushdb, client.keys]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('does not run where local namespaces share one Redis', async () => {
    const { redis, client } = fakeRedis([['etg:qa:x']]);
    for (const env of ['LOCAL', 'DEV', 'TEST']) {
      const report = await new RedisNamespaceMonitorService(
        alerts() as never,
        redis,
        config(env) as never,
      ).check();
      expect(report.action).toBe('disabled');
    }
    expect(client.scan).not.toHaveBeenCalled();
  });

  it('never throws when Redis cannot be read', async () => {
    const a = alerts();
    const redis = {
      client: {
        scan: jest.fn(async () => {
          throw new Error('Command timed out');
        }),
      },
    };
    const report = await new RedisNamespaceMonitorService(
      a as never,
      redis as never,
      config('QA') as never,
    ).check();
    expect(report.action).toBe('unknown');
    expect(a.notify).not.toHaveBeenCalled();
  });
});
