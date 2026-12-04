/**
 * The brand's other hostnames, answered with a permanent redirect to the one canonical site.
 *
 * Today the apex (eticketsgo.com) is GoDaddy forwarding, which drops the path (every
 * eticketsgo.com/<path> is a 404) and answers HEAD with 405; eticketsgo.in does not resolve at
 * all. Once the owner points those names at this service (docs/seo/SEO.md section 5), this
 * answers them here: 301, same path, same query, so links and search signals carry over.
 *
 * Production builds only (`indexable`): QA and UAT have their own hosts and must never bounce a
 * tester to the live site.
 */
const ALIASES = new Set(['eticketsgo.com', 'eticketsgo.in', 'www.eticketsgo.in']);
export const CANONICAL_ORIGIN = 'https://www.eticketsgo.com';

export function canonicalHostRedirect(input: {
  indexable: boolean;
  host: string | null | undefined;
  pathAndQuery: string;
}): string | null {
  if (!input.indexable) return null;
  const host = (input.host ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
  if (!ALIASES.has(host)) return null;
  const path = input.pathAndQuery.startsWith('/') ? input.pathAndQuery : `/${input.pathAndQuery}`;
  return `${CANONICAL_ORIGIN}${path}`;
}
