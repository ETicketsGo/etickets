import { resolveDeepLink, targetPath, targetToHref } from '../deep-links';

/**
 * Deep links are attacker-reachable: anyone can put one in an email, a QR code, or a
 * web page. These tests are mostly about what the app REFUSES to do.
 */

const HOST = 'qa.eticketsgo.com';

describe('scheme handling', () => {
  it('accepts the custom scheme', () => {
    expect(resolveDeepLink('etickets://event/sunburn-arena-bengaluru')).toMatchObject({
      status: 'ok',
      target: { kind: 'event', slug: 'sunburn-arena-bengaluru' },
    });
  });

  it('accepts an https universal link on our own host', () => {
    expect(resolveDeepLink(`https://${HOST}/event/devconf-india-2026`, HOST)).toMatchObject({
      status: 'ok',
      target: { kind: 'event', slug: 'devconf-india-2026' },
    });
  });

  it.each([
    'javascript:alert(document.cookie)',
    'file:///data/data/com.eticketsgo.customer/databases/tickets.db',
    'intent://scan/#Intent;scheme=zxing;end',
    'content://com.android.providers/1',
    'data:text/html,<script>1</script>',
  ])('rejects %s outright', (url) => {
    const result = resolveDeepLink(url, HOST);
    expect(result.status).toBe('rejected');
  });

  it('rejects a malformed URL rather than guessing', () => {
    expect(resolveDeepLink('not a url', HOST).status).toBe('rejected');
  });
});

describe('host validation for web links', () => {
  it('refuses an https link from a look-alike host', () => {
    // Without this the app would open a real booking screen from a phishing page,
    // lending it the app's credibility.
    const result = resolveDeepLink('https://qa.eticketsgo.com.evil.example/booking/abc12345', HOST);

    expect(result).toMatchObject({ status: 'rejected' });
  });

  it('refuses any https link when no universal-link host is configured', () => {
    // A dev build with no host must not accept web links from everywhere.
    expect(resolveDeepLink('https://anything.example/event/x', null).status).toBe('rejected');
  });

  it('matches the host case-insensitively', () => {
    expect(resolveDeepLink(`https://QA.ETICKETSGO.COM/tickets`, HOST).status).toBe('ok');
  });
});

describe('parameter validation', () => {
  it('rejects a path-traversal attempt in a slug', () => {
    const result = resolveDeepLink('etickets://event/..%2F..%2Fadmin', HOST);
    expect(result.status).toBe('unknown');
  });

  it('rejects a slug carrying a query or scheme', () => {
    expect(resolveDeepLink('etickets://event/evil?x=1#y', HOST)).toMatchObject({
      // "evil" is a legal slug; the query and fragment are simply not part of it.
      status: 'ok',
      target: { kind: 'event', slug: 'evil' },
    });
    expect(resolveDeepLink('etickets://event/https:%2F%2Fevil.example', HOST).status).toBe(
      'unknown',
    );
  });

  it('rejects a booking id that is not identifier-shaped', () => {
    expect(resolveDeepLink('etickets://booking/../../x', HOST).status).toBe('unknown');
    expect(resolveDeepLink('etickets://booking/short', HOST).status).toBe('unknown');
    expect(resolveDeepLink("etickets://booking/abc';DROP TABLE", HOST).status).toBe('unknown');
  });

  it('accepts a real cuid booking id', () => {
    expect(resolveDeepLink('etickets://booking/cmsecjsgv000apk9z1mugtd8x', HOST)).toMatchObject({
      status: 'ok',
      target: { kind: 'booking', bookingId: 'cmsecjsgv000apk9z1mugtd8x' },
      requiresAuth: true,
    });
  });

  it('strips control characters out of a search query', () => {
    const result = resolveDeepLink('etickets://search?q=rock%00%0Aconcert', HOST);

    expect(result).toMatchObject({
      status: 'ok',
      target: { kind: 'search', query: 'rockconcert' },
    });
  });

  it('bounds an absurdly long search query', () => {
    const result = resolveDeepLink(`etickets://search?q=${'a'.repeat(5000)}`, HOST);

    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.target.kind !== 'search') return;
    expect(result.target.query?.length).toBe(120);
  });

  it('drops an invalid email on an auth link instead of passing it through', () => {
    const result = resolveDeepLink('etickets://login?email=<script>', HOST);

    expect(result).toMatchObject({ status: 'ok', target: { kind: 'login', email: undefined } });
  });

  it('keeps a valid email prefill', () => {
    expect(resolveDeepLink('etickets://register?email=a%40b.com', HOST)).toMatchObject({
      target: { kind: 'register', email: 'a@b.com' },
    });
  });
});

