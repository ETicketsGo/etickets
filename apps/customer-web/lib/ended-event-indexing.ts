import type { Metadata } from 'next';
import { isIndexable } from './seo';

/**
 * Whether the page of an event that has ENDED may be indexed by search engines.
 *
 * Owner rule (SEO review, 2026-12): "Allow indexing of meaningful past event pages with genuine
 * content. Use noindex for thin, cancelled, private, duplicate or otherwise unsuitable pages."
 *
 * What reaches this function has already passed the API's own gate
 * (`apps/api/src/events/public-events.service.ts`, `publicOrEnded` / `endedEventVisible`): the
 * event was published, was never paused by an admin, and its organizer is approved (not
 * suspended). Draft, under-review, cancelled, paused and archived events, and any event of a
 * suspended organizer that has ended, answer 404 and never get a page at all. The schema has no
 * private or unlisted event, so "publicly listed" is the same as "published" today.
 *
 * On top of that, an ended page is indexed only when ALL of these hold:
 *  1. at least one of its dates actually took place (`endedAt` is set). The API leaves it null
 *     when every date was cancelled, and a page for an event that never happened is noise;
 *  2. it has a real title, at least ENDED_EVENT_MIN_TITLE_CHARS characters;
 *  3. it names its venue and city, so the page says where it was;
 *  4. the organizer wrote a real description: at least ENDED_EVENT_MIN_DESCRIPTION_CHARS
 *     characters of text once whitespace is collapsed, and not just the title again.
 *     200 characters is two or three plain sentences: enough to say what the event was, and
 *     more than the one-line placeholders ("Live music. Be there!") that make a thin page.
 *
 * Anything else is `noindex, follow`: the page stays up for old links and shares, and its links
 * on (organizer, other events) are still followed. Duplicates are handled by the canonical:
 * every event page names itself. An event page never carries Event markup or offers once it
 * has ended (see `buildEventJsonLd`), indexed or not.
 */
export const ENDED_EVENT_MIN_DESCRIPTION_CHARS = 200;
export const ENDED_EVENT_MIN_TITLE_CHARS = 3;

export interface EndedEventForIndexing {
  ended?: boolean;
  endedAt?: string | Date | null;
  title?: string | null;
  description?: string | null;
  venue?: { name?: string | null; city?: string | null } | null;
}

/** Text with every run of whitespace made one space, trimmed. */
function squash(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/** The rule above. Pure: the same event always gets the same answer. */
export function endedEventIndexable(event: EndedEventForIndexing): boolean {
  if (!event.ended) return false;
  if (!event.endedAt) return false;
  const title = squash(event.title);
  if (title.length < ENDED_EVENT_MIN_TITLE_CHARS) return false;
  if (!squash(event.venue?.name) || !squash(event.venue?.city)) return false;
  const description = squash(event.description);
  if (description.length < ENDED_EVENT_MIN_DESCRIPTION_CHARS) return false;
  if (description.toLowerCase() === title.toLowerCase()) return false;
  return true;
}

/**
 * The robots metadata for an ended event's page. Off production every page is already
 * `noindex, nofollow`, and so is this one.
 */
export function endedEventRobots(
  event: EndedEventForIndexing,
  indexable: boolean = isIndexable(),
): Metadata['robots'] {
  if (!indexable) return { index: false, follow: false };
  return endedEventIndexable(event)
    ? { index: true, follow: true }
    : { index: false, follow: true };
}
