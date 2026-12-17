import { z } from 'zod';
import { t, tk } from '@/i18n';
import { cancelledShow, ticketState } from './schema';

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
  /** Set when the show (or its event) was cancelled. Absent from an older API. */
  showCancellation?: { scope: string } | null;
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
    !ticket.showCancellation &&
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
  // A cancelled show opens no gate: no code, even one cached before the cancellation.
  if (ticket.showCancellation) return false;
  if (gaveAway(ticket)) return false;
  if (ticket.presentable === false) return false;
  return ticketState(ticket.status).showCode;
}

/** The pass's state word: "Transferred" once the ticket has been given away, as the website. */
export function passState(ticket: TransferFacts): ReturnType<typeof ticketState> {
  const cancelled = cancelledShow(ticket);
  if (cancelled) return { label: cancelled.title, tone: 'error', showCode: false };
  if (gaveAway(ticket))
    return { label: t('common.ticketStatus.TRANSFERRED'), tone: 'neutral', showCode: false };
  return ticketState(ticket.status);
}

/* ---------- the transfer link (the website's Share dialog, on "Transfer ownership") ---------- */

/**
 * The kinds of link the app offers, from the website's three: View only and Transfer ownership.
 * Guest access (a live QR for somebody else) stays on the website.
 */
export type SharePermission = 'VIEW' | 'TRANSFER';

/**
 * A table of message keys whose values are looked up when READ, so a language change shows up
 * the next time a screen renders them. The keys are marked with tk() where they are written.
 */
function lazyText<T extends Record<string, string>>(keys: T): { readonly [K in keyof T]: string } {
  const out = {} as { [K in keyof T]: string };
  for (const name of Object.keys(keys) as (keyof T)[]) {
    Object.defineProperty(out, name, { enumerable: true, get: () => t(keys[name]) });
  }
  return out;
}

export const SHARE_PERMISSIONS: Record<
  SharePermission,
  { readonly label: string; readonly hint: string; readonly note: string }
> = {
  VIEW: lazyText({
    label: tk('storefront.shareDialog.permission.VIEW.label'),
    hint: tk('storefront.shareDialog.permission.VIEW.hint'),
    note: tk('storefront.shareDialog.note.VIEW'),
  }),
  TRANSFER: lazyText({
    label: tk('storefront.shareDialog.permission.TRANSFER.label'),
    hint: tk('storefront.shareDialog.permission.TRANSFER.hint'),
    note: tk('storefront.shareDialog.note.TRANSFER'),
  }),
};

/** The website shows Share to the ticket's holder; the server refuses anybody else. */
export function canShare(ticket: TransferFacts): boolean {
  // Nothing to pass on for a cancelled show: the ticket cannot be used.
  return ticket.ownedByViewer !== false && !gaveAway(ticket) && !ticket.showCancellation;
}

export type ShareExpiry = '1h' | '6h' | '24h' | 'event_end' | 'never';

/** The website's expiry choices, in its order and words. It starts on 24 hours. */
export const SHARE_EXPIRIES: { value: ShareExpiry; label: string }[] = (
  [
    ['1h', tk('storefront.shareDialog.expiry.oneHour')],
    ['6h', tk('storefront.shareDialog.expiry.sixHours')],
    ['24h', tk('storefront.shareDialog.expiry.dayHours')],
    ['event_end', tk('storefront.shareDialog.expiry.eventEnd')],
    ['never', tk('storefront.shareDialog.expiry.never')],
  ] as [ShareExpiry, string][]
).map(([value, key]) => ({
  value,
  get label() {
    return t(key);
  },
}));
export const DEFAULT_SHARE_EXPIRY: ShareExpiry = '24h';

/** The website's words (storefront.shareDialog / storefront.sharedTicket). */
export const TRANSFER_COPY = lazyText({
  button: tk('mobileBooking.transfer.button'),
  shareButton: tk('common.action.share'),
  title: tk('storefront.shareDialog.title'),
  whatCan: tk('storefront.shareDialog.whatCan'),
  expires: tk('storefront.shareDialog.expires'),
  activeLinks: tk('storefront.shareDialog.activeLinks'),
  revoke: tk('storefront.shareDialog.revoke'),
  create: tk('storefront.shareDialog.create'),
  cancel: tk('common.action.cancel'),
  createdToast: tk('storefront.shareDialog.createdToast'),
  revokedToast: tk('storefront.shareDialog.revokedToast'),
  linkLabel: tk('storefront.shareDialog.linkLabel'),
  scanHint: tk('storefront.shareDialog.scanHint'),
  newLink: tk('storefront.shareDialog.newLink'),
  done: tk('common.action.done'),
  share: tk('mobileBooking.transfer.sendLink'),
});

export const SHARED_TICKET_COPY = lazyText({
  unavailableTitle: tk('storefront.sharedTicket.unavailableTitle'),
  sharedWithYou: tk('storefront.sharedTicket.sharedWithYou'),
  showAtGate: tk('storefront.sharedTicket.showAtGate'),
  qrHidden: tk('storefront.sharedTicket.qrHidden'),
  seat: tk('storefront.sharedTicket.seat'),
  where: tk('storefront.sharedTicket.where'),
  when: tk('storefront.sharedTicket.when'),
  reference: tk('storefront.sharedTicket.reference'),
  takeOwnership: tk('storefront.sharedTicket.takeOwnership'),
  acceptHint: tk('storefront.sharedTicket.acceptHint'),
  accept: tk('storefront.sharedTicket.accept'),
  signInToAccept: tk('storefront.sharedTicket.signInToAccept'),
  browseEvents: tk('common.nav.browseEvents'),
});

/** A permission's name, or the API's spelling for one this build does not know. */
export function permissionLabel(permission: string): string {
  if (permission === 'VIEW') return t('storefront.shareDialog.permission.VIEW.label');
  if (permission === 'GUEST') return t('storefront.shareDialog.permission.GUEST.label');
  if (permission === 'TRANSFER') return t('storefront.shareDialog.permission.TRANSFER.label');
  return permission;
}

/** The recipient's badge: the website's shorter "Transfer" for a transfer link. */
export function sharedPermissionBadge(permission: string): string {
  if (permission === 'GUEST') return t('storefront.sharedTicket.permission.GUEST');
  if (permission === 'TRANSFER') return t('storefront.sharedTicket.permission.TRANSFER');
  return t('storefront.sharedTicket.permission.VIEW');
}

/** "Transfer ownership - 2 opens", the website's line for a link still waiting. */
export function activeLinkLine(share: { permission: string; openCount: number }): string {
  return t('storefront.shareDialog.activeLine', {
    permission: permissionLabel(share.permission),
    count: share.openCount,
  });
}

/** The message sent with the link, as the website's WhatsApp/SMS/email channels send it. */
export function shareMessage(title: string, link: string): string {
  return t('storefront.shareDialog.message', { title, link });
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
  for (const ticket of tickets) {
    if (ownBookingIds.has(ticket.bookingId)) continue;
    if (ticket.ownedByViewer !== true && ticket.assignedToViewer !== true) continue;
    const group = groups.get(ticket.bookingId) ?? {
      bookingId: ticket.bookingId,
      title: ticket.event.title,
      startsAt: ticket.startsAt,
      timezone: ticket.timezone ?? null,
      tickets: [],
    };
    group.tickets.push(ticket);
    groups.set(ticket.bookingId, group);
  }
  return [...groups.values()].sort(
    (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
  );
}
