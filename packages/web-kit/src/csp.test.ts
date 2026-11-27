import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCsp, cspReportOnlyHeader, scrubCspReports, scrubUrl } from '../csp.mjs';
import { createCspReportHandler } from '../csp-report-route.mjs';

const directive = (policy: string, name: string) =>
  policy
    .split('; ')
    .find((d) => d.startsWith(name + ' '))
    ?.split(' ')
    .slice(1) ?? [];

describe('report-only Content-Security-Policy', () => {
  it('is OFF unless the build says CSP_REPORT_ONLY=on (production stays as it is)', () => {
    expect(cspReportOnlyHeader({ app: 'customer-web', env: {} })).toBeNull();
    expect(
      cspReportOnlyHeader({ app: 'customer-web', env: { CSP_REPORT_ONLY: 'off' } }),
    ).toBeNull();
    const on = cspReportOnlyHeader({
      app: 'customer-web',
      env: { CSP_REPORT_ONLY: 'on', NEXT_PUBLIC_API_URL: 'https://api.eticketsgo.com/api' },
    });
    expect(on?.key).toBe('Content-Security-Policy-Report-Only');
    // Never the enforcing header in this phase.
    expect(on?.key).not.toBe('Content-Security-Policy');
  });

  it('the switch reaches the build: turbo passes CSP_REPORT_ONLY to `next build`', () => {
    // Turbo's strict env mode hands a task only declared variables (NEXT_PUBLIC_* are inferred).
    // Without this the QA variable was set, the Dockerfile passed it, and turbo dropped it.
    const turbo = JSON.parse(readFileSync(resolve(__dirname, '../../../turbo.json'), 'utf8'));
    expect(turbo.tasks.build.env).toEqual(
      expect.arrayContaining(['CSP_REPORT_ONLY', 'CSP_IMG_ORIGINS']),
    );
  });

  it('storefront: Razorpay and Turnstile allowed, the API origin is where data may go', () => {
    const p = buildCsp({ app: 'customer-web', apiUrls: ['https://api.eticketsgo.com/api'] });
    expect(directive(p, 'script-src')).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://checkout.razorpay.com',
        'https://challenges.cloudflare.com',
      ]),
    );
    expect(directive(p, 'script-src')).not.toContain("'unsafe-eval'");
    expect(directive(p, 'connect-src')).toEqual(
      expect.arrayContaining(["'self'", 'https://api.eticketsgo.com']),
    );
    expect(directive(p, 'connect-src')).not.toContain('https:');
    expect(directive(p, 'frame-src')).toContain('https://api.razorpay.com');
    expect(directive(p, 'object-src')).toEqual(["'none'"]);
    expect(directive(p, 'base-uri')).toEqual(["'self'"]);
    expect(directive(p, 'report-uri')).toEqual(['/api/csp-report']);
  });

  it('images: the exact bucket origin when the build names it, else any r2.dev (report-only only)', () => {
    const exact = cspReportOnlyHeader({
      app: 'customer-web',
      env: {
        CSP_REPORT_ONLY: 'on',
        CSP_IMG_ORIGINS: 'https://pub-abc.r2.dev/public/x, https://media.eticketsgo.com',
      },
    })!;
    expect(directive(exact.value, 'img-src')).toEqual(
      expect.arrayContaining(['https://pub-abc.r2.dev', 'https://media.eticketsgo.com']),
    );
    expect(directive(exact.value, 'img-src')).not.toContain('https://*.r2.dev');
    expect(directive(buildCsp({ app: 'organizer-web' }), 'img-src')).toContain('https://*.r2.dev');
  });

  it('admin console: no payment provider may load at all', () => {
    const p = buildCsp({ app: 'admin-web', apiUrls: ['https://api.eticketsgo.com/api'] });
    expect(p).not.toContain('razorpay');
    expect(directive(p, 'script-src')).toContain('https://challenges.cloudflare.com');
  });

  it('with no API origin known at build time, falls back to our API domains only', () => {
    const p = buildCsp({ app: 'organizer-web' });
    expect(directive(p, 'connect-src')).toEqual(
      expect.arrayContaining(['https://*.eticketsgo.com', 'https://*.up.railway.app']),
    );
  });
});

