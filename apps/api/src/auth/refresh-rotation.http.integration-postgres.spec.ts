import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { AllExceptionsFilter } from '../common/all-exceptions.filter';

/**
 * integration-real-postgres, whole app over HTTP: refresh-token rotation and replay detection
 * after the 2026-11-26 production review (a lost rotation reply read as theft).
 *
 * What must stay true, against the real `UPDATE ... WHERE revokedAt IS NULL`:
 *  - two requests racing with one token: exactly one session comes out, the other is told
 *    SUPERSEDED, and nothing is burned;
 *  - a spent token presented after the window ends EVERY session (REUSE_DETECTED), whatever
 *    user agent or address it claims, and nothing revoked is ever reactivated;
 *  - the refusal is still 401 INVALID_REFRESH_TOKEN, which is all installed apps read;
 *  - signing in again afterwards works.
 *
 * Skips (never fabricates a pass) without a database.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../../.env', '../../../../../.env']) {
    try {
      const txt = readFileSync(resolve(__dirname, p), 'utf8');
      const m = txt.match(/^DATABASE_URL=(.*)$/m);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

const PASSWORD = 'Saffron-Turnstile-7314!';

describe('integration-real-postgres: refresh rotation and replay detection', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let base = '';
  let available = false;
  const suffix = `rt-rot-${Date.now()}`;
  const email = `buyer-${suffix}@test.invalid`;
  let userId = '';

  async function http(path: string, body: unknown, userAgent = 'jest-owner-device') {
    const res = await fetch(`${base}/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': userAgent },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json: json?.data ?? json };
  }
  const login = async () => {
    const r = await http('/auth/login', { email, password: PASSWORD });
    expect(r.status).toBeLessThan(300);
    return r.json as { accessToken: string; refreshToken: string };
  };
  const refresh = (token: string, userAgent?: string) =>
    http('/auth/refresh', { refreshToken: token }, userAgent);
  const live = () => db!.refreshToken.count({ where: { userId, revokedAt: null } });
  const reasonOf = (r: { status: number; json: any }) => {
    expect(r.status).toBe(401);
    expect(r.json.code).toBe('INVALID_REFRESH_TOKEN');
    return r.json.details?.reason as string | undefined;
  };
  /** Push a rotation back in time, as if the next presentation came much later. */
  const ageRotation = (hash: string) =>
    db!.$executeRawUnsafe(
      `UPDATE "RefreshToken" SET "revokedAt" = now() - interval '11 seconds' WHERE "tokenHash" = $1`,
      hash,
    );
  const hashOf = async (token: string) =>
    (await import('node:crypto')).createHash('sha256').update(token).digest('hex');

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED -- no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED -- DB unavailable');
      return;
    }
    process.env.DATABASE_URL = url;
    process.env.APP_ENV = process.env.APP_ENV ?? 'LOCAL';
    process.env.THROTTLE_LIMIT = '5000';
    process.env.AUTH_THROTTLE_LIMIT = '5000';
    // Imported only now: the per-route auth throttle reads AUTH_THROTTLE_LIMIT at import time.
    const { AppModule } = await import('../app.module');
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const user = await db!.user.create({
      data: {
        email,
        fullName: 'Rotation Buyer',
        passwordHash: await bcrypt.hash(PASSWORD, 10),
        roles: ['CUSTOMER'],
      },
    });
    userId = user.id;
  }, 120_000);

  afterAll(async () => {
    if (db && available) {
      await db.auditLog.deleteMany({ where: { actorUserId: userId } });
      await db.refreshToken.deleteMany({ where: { userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.$disconnect();
    }
    await app?.close();
  });

  it('the token is hashed at rest: no stored row holds the token itself', async () => {
    if (!available) return;
    const pair = await login();
    expect(await db!.refreshToken.count({ where: { tokenHash: pair.refreshToken } })).toBe(0);
    expect(
      await db!.refreshToken.count({ where: { tokenHash: await hashOf(pair.refreshToken) } }),
    ).toBe(1);
  });

  it('two tabs racing with one token: one session comes out, the other is SUPERSEDED, nothing burned', async () => {
    if (!available) return;
    await db!.refreshToken.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
    const pair = await login();
    const [a, b] = await Promise.all([refresh(pair.refreshToken), refresh(pair.refreshToken)]);
    const won = [a, b].filter((r) => r.status === 201 || r.status === 200);
    const lost = [a, b].filter((r) => r.status === 401);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(reasonOf(lost[0])).toBe('SUPERSEDED');
    expect(await live()).toBe(1);
    // The winner's session keeps working.
    const next = await refresh(won[0].json.refreshToken);
    expect(next.status).toBeLessThan(300);
  });

  it('the lost reply: a spent token presented after the window ends every session, whatever device it claims', async () => {
    if (!available) return;
    await db!.refreshToken.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
    const otherDevice = await login(); // a second signed-in device the burn must reach
    const pair = await login();
    const rotated = await refresh(pair.refreshToken); // the reply this client "never received"
    expect(rotated.status).toBeLessThan(300);
    await ageRotation(await hashOf(pair.refreshToken));
    // Same user agent as the owner: a matching fingerprint is not proof of anything.
    expect(reasonOf(await refresh(pair.refreshToken, 'jest-owner-device'))).toBe('REUSE_DETECTED');
    expect(await live()).toBe(0);
    const audit = await db!.auditLog.findFirst({
      where: { actorUserId: userId, action: 'AUTH_TOKEN_REUSE_DETECTED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.metadata).toMatchObject({ familyRevoked: true });
    // Nothing revoked comes back: neither the unused replacement nor the other device.
    expect(reasonOf(await refresh(rotated.json.refreshToken))).toBe('REUSE_DETECTED');
    expect(reasonOf(await refresh(otherDevice.refreshToken))).toBe('REUSE_DETECTED');
    expect(await live()).toBe(0);
    // Signing in again works.
    const again = await login();
    expect((await refresh(again.refreshToken)).status).toBeLessThan(300);
  });

  it('inside the window, a replacement already rotated again is a replay, not a sibling tab', async () => {
    if (!available) return;
    await db!.refreshToken.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
    const pair = await login();
    const second = await refresh(pair.refreshToken);
    const third = await refresh(second.json.refreshToken);
    expect(third.status).toBeLessThan(300);
    expect(reasonOf(await refresh(pair.refreshToken, 'some-other-agent'))).toBe('REUSE_DETECTED');
    expect(await live()).toBe(0);
  });

  it('a signed-out token is a replay at once, and an unknown token burns nothing', async () => {
    if (!available) return;
    await db!.refreshToken.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
    const keep = await login();
    expect(reasonOf(await refresh('not-a-real-token'))).toBe('SESSION_ENDED');
    expect(await live()).toBe(1);
    const gone = await login();
    const out = await http('/auth/logout', { refreshToken: gone.refreshToken });
    expect(out.status).toBeLessThan(300);
    expect(reasonOf(await refresh(gone.refreshToken))).toBe('REUSE_DETECTED');
    expect(reasonOf(await refresh(keep.refreshToken))).toBe('REUSE_DETECTED');
    expect(await live()).toBe(0);
  });
});
