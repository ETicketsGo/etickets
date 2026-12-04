import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { revalidateTag, revalidatePath } = vi.hoisted(() => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidateTag, revalidatePath }));

import { POST } from './route';
import { CATALOGUE_TAG } from '@/lib/catalogue-cache';
import { bearerToken, revalidateSecret, secretMatches } from '@/lib/revalidate-secret';
import { loadPublic } from '@/lib/public-api';

const SECRET = 's'.repeat(48);

const post = (headers: Record<string, string> = {}, body?: unknown) =>
  POST(
    new Request('http://localhost/api/revalidate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

describe('POST /api/revalidate', () => {
  beforeEach(() => {
    revalidateTag.mockReset();
    revalidatePath.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is off (503, nothing purged) while the secret is unset or too short', async () => {
    vi.stubEnv('STOREFRONT_REVALIDATE_SECRET', '');
    expect((await post({ authorization: 'Bearer anything' })).status).toBe(503);
    vi.stubEnv('STOREFRONT_REVALIDATE_SECRET', 'short');
    expect((await post({ authorization: 'Bearer short' })).status).toBe(503);
    expect(revalidateTag).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('refuses a missing or wrong secret (401, nothing purged)', async () => {
    vi.stubEnv('STOREFRONT_REVALIDATE_SECRET', SECRET);
    expect((await post()).status).toBe(401);
    expect((await post({ authorization: `Bearer ${SECRET}x` })).status).toBe(401);
    expect((await post({ authorization: SECRET })).status).toBe(401);
    expect(revalidateTag).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('drops the whole public catalogue with the right secret', async () => {
    vi.stubEnv('STOREFRONT_REVALIDATE_SECRET', SECRET);
    const res = await post(
      { authorization: `Bearer ${SECRET}` },
      { reason: 'organizer-suspended' },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(revalidateTag).toHaveBeenCalledWith(CATALOGUE_TAG);
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
  });

  it('purges even without a body', async () => {
    vi.stubEnv('STOREFRONT_REVALIDATE_SECRET', SECRET);
    expect((await post({ authorization: `Bearer ${SECRET}` })).status).toBe(200);
    expect(revalidateTag).toHaveBeenCalledWith(CATALOGUE_TAG);
  });
});

describe('the secret helpers', () => {
  it('reads the secret only when it is long enough', () => {
    expect(revalidateSecret({} as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(
      revalidateSecret({
        STOREFRONT_REVALIDATE_SECRET: ` ${SECRET} `,
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(SECRET);
  });

  it('matches only the exact secret', () => {
    expect(secretMatches(SECRET, SECRET)).toBe(true);
    expect(secretMatches(SECRET, SECRET.slice(1))).toBe(false);
    expect(secretMatches(SECRET, null)).toBe(false);
    expect(secretMatches(SECRET, '')).toBe(false);
  });

  it('takes the token from a Bearer header only', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer abc')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken(null)).toBeNull();
  });
});

describe('cached catalogue reads carry the tag the purge drops', () => {
  it('tags every loadPublic fetch', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }));
    await loadPublic('http://api.test/public/organizers/x', fetcher as unknown as typeof fetch);
    const init = (fetcher.mock.calls[0] as unknown[])[1] as { next?: { tags?: string[] } };
    expect(init.next?.tags).toContain(CATALOGUE_TAG);
  });
});