describe('CSP reports never carry secrets into our logs', () => {
  it('URLs keep origin and path shape; query, fragment, ids and tokens go', () => {
    expect(
      scrubUrl('https://www.eticketsgo.com/booking/cmwy8cqpm004ouog9u3n9syzm/payment?paid=1#x'),
    ).toBe('https://www.eticketsgo.com/booking/:id/payment');
    expect(scrubUrl('https://www.eticketsgo.com/share/9f2c1e7a-55b2-4d1e-9a7e-2f1c8d3e4b5a')).toBe(
      'https://www.eticketsgo.com/share/:id',
    );
    expect(
      scrubUrl('https://www.eticketsgo.com/unsubscribe/eyJhbGciOiJIUzI1NiJ9xxxxxxxxxxxxxxxxx'),
    ).toBe('https://www.eticketsgo.com/unsubscribe/:id');
    expect(scrubUrl('https://www.eticketsgo.com/en/events/diwali-mela')).toBe(
      'https://www.eticketsgo.com/en/events/diwali-mela',
    );
    expect(scrubUrl('inline')).toBe('inline');
    expect(scrubUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe('data');
    expect(scrubUrl('javascript:alert(1)')).toBe('javascript:');
    expect(scrubUrl('not a url')).toBeNull();
  });

  it('a legacy report keeps only what fixes a policy; the script sample is dropped', () => {
    const raw = JSON.stringify({
      'csp-report': {
        'document-uri':
          'https://www.eticketsgo.com/booking/access/abcdefghijklmnopqrstuvwxyz123456?t=secret',
        'violated-directive': 'script-src-elem',
        'effective-directive': 'script-src-elem',
        'blocked-uri': 'https://evil.example/steal.js?token=etg_refresh_value',
        'source-file': 'https://www.eticketsgo.com/_next/static/chunks/app.js?v=1',
        'line-number': 12,
        'column-number': 4,
        'script-sample': 'localStorage.getItem("etg_refresh")',
        'original-policy': 'default-src ...',
        referrer: 'https://www.eticketsgo.com/account?email=a@b.c',
        disposition: 'report',
      },
    });
    const [r] = scrubCspReports(raw);
    expect(r).toEqual({
      directive: 'script-src-elem',
      blocked: 'https://evil.example/steal.js',
      page: 'https://www.eticketsgo.com/booking/access/:id',
      source: 'https://www.eticketsgo.com/_next/static/chunks/app.js',
      line: 12,
      column: 4,
      disposition: 'report',
    });
    const text = JSON.stringify(r);
    for (const secret of ['secret', 'etg_refresh', 'localStorage', 'a@b.c', 'token=']) {
      expect(text).not.toContain(secret);
    }
  });

  it('Reporting API batches are read too; junk yields nothing', () => {
    const batch = JSON.stringify([
      {
        type: 'csp-violation',
        body: {
          effectiveDirective: 'connect-src',
          blockedURL: 'https://x.example/a?b=c',
          documentURL: 'https://www.eticketsgo.com/',
        },
      },
    ]);
    expect(scrubCspReports(batch)).toEqual([
      expect.objectContaining({
        directive: 'connect-src',
        blocked: 'https://x.example/a',
        page: 'https://www.eticketsgo.com/',
      }),
    ]);
    expect(scrubCspReports('not json')).toEqual([]);
    expect(scrubCspReports('{"hello":1}')).toEqual([]);
  });

  it('the endpoint always answers 204, ignores oversized bodies and caps what it logs', async () => {
    const lines: string[] = [];
    const POST = createCspReportHandler('customer-web', (l) => lines.push(l));
    const report = JSON.stringify({
      'csp-report': { 'effective-directive': 'img-src', 'blocked-uri': 'https://x.example/i.png' },
    });
    const res = await POST(
      new Request('https://w.test/api/csp-report', { method: 'POST', body: report }),
    );
    expect(res.status).toBe(204);
    expect(lines[0]).toContain('"app":"customer-web"');
    const big = 'x'.repeat(20_000);
    const before = lines.length;
    const res2 = await POST(
      new Request('https://w.test/api/csp-report', {
        method: 'POST',
        body: big,
        headers: { 'content-length': String(big.length) },
      }),
    );
    expect(res2.status).toBe(204);
    expect(lines.length).toBe(before);
    for (let i = 0; i < 400; i++) {
      await POST(new Request('https://w.test/api/csp-report', { method: 'POST', body: report }));
    }
    expect(lines.length).toBeLessThanOrEqual(300);
  });
});
