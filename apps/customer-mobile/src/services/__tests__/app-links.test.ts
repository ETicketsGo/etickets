import { resolveDeepLink } from '../deep-links';

/**
 * Which https links on the web host the Android app takes over (Android App Links).
 *
 * Once the website publishes /.well-known/assetlinks.json for the Play signing key, Android
 * opens every claimed link in the app without asking. A claimed path the app cannot show is
 * therefore worse than an unclaimed one: the claim used to include /booking, and the app
 * resolved every website booking page to Home, so a guest who tapped "View your tickets" in
 * their email lost the tickets. This test keeps the claim and the app's routes in step.
 */

const HOST = 'www.eticketsgo.com';

function loadConfig() {
  // The intent filter is only declared when the web host is configured, as in the store build.
  process.env.EXPO_PUBLIC_WEB_HOST = HOST;
  let mod: typeof import('../../../app.config') | undefined;
  jest.isolateModules(() => {
    // isolateModules needs a synchronous load, so the env var above is read at import.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../../../app.config');
  });
  const resolved = mod!.default({
    config: {} as never,
    projectRoot: '',
    staticConfigPath: null,
    packageJsonPath: '',
  });
  return { resolved, prefixes: mod!.APP_LINK_PATH_PREFIXES };
}

describe('Android App Links claim', () => {
  const { resolved, prefixes } = loadConfig();
  const filters = resolved.android?.intentFilters ?? [];
  const data = filters.flatMap((f) => (Array.isArray(f.data) ? f.data : f.data ? [f.data] : []));

  afterAll(() => {
    delete process.env.EXPO_PUBLIC_WEB_HOST;
  });

  it('is verified, https only, on the web host', () => {
    expect(filters).toHaveLength(1);
    expect(filters[0].autoVerify).toBe(true);
    for (const d of data) {
      expect(d.scheme).toBe('https');
      expect(d.host).toBe(HOST);
    }
  });

  it('claims exactly the event, film, share and organizer pages', () => {
    const all = ['/events/', '/movies/', '/share/', '/organizers/'];
    expect(data.map((d) => d.pathPrefix)).toEqual(all);
    expect(prefixes).toEqual(all);
  });

  it('opens every claimed page on its own screen, never on the Home fallback', () => {
    expect(resolveDeepLink(`https://${HOST}/events/crochet-social-3511b4`, HOST)).toMatchObject({
      status: 'ok',
      target: { kind: 'event', slug: 'crochet-social-3511b4' },
    });
    expect(resolveDeepLink(`https://${HOST}/movies/some-film`, HOST)).toMatchObject({
      status: 'ok',
      target: { kind: 'movie', slug: 'some-film' },
    });
    const token = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi';
    expect(resolveDeepLink(`https://${HOST}/share/${token}`, HOST)).toMatchObject({
      status: 'ok',
      target: { kind: 'share', token },
      requiresAuth: false,
    });
    expect(
      resolveDeepLink(`https://${HOST}/organizers/cmwkxpxax006wqjw7sloqb3me`, HOST),
    ).toMatchObject({
      status: 'ok',
      target: { kind: 'organizer', organizerId: 'cmwkxpxax006wqjw7sloqb3me' },
    });
  });

  it('leaves the website booking pages in the browser', () => {
    const claimed = (path: string) =>
      data.some((d) => typeof d.pathPrefix === 'string' && path.startsWith(d.pathPrefix));
    for (const path of [
      '/booking/access/AbC123tokenXYZ', // a guest's ticket email
      '/booking/find',
      '/booking/cmxagrqdp000nr80xmhehptps/confirmation',
      '/booking/cmxagrqdp000nr80xmhehptps/payment',
      '/events', // the list, which the app has no https route for
      '/movies',
      '/organizers', // the list, which the app has no https route for
      '/checkout/success',
      '/login',
    ]) {
      expect({ path, claimed: claimed(path) }).toEqual({ path, claimed: false });
    }
  });
});
