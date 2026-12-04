import {
  PUBLIC_CATALOGUE_CACHE_PATTERNS,
  PublicCataloguePurgeService,
  STOREFRONT_REVALIDATE_TIMEOUT_MS,
} from './public-catalogue-purge.service';

/**
 * A suspension or reinstatement drops the cached public catalogue: the API's Redis keys first,
 * then the storefront's copy through its guarded revalidate route. Never throws.
 */
const SECRET = 'x'.repeat(48);

function setup(env: Record<string, string | undefined>) {
  const order: string[] = [];
  const cache = {
    invalidateByPattern: jest.fn(async (pattern: string) => {
      order.push(`redis:${pattern}`);
      return 1;
    }),
  };
  const config = { get: jest.fn((key: string) => env[key]) };
  const service = new PublicCataloguePurgeService(cache as never, config as never);
  const fetchMock = jest.fn(async (..._args: unknown[]) => {
    order.push('storefront');
    return new Response('{"ok":true}', { status: 200 });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return { service, cache, fetchMock, order };
}

describe('PublicCataloguePurgeService', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('drops the API catalogue keys, then asks the storefront to drop its copy', async () => {
    const { service, fetchMock, order } = setup({
      STOREFRONT_REVALIDATE_SECRET: SECRET,
      CUSTOMER_WEB_URL: 'https://shop.example.test/',
    });

    await service.purge('organizer-suspended', 'org-1');

    expect(order).toEqual([
      ...PUBLIC_CATALOGUE_CACHE_PATTERNS.map((p) => `redis:${p}`),
      'storefront',
    ]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://shop.example.test/api/revalidate');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`);
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'organizer-suspended' });
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(STOREFRONT_REVALIDATE_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it('prefers the explicit STOREFRONT_REVALIDATE_URL (a private address)', async () => {
    const { service, fetchMock } = setup({
      STOREFRONT_REVALIDATE_SECRET: SECRET,
      STOREFRONT_REVALIDATE_URL: 'http://storefront.internal:3000/api/revalidate',
      CUSTOMER_WEB_URL: 'https://shop.example.test',
    });

    await service.purge('organizer-reinstated', 'org-1');

    expect(fetchMock.mock.calls[0][0]).toBe('http://storefront.internal:3000/api/revalidate');
  });

  it('without the secret: still drops the API keys, never calls the storefront', async () => {
    const { service, cache, fetchMock } = setup({ CUSTOMER_WEB_URL: 'https://shop.example.test' });

    await service.purge('organizer-suspended', 'org-1');
    await service.purge('organizer-suspended', 'org-2');

    expect(cache.invalidateByPattern).toHaveBeenCalledTimes(
      PUBLIC_CATALOGUE_CACHE_PATTERNS.length * 2,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a short secret or a missing URL as not configured', async () => {
    const short = setup({
      STOREFRONT_REVALIDATE_SECRET: 'short',
      CUSTOMER_WEB_URL: 'https://a.test',
    });
    await short.service.purge('organizer-suspended', 'org-1');
    expect(short.fetchMock).not.toHaveBeenCalled();

    const noUrl = setup({ STOREFRONT_REVALIDATE_SECRET: SECRET });
    await noUrl.service.purge('organizer-suspended', 'org-1');
    expect(noUrl.fetchMock).not.toHaveBeenCalled();
  });

  it('never throws: a storefront that is down, refuses, or times out is only logged', async () => {
    const { service, fetchMock } = setup({
      STOREFRONT_REVALIDATE_SECRET: SECRET,
      CUSTOMER_WEB_URL: 'https://shop.example.test',
    });
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.purge('organizer-suspended', 'org-1')).resolves.toBeUndefined();

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(service.purge('organizer-suspended', 'org-1')).resolves.toBeUndefined();

    fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    await expect(service.purge('organizer-suspended', 'org-1')).resolves.toBeUndefined();
  });

  it('never throws when the Redis purge itself blows up', async () => {
    const { service, cache } = setup({});
    cache.invalidateByPattern.mockRejectedValueOnce(new Error('redis gone'));
    await expect(service.purge('organizer-suspended', 'org-1')).resolves.toBeUndefined();
  });
});
