import { describe, expect, it } from 'vitest';
import { canonicalHostRedirect } from './canonical-host';

describe('canonicalHostRedirect', () => {
  const go = (host: string | null, pathAndQuery = '/events/x?y=1', indexable = true) =>
    canonicalHostRedirect({ indexable, host, pathAndQuery });

  it('sends the apex and the .in names to www.eticketsgo.com, keeping path and query', () => {
    expect(go('eticketsgo.com')).toBe('https://www.eticketsgo.com/events/x?y=1');
    expect(go('ETicketsGo.in:443')).toBe('https://www.eticketsgo.com/events/x?y=1');
    expect(go('www.eticketsgo.in', '/')).toBe('https://www.eticketsgo.com/');
  });

  it('leaves the canonical host, other hosts and non-production builds alone', () => {
    expect(go('www.eticketsgo.com')).toBeNull();
    expect(go('customer-web-qa.up.railway.app')).toBeNull();
    expect(go(null)).toBeNull();
    expect(go('eticketsgo.com', '/', false)).toBeNull();
  });
});
