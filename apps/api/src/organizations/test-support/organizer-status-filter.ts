/**
 * Test support: did any database call filter on the organizer's status?
 *
 * The suspended-organizer rule (organizations/public-organizer.ts) hides an organizer who is not
 * approved from every PUBLIC read. The reads a customer who already bought depends on - their
 * booking, tickets, receipt, refund - must never pick that filter up, or a suspension would lock
 * people out of tickets they paid for. A mock returns rows whatever the `where` says, so a test
 * that only checks the answer would not notice such a filter; this looks at the queries.
 *
 * Walks every jest mock function reachable from `prisma` (including a transaction client) and
 * reports any call whose arguments contain `organization: { status: ... }` at any depth.
 */
export function organizerStatusFilters(prisma: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();

  const scanArg = (value: unknown, path: string, depth: number): void => {
    if (!value || typeof value !== 'object' || depth > 12) return;
    if (Array.isArray(value)) {
      value.forEach((v, i) => scanArg(v, `${path}[${i}]`, depth + 1));
      return;
    }
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        key === 'organization' &&
        v &&
        typeof v === 'object' &&
        'status' in (v as Record<string, unknown>)
      ) {
        found.push(`${path}.organization.status`);
      }
      scanArg(v, `${path}.${key}`, depth + 1);
    }
  };

  const walk = (node: unknown, path: string, depth: number): void => {
    if (!node || depth > 4 || seen.has(node)) return;
    seen.add(node);
    if (typeof node === 'function' && 'mock' in node) {
      const calls = (node as unknown as { mock: { calls: unknown[][] } }).mock.calls;
      calls.forEach((args, i) => scanArg(args, `${path}#${i}`, 0));
      return;
    }
    if (typeof node !== 'object') return;
    for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
      walk(v, path ? `${path}.${key}` : key, depth + 1);
    }
  };

  walk(prisma, '', 0);
  return found;
}
