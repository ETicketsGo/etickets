import { OrganizationStatus } from '@eticketsgo/shared-types';

/**
 * Which organizers the public can see, and buy from.
 *
 * Owner rule (2026-12): "Suspended organizers and their upcoming events must not remain
 * publicly accessible or discoverable." Only an APPROVED organizer is public. That is the
 * platform's rule for selling everywhere else already (a film or a show cannot go on sale for
 * an organization that is not approved, `MoviesService`/`ShowsService`), so a PENDING or
 * REJECTED organizer is treated the same as a SUSPENDED one: nothing of theirs is listed,
 * searched, recommended, put in a sitemap or sold.
 *
 * ── WHAT THIS DOES NOT TOUCH ───────────────────────────────────────────────────────
 * Nothing is deleted or changed. Their rows, events, bookings, tickets, payments and refunds
 * stay exactly as they are, and a customer who already bought keeps their booking pages,
 * tickets, receipts and refund route - those are read by booking id, never through the
 * public catalogue. Reinstating an organizer (back to APPROVED) brings everything back as it
 * was, because nothing was taken down: it is filtered on read.
 *
 * One definition, so the catalogue, the event page, the organizer page, the city list,
 * recommendations and the booking guard cannot disagree about who is public.
 */
export const PUBLIC_ORGANIZER_STATUS = OrganizationStatus.APPROVED;

/** The Prisma filter for "its organization is public": `{ organization: PUBLIC_ORGANIZER }`. */
export const PUBLIC_ORGANIZER = { status: PUBLIC_ORGANIZER_STATUS } as const;

/** Whether an organization with this status is public. Pure. */
export function isPublicOrganizer(status: string | null | undefined): boolean {
  return status === PUBLIC_ORGANIZER_STATUS;
}
