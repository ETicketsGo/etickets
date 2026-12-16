import { z } from 'zod';
import { ticketState } from './schema';

/**
 * Ticket transfer, as the website does it (ADR-032, Secure Experience Sharing).
 *
 * The website's TRANSFER button opens its Share dialog on "Transfer ownership": the holder picks
 * how long the link lasts, creates it (POST /tickets/:id/share with permission TRANSFER) and sends
 * it however they like. Nothing changes hands until the person who opens the link signs in and
 * accepts it (POST /attendee-invites/:token/accept). Accepting rotates the ticket's QR, so the
 * giver's code stops working, and from then on the API withholds the code from the giver.
 *
 * Every rule here is the website's, and the server checks each one again. These only decide
 * what the app offers; they never decide what happens.
 */

/** The website's window after a show starts before it counts as over (web-kit event-timing). */
export const LIVE_GRACE_MS = 180 * 60_000;

export interface TransferFacts {
  status: string;
  startsAt: string;
  ownedByViewer?: boolean;
  assignedToViewer?: boolean;
  transferred?: boolean | null;
}

/** Whether the show this ticket is for is over, by the website's rule. */
export function showHasEnded(startsAt: string, now: number = Date.now()): boolean {
  const start = new Date(startsAt).getTime();
  if (!Number.isFinite(start)) return false;
  return now >= start + LIVE_GRACE_MS;
}

/**
 * Whether this person can transfer this ticket today: they hold it, it is active, it has not
 * already been given away, and the show has not ended. The website's `isTransferable`, which is
 * the condition the server checks before it makes a transfer link.
 */
export function isTransferable(ticket: TransferFacts, now: number = Date.now()): boolean {
  return (
    ticket.status.toUpperCase() === 'ACTIVE' &&
    ticket.ownedByViewer !== false &&
    !ticket.transferred &&
    !showHasEnded(ticket.startsAt, now)
  );
}

/**
 * A ticket this viewer gave away: it was transferred and they are neither its holder nor the
 * attendee it is assigned to. They may still see that it exists; they must never see its code.
 */
export function gaveAway(ticket: TransferFacts): boolean {
  return Boolean(ticket.transferred) && ticket.ownedByViewer !== true && !ticket.assignedToViewer;
}

/**
 * Whether the pass may draw the entry code. Only an ACTIVE ticket shows one, never to somebody
 * who gave the ticket away, and never when the server withheld the credential (`presentable`
 * false). The server already withholds it from the giver; this is a second check on the
 * client, keyed on `transferred`, so a code is never drawn once the wallet says so.
 *
 * What it cannot do: a copy saved on the phone BEFORE the recipient accepted still says
 * "not transferred" and carries the old QR image, and offline the app cannot know better. That
 * code is already dead: accepting rotated the ticket's QR on the server, so the gate refuses it.
 * The next successful wallet read replaces the copy, and the pass then says "Transferred".
 */
export function mayShowCode(ticket: TransferFacts & { presentable?: boolean }): boolean {
  if (gaveAway(ticket)) return false;
  if (ticket.presentable === false) return false;
  return ticketState(ticket.status).showCode;
}

/** The pass's state word: "Transferred" once the ticket has been given away, as the website. */
export function passState(ticket: TransferFacts): ReturnType<typeof ticketState> {
  if (gaveAway(ticket)) return { label: 'Transferred', tone: 'neutral', showCode: false };
  return ticketState(ticket.status);
}

/* ---------- the transfer link (the website's Share dialog, on "Transfer ownership") ---------- */

/**
 * The kinds of link the app offers, from the website's three: View only and Transfer ownership.
 * Guest access (a live QR for somebody else) stays on the website.
 */
export type SharePermission = 'VIEW' | 'TRANSFER';

export const SHARE_PERMISSIONS: Record<
  SharePermission,
  { label: string; hint: string; note: string }
> = {
  VIEW: {
    label: 'View only',
    hint: 'See the ticket. No QR, no check-in.',
    note: 'View-only - no QR and no check-in. Revoke it anytime.',
  },
  TRANSFER: {
    label: 'Transfer ownership',
    hint: 'Give the ticket away; their QR replaces yours.',
    note: 'When they accept, your QR is replaced - the old one stops working.',
  },
};

/** The website shows Share to the ticket's holder; the server refuses anybody else. */
export function canShare(ticket: TransferFacts): boolean {
  return ticket.ownedByViewer !== false && !gaveAway(ticket);
}

export type ShareExpiry = '1h' | '6h' | '24h' | 'event_end' | 'never';

/** The website's expiry choices, in its order and words. It starts on 24 hours. */
export const SHARE_EXPIRIES: { value: ShareExpiry; label: string }[] = [
  { value: '1h', label: '1 hour' },
  { value: '6h', label: '6 hours' },
  { value: '24h', label: '24 hours' },
  { value: 'event_end', label: 'Until the event ends' },
  { value: 'never', label: 'Never' },
];
export const DEFAULT_SHARE_EXPIRY: ShareExpiry = '24h';

/** The website's words (storefront.shareDialog / storefront.sharedTicket), in plain ASCII. */
export const TRANSFER_COPY = {
  button: 'Transfer',
  shareButton: 'Share',
  title: 'Share this experience',
  whatCan: 'What can they do?',
  expires: 'Link expires',
  activeLinks: 'Active links',
  revoke: 'Revoke',
  create: 'Create link',
  cancel: 'Cancel',
  createdToast: 'Share link created.',
  revokedToast: 'Share revoked.',
  linkLabel: 'Share link',
  scanHint: 'Or let them scan this link',
  newLink: 'New link',
  done: 'Done',
  share: 'Send link',
} as const;

