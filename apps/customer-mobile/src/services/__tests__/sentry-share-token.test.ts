import { redactPath, redactText, scrubMobileBreadcrumb, scrubMobileEvent } from '../sentry-scrub';
import { ApiContractError } from '../http';

/** A transfer link token: whoever holds it can accept the ticket. */
const TOKEN = 'q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6';
const API = 'https://api-qa.eticketsgo.com/api';

describe('a share or transfer link token never reaches Sentry', () => {
  it('is replaced in a path and in free text', () => {
    expect(redactPath(`/public/share/${TOKEN}`)).toBe('/public/share/[token]');
    expect(redactPath(`/attendee-invites/${TOKEN}/accept`)).toBe(
      '/attendee-invites/[token]/accept',
    );
    expect(redactText(`opened https://qa.eticketsgo.com/share/${TOKEN} ok`)).toBe(
      'opened https://qa.eticketsgo.com/share/[token] ok',
    );
    // Ordinary paths are left alone.
    expect(redactPath('/tickets/cmx123abc/shares')).toBe('/tickets/cmx123abc/shares');
  });

  it('is replaced in breadcrumb data.url and data.urls', () => {
    const crumb = scrubMobileBreadcrumb({
      message: `POST ${API}/public/share/${TOKEN}`,
      data: {
        url: `${API}/attendee-invites/${TOKEN}/accept`,
        urls: [`${API}/public/share/${TOKEN}`],
        method: 'POST',
      },
    });
    expect(JSON.stringify(crumb)).not.toContain(TOKEN);
    expect((crumb.data as { url: string }).url).toBe(`${API}/attendee-invites/[token]/accept`);
  });

  it('is replaced in an error message, the request url, tags and extra', () => {
    const err = new ApiContractError(`/public/share/${TOKEN}`, 'permission: invalid_type');
    expect(err.message).not.toContain(TOKEN);
    expect(err.endpoint).toBe('/public/share/[token]');
    const out = scrubMobileEvent({
      message: err.message,
      exception: { values: [{ value: `Request failed: /attendee-invites/${TOKEN}/accept` }] },
      request: { url: `${API}/public/share/${TOKEN}` },
      tags: { route: `/share/${TOKEN}` },
      extra: { config: { url: `/public/share/${TOKEN}` } },
    });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('is replaced in a performance transaction name and its spans', () => {
    const out = scrubMobileEvent({
      transaction: `/share/${TOKEN}`,
      spans: [
        {
          description: `POST ${API}/attendee-invites/${TOKEN}/accept`,
          data: { url: `${API}/attendee-invites/${TOKEN}/accept`, 'http.method': 'POST' },
        },
      ],
    });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out.transaction).toBe('/share/[token]');
  });
});
