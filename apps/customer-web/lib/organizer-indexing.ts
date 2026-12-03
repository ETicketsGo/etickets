import type { Metadata } from 'next';
import { isIndexable } from './seo';

/**
 * Whether an organizer's public profile may be indexed by search engines.
 *
 * Owner rule (SEO review, 2026-12): "Established public organizer profiles with meaningful
 * content may remain indexable even when they have no upcoming events. Hide empty, private,
 * suspended or incomplete profiles from indexing."
 *
 * Indexed only when ALL of these hold:
 *  1. the platform approved the organizer (`approved` from the API: false while pending review,
 *     once rejected, and while suspended);
 *  2. it has a real name, at least ORGANIZER_MIN_NAME_CHARS characters;
 *  3. it says something about itself: a description of at least
 *     ORGANIZER_MIN_DESCRIPTION_CHARS characters, or a logo. Fifty characters is one plain
 *     sentence, more than a placeholder like "Events" or "Coming soon";
 *  4. it has put at least one event out to the public, upcoming or over
 *     (`publishedEventCount`). Upcoming events are NOT required: an established organizer
 *     between seasons stays findable.
 *
 * Anything else is `noindex, follow`. The page itself still answers 200: the public API serves
 * every organizer profile (it does not hide a suspended or pending one), and an event page links
 * to its organizer, so a 404 there would be a broken link. Whether those should 404 instead is an
 * owner decision, not made here.
 */
export const ORGANIZER_MIN_NAME_CHARS = 2;
export const ORGANIZER_MIN_DESCRIPTION_CHARS = 50;

export interface OrganizerForIndexing {
  name?: string | null;
  description?: string | null;
  logoUrl?: string | null;
  approved?: boolean;
  publishedEventCount?: number;
  /** The upcoming events the API lists; a floor for `publishedEventCount` on an older API. */
  events?: unknown[] | null;
}

const squash = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

/** The rule above. Pure. */
export function organizerIndexable(org: OrganizerForIndexing): boolean {
  if (org.approved !== true) return false;
  if (squash(org.name).length < ORGANIZER_MIN_NAME_CHARS) return false;
  const described = squash(org.description).length >= ORGANIZER_MIN_DESCRIPTION_CHARS;
  const hasLogo = Boolean(org.logoUrl?.trim());
  if (!described && !hasLogo) return false;
  const published = org.publishedEventCount ?? org.events?.length ?? 0;
  return published >= 1;
}

/** Robots metadata for an organizer's page. Off production every page is noindex, nofollow. */
export function organizerRobots(
  org: OrganizerForIndexing,
  indexable: boolean = isIndexable(),
): Metadata['robots'] {
  if (!indexable) return { index: false, follow: false };
  return organizerIndexable(org) ? { index: true, follow: true } : { index: false, follow: true };
}
