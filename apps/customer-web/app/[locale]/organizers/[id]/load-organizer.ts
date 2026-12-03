import type { OrganizerProfile } from '@eticketsgo/web-kit';
import { runtimeValue } from '@eticketsgo/web-kit/runtime-config';
import { loadPublic } from '@/lib/public-api';

const BUILD_API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
/** The running environment's API base (runtime-config.ts), else this build's. */
export const apiBase = () => runtimeValue('API_URL', BUILD_API) ?? BUILD_API;

/** An id the API could have issued. Anything else is a 404 without asking. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The organizer's public profile. Cached by Next for an hour and shared by the layout (title,
 * canonical, Organization markup); the page reads its own fresh copy for the screen.
 */
export const loadOrganizer = async (id: string) =>
  ID.test(id)
    ? loadPublic<OrganizerProfile>(`${apiBase()}/public/organizers/${encodeURIComponent(id)}`)
    : ({ kind: 'not-found' } as const);

/** Events still to come, which is what makes the page worth finding in a search. */
export const upcomingCount = (org: OrganizerProfile) =>
  (org.events ?? []).filter((e) => Boolean(e.nextSessionAt)).length;