describe('unknown routes', () => {
  it('falls back to home rather than following the URL', () => {
    const result = resolveDeepLink('etickets://admin/settings', HOST);

    expect(result.status).toBe('unknown');
    expect(result.status === 'unknown' && result.target).toEqual({ kind: 'home' });
  });

  it('treats a bare scheme as home', () => {
    expect(resolveDeepLink('etickets://', HOST)).toMatchObject({ target: { kind: 'home' } });
  });
});

describe('authentication requirements', () => {
  it('marks bookings and tickets as needing a session', () => {
    expect(resolveDeepLink('etickets://tickets', HOST)).toMatchObject({ requiresAuth: true });
    expect(resolveDeepLink('etickets://booking/cmsecjsgv000apk9z1mugtd8x', HOST)).toMatchObject({
      requiresAuth: true,
    });
  });

  it('marks browsing routes as public', () => {
    for (const url of [
      'etickets://event/x-y',
      'etickets://movie/a-b',
      'etickets://search?q=jazz',
    ]) {
      expect(resolveDeepLink(url, HOST)).toMatchObject({ requiresAuth: false });
    }
  });

  it('does not treat an id in a link as authorization', () => {
    // The resolution says only "this is a booking route for this id". Whether the
    // holder of the phone may SEE that booking is decided by the API, not here.
    const result = resolveDeepLink('etickets://booking/cmsecjsgv000apk9z1mugtd8x', HOST);
    expect(result.status).toBe('ok');
    expect(Object.keys(result)).not.toContain('authorized');
  });
});

describe('route mapping', () => {
  it('maps every target kind to a real app route', () => {
    expect(targetToHref({ kind: 'event', slug: 's' })).toEqual({
      pathname: '/event/[slug]',
      params: { slug: 's' },
    });
    expect(targetToHref({ kind: 'session-seats', sessionId: 'id1', slug: 's' })).toEqual({
      pathname: '/session/[id]/seats',
      params: { id: 'id1', slug: 's' },
    });
    expect(targetToHref({ kind: 'booking', bookingId: 'b' })).toEqual({
      pathname: '/booking/[id]',
      params: { id: 'b' },
    });
    expect(targetToHref({ kind: 'tickets' })).toEqual({ pathname: '/(tabs)/tickets' });
    expect(targetToHref({ kind: 'home' })).toEqual({ pathname: '/(tabs)' });
  });

  it('omits optional params rather than passing undefined into the router', () => {
    expect(targetToHref({ kind: 'search' })).toEqual({ pathname: '/(tabs)/search' });
    expect(targetToHref({ kind: 'session-seats', sessionId: 'id1' })).toEqual({
      pathname: '/session/[id]/seats',
      params: { id: 'id1' },
    });
  });
});

describe('payment return', () => {
  it('resolves the payment return URL to the booking screen', () => {
    // followPaymentAction hands the browser etickets://booking/<id> as its return URL.
    // The screen it lands on re-reads the booking from the API — the return itself is
    // never treated as proof the payment settled.
    expect(resolveDeepLink('etickets://booking/cmsecjsgv000apk9z1mugtd8x')).toMatchObject({
      status: 'ok',
      target: { kind: 'booking' },
    });
  });
});

describe('hosted checkout return (Stripe on Android)', () => {
  const id = 'cmxax6n950005f5cmxnezk32w';

  it.each(['return', 'cancel'])('opens the booking for checkout/%s, behind sign-in', (kind) => {
    expect(resolveDeepLink(`etickets://checkout/${kind}?booking=${id}`)).toEqual({
      status: 'ok',
      target: { kind: 'booking', bookingId: id },
      requiresAuth: true,
    });
  });

  it.each([
    'etickets://checkout/return',
    'etickets://checkout/return?booking=',
    'etickets://checkout/return?booking=..%2Fadmin',
    'etickets://checkout/return?booking=bk_1',
    `etickets://checkout/return?booking=${'a'.repeat(65)}`,
    `etickets://checkout/paid?booking=${id}`,
    `etickets://checkout/return/extra?booking=${id}`,
    'etickets://checkout',
  ])('falls back to home for %s', (url) => {
    expect(resolveDeepLink(url)).toMatchObject({ status: 'unknown', target: { kind: 'home' } });
  });
});