export const SHARED_TICKET_COPY = {
  unavailableTitle: "This link isn't available",
  sharedWithYou: 'Shared with you',
  showAtGate: 'Show this at the gate to check in.',
  qrHidden: 'The QR code is hidden on view-only links.',
  seat: 'Seat',
  where: 'Where',
  when: 'When',
  reference: 'Reference',
  takeOwnership: 'Take ownership',
  acceptHint: 'Accept to move this ticket into your wallet with a fresh QR.',
  accept: 'Accept ownership',
  signInToAccept: 'Sign in to accept',
  browseEvents: 'Browse events',
} as const;

const PERMISSION_LABEL: Record<string, string> = {
  VIEW: 'View only',
  GUEST: 'Guest access',
  TRANSFER: 'Transfer ownership',
};

/** A permission's name, or the API's spelling for one this build does not know. */
export function permissionLabel(permission: string): string {
  return PERMISSION_LABEL[permission] ?? permission;
}

/** The recipient's badge: the website's shorter "Transfer" for a transfer link. */
export function sharedPermissionBadge(permission: string): string {
  if (permission === 'GUEST') return 'Guest access';
  if (permission === 'TRANSFER') return 'Transfer';
  return 'View only';
}

/** "Transfer ownership - 2 opens", the website's line for a link still waiting. */
export function activeLinkLine(share: { permission: string; openCount: number }): string {
  const n = share.openCount;
  return `${permissionLabel(share.permission)} - ${n} ${n === 1 ? 'open' : 'opens'}`;
}

/** The message sent with the link, as the website's WhatsApp/SMS/email channels send it. */
export function shareMessage(title: string, link: string): string {
  return `Here's your ticket for ${title}: ${link}`;
}

/* ---------- API contracts (web-kit ShareCreated / ShareActivity / ResolvedShare) ---------- */

export const shareCreatedSchema = z.object({
  id: z.string(),
  shareUrl: z.string(),
  qrDataUrl: z.string().nullish(),
  permission: z.string(),
  expiresAt: z.string(),
});

export const shareActivityRowSchema = z.object({
  id: z.string(),
  permission: z.string(),
  status: z.string(),
  openCount: z.number().int().catch(0),
  expiresAt: z.string().nullish(),
});

export const shareActivitySchema = z.object({
  ticketId: z.string(),
  shares: z.array(shareActivityRowSchema),
});

export const resolvedShareSchema = z.object({
  permission: z.string(),
  resource: z.object({
    title: z.string(),
    subtitle: z.string().nullish(),
    status: z.string().nullish(),
    reference: z.string().nullish(),
    seatLabel: z.string().nullish(),
    venueName: z.string().nullish(),
    screenName: z.string().nullish(),
    cinemaName: z.string().nullish(),
    startsAt: z.string().nullish(),
    timeZone: z.string().nullish(),
    resourceType: z.string().nullish(),
  }),
  qrDataUrl: z.string().nullish(),
  canTransfer: z.boolean(),
  expiresAt: z.string().nullish(),
});

export type ShareCreated = z.infer<typeof shareCreatedSchema>;
export type ShareActivityRow = z.infer<typeof shareActivityRowSchema>;
export type ResolvedShare = z.infer<typeof resolvedShareSchema>;

/** The links still waiting to be opened: the website lists only PENDING ones, with Revoke. */
export function pendingShares(rows: readonly ShareActivityRow[]): ShareActivityRow[] {
  return rows.filter((row) => row.status === 'PENDING');
}

/** Where the recipient's page says the ticket is: the cinema and screen, else the venue. */
export function sharedPlace(resource: ResolvedShare['resource']): string | null {
  if (resource.cinemaName) {
    return [resource.cinemaName, resource.screenName].filter(Boolean).join(' - ');
  }
  return resource.venueName ?? null;
}

/**
 * A share token as the API mints it: 24 random bytes in base64url (32 characters). Anything else
 * in a link is not one of ours, and is not sent to the server.
 */
export const shareTokenSchema = z
  .string()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, 'not a share token');

/* ---------- the recipient's wallet ---------- */

export interface ReceivedGroup<T> {
  bookingId: string;
  title: string;
  startsAt: string;
  timezone: string | null;
  tickets: T[];
}

/**
 * Tickets this person was given, grouped by the booking they came from.
 *
 * The wallet lists bookings (GET /bookings), and a booking somebody else paid for is never in
 * that list - but its transferred tickets are in this person's GET /tickets, as on the website's
 * My tickets. A group is only reported once every booking page is loaded (`complete`), so an own
 * booking that simply has not been paged in yet is never mistaken for a gift.
 */
export function receivedGroups<
  T extends {
    bookingId: string;
    startsAt: string;
    timezone?: string | null;
    event: { title: string };
    ownedByViewer?: boolean;
    assignedToViewer?: boolean;
  },
>(
  tickets: readonly T[],
  ownBookingIds: ReadonlySet<string>,
  complete: boolean,
): ReceivedGroup<T>[] {
  if (!complete) return [];
  const groups = new Map<string, ReceivedGroup<T>>();
  for (const t of tickets) {
    if (ownBookingIds.has(t.bookingId)) continue;
    if (t.ownedByViewer !== true && t.assignedToViewer !== true) continue;
    const group = groups.get(t.bookingId) ?? {
      bookingId: t.bookingId,
      title: t.event.title,
      startsAt: t.startsAt,
      timezone: t.timezone ?? null,
      tickets: [],
    };
    group.tickets.push(t);
    groups.set(t.bookingId, group);
  }
  return [...groups.values()].sort(
    (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
  );
}
