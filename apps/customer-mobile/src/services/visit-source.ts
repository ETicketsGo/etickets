import { parseShareSource, type ShareSource } from '@eticketsgo/shared-types';

/**
 * Where this visit to an event came from, so a booking made in the app after tapping a
 * "New from {organizer}" push is tagged `push` - the app's version of the website remembering
 * `?src=` for the visit (customer-web lib/share-source.ts).
 *
 * In memory only, per event, and for a few hours: nothing about the person is stored, it is
 * forgotten when the app restarts, and it never follows the buyer to another event. The value is
 * checked against the same fixed allow-list the server applies.
 */
const TTL_MS = 6 * 3600_000;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,119}$/;
const visits = new Map<string, { source: ShareSource; at: number }>();

/** Remember the source for one event, from a push tap. Invalid input is ignored. */
export function rememberVisitSource(slug: unknown, source: unknown, now = Date.now()): void {
  const s = parseShareSource(source);
  if (!s || typeof slug !== 'string' || !SLUG.test(slug)) return;
  visits.set(slug, { source: s, at: now });
}

/** The source to send with a booking for this event, or undefined. */
export function visitSourceFor(
  slug: string | null | undefined,
  now = Date.now(),
): ShareSource | undefined {
  if (!slug) return undefined;
  const v = visits.get(slug);
  if (!v) return undefined;
  if (now - v.at > TTL_MS) {
    visits.delete(slug);
    return undefined;
  }
  return v.source;
}

/** The event slug and source a tapped push carries, when it is a follower push. */
export function pushVisit(data: unknown): { slug: string; source: ShareSource } | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const source = parseShareSource(d.source);
  const slug = d.eventSlug;
  if (!source || typeof slug !== 'string' || !SLUG.test(slug)) return null;
  return { slug, source };
}

/** For tests. */
export function clearVisitSources(): void {
  visits.clear();
}