describe('targetPath (the screen a link opens, for "already showing")', () => {
  it('matches the path the router shows', () => {
    expect(targetPath({ kind: 'event', slug: 'jazz-night' })).toBe('/event/jazz-night');
    expect(targetPath({ kind: 'movie', slug: 'the-long-monsoon' })).toBe('/movie/the-long-monsoon');
    expect(targetPath({ kind: 'booking', bookingId: 'cmx9abcdef' })).toBe('/booking/cmx9abcdef');
    expect(targetPath({ kind: 'session-seats', sessionId: 'cmx9abcdef', slug: 'x' })).toBe(
      '/session/cmx9abcdef/seats',
    );
    expect(targetPath({ kind: 'tickets' })).toBe('/tickets');
    expect(targetPath({ kind: 'home' })).toBe('/');
  });

  it('never claims a link with a query or prefill is already showing', () => {
    expect(targetPath({ kind: 'search', query: 'jazz' })).toBeNull();
    expect(targetPath({ kind: 'login', email: 'a@b.co' })).toBeNull();
    expect(targetPath({ kind: 'register' })).toBeNull();
  });
});

describe('web city pages', () => {
  it('opens Explore for /events/<country>/<city> instead of reading the country as a slug', () => {
    expect(resolveDeepLink('https://qa.eticketsgo.com/events/in/new-delhi', HOST)).toEqual({
      status: 'ok',
      target: { kind: 'search', query: 'new delhi', country: 'IN' },
      requiresAuth: false,
    });
    expect(resolveDeepLink('https://qa.eticketsgo.com/events/us/austin', HOST)).toMatchObject({
      target: { kind: 'search', query: 'austin', country: 'US' },
    });
  });

  it('a plain search link does not change the location', () => {
    const r = resolveDeepLink('https://qa.eticketsgo.com/search?q=comedy', HOST);
    expect(r).toMatchObject({ status: 'ok', target: { kind: 'search', query: 'comedy' } });
    expect(r.status === 'ok' && r.target.kind === 'search' && r.target.country).toBeFalsy();
  });

  it('opens Explore for a bare country page', () => {
    expect(resolveDeepLink('https://qa.eticketsgo.com/events/ca', HOST)).toMatchObject({
      status: 'ok',
      target: { kind: 'search' },
    });
  });

  it('still opens a normal event slug', () => {
    expect(resolveDeepLink('https://qa.eticketsgo.com/events/spring-gala', HOST)).toMatchObject({
      target: { kind: 'event', slug: 'spring-gala' },
    });
  });
});

describe('organizer pages', () => {
  const ID = 'cmwkxpxax006wqjw7sloqb3me';

  it('opens an organizer from the web link and the app link', () => {
    for (const url of [
      `https://${HOST}/organizers/${ID}`,
      `etickets://organizers/${ID}`,
      `etickets://organizer/${ID}`,
    ]) {
      expect(resolveDeepLink(url, HOST)).toMatchObject({
        status: 'ok',
        target: { kind: 'organizer', organizerId: ID },
        requiresAuth: false,
      });
    }
  });

  it('maps to the organizer screen and its path', () => {
    const target = { kind: 'organizer', organizerId: ID } as const;
    expect(targetToHref(target)).toEqual({ pathname: '/organizer/[id]', params: { id: ID } });
    expect(targetPath(target)).toBe(`/organizer/${ID}`);
  });

  it('refuses an id that is not one of ours, and falls back to Home', () => {
    for (const bad of ['..%2F..%2Fx', 'a', 'x y z 1234', '<script>']) {
      const r = resolveDeepLink(`https://${HOST}/organizers/${bad}`, HOST);
      expect(r.status).not.toBe('ok');
    }
    expect(resolveDeepLink(`https://${HOST}/organizers`, HOST)).toMatchObject({
      status: 'unknown',
      target: { kind: 'home' },
    });
  });
});
