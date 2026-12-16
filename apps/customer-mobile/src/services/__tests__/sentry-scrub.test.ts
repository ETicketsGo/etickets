import { scrubMobileEvent } from '../sentry-scrub';

describe('mobile Sentry scrub', () => {
  it('keeps only the account id and strips credentials and personal text', () => {
    const event = {
      message: 'failed for a@b.com OTP 482913',
      user: { id: 7, email: 'a@b.com', ip_address: '1.2.3.4' },
      exception: { values: [{ value: 'Bearer abc.def.ghi at +91 98765 43210' }] },
      request: {
        headers: { Authorization: 'Bearer S', accept: 'json' },
        data: { password: 'p' },
        cookies: { a: 'b' },
        query_string: 'token=S',
      },
      extra: { refreshToken: 'S', ok: 1 },
      breadcrumbs: [{ message: 'GET https://x.com/a?token=S', data: { authToken: 'S' } }],
    };
    const out = JSON.stringify(scrubMobileEvent(event));
    for (const leak of [
      'a@b.com',
      '482913',
      '1.2.3.4',
      'abc.def.ghi',
      '98765',
      'token=S',
      '"S"',
      '"p"',
    ]) {
      expect(out).not.toContain(leak);
    }
    expect(event.user).toEqual({ id: '7' });
    expect(event.request.headers.accept).toBe('json');
    expect(event.extra.ok).toBe(1);
  });
});
