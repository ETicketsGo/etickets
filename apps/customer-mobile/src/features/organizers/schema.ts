import { z } from 'zod';
import { eventSummarySchema } from '@/features/discovery/schema';

/**
 * GET /public/organizers/:id, the profile the website's organizer page shows
 * (customer-web app/[locale]/organizers/[id]). Everything but the identity is optional: an older
 * API omits fields, and an organizer who has filled in nothing is still a page.
 */
export const organizerProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  verified: z.boolean().nullish(),
  memberSince: z.string().nullish(),
  eventCount: z.number().nullish(),
  description: z.string().nullish(),
  /** A path on the API (or an absolute URL an organizer pasted long ago). */
  logoUrl: z.string().nullish(),
  coverImageUrl: z.string().nullish(),
  website: z.string().nullish(),
  contactEmail: z.string().nullish(),
  contactPhone: z.string().nullish(),
  twitterUrl: z.string().nullish(),
  instagramUrl: z.string().nullish(),
  facebookUrl: z.string().nullish(),
  /** How many people follow them. A count only, never who. */
  followerCount: z.number().nullish(),
  events: z.array(eventSummarySchema).default([]),
});
export type OrganizerProfile = z.infer<typeof organizerProfileSchema>;

/** A path the API serves, as a URL on the API's host; an absolute URL passes through. */
export function assetUrl(path: string | null | undefined, apiUrl: string): string | null {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  return `${apiUrl.replace(/\/+$/, '')}${path.startsWith('/') ? '' : '/'}${path}`;
}

/** The profile's outside links the website offers, web pages only (never a `javascript:` URL). */
export function socialLinks(
  org: Pick<OrganizerProfile, 'website' | 'twitterUrl' | 'instagramUrl' | 'facebookUrl'>,
) {
  return [
    { label: 'Website', href: org.website },
    { label: 'X', href: org.twitterUrl },
    { label: 'Instagram', href: org.instagramUrl },
    { label: 'Facebook', href: org.facebookUrl },
  ].filter((s): s is { label: string; href: string } => !!s.href && /^https?:\/\//i.test(s.href));
}

/** "Organizer since <date> - 3 live events", as the website words it. */
export function liveEventsText(count: number | null | undefined): string {
  const n = count ?? 0;
  return `${n} live event${n === 1 ? '' : 's'}`;
}

/** "12 followers" / "1 follower" */
export function followerCountText(count: number): string {
  return `${count} ${count === 1 ? 'follower' : 'followers'}`;
}

/** An id the API could have issued: anything else is not worth asking for. */
export const ORGANIZER_ID = /^[A-Za-z0-9_-]{1,64}$/;
