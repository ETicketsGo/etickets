import { z } from 'zod';
import { paginationMetaSchema } from '@/features/discovery/schema';
import { t } from '@/i18n';

/**
 * Runtime contract for the customer's own bookings and tickets.
 *
 * Verified against the QA API on 2026-08-04. Unknown keys are allowed through by
 * default (Zod strips them), which is what we want: the API returns the full booking
 * row and will grow fields the app has no use for.
 */

/** Money on the wire is ALWAYS integer minor units. Never divide before formatting. */
const minor = z.number().int();

/**
 * Set by the API when the show (or the whole event) was cancelled: `scope` is SHOW or EVENT,
 * `refund` where the money stands (booking reads only). The booking stays CONFIRMED and its
 * tickets ACTIVE until the refund runs, so this is the only sign of it.
 *
 * Optional, and never fatal: the PROD API before this change does not send it, and then the
 * app behaves exactly as it did. Strings rather than enums so a value from a newer API does not
 * fail the parse of the whole list; `.catch(null)` drops a malformed one.
 */
const showCancellationSchema = z
  .object({ scope: z.string(), refund: z.string().nullish() })
  .nullish()
  .catch(null);

export const bookingSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  eventSessionId: z.string(),
  /** Human-facing ETG-<COUNTRY>-<YEAR>-<SEQ>. Null until the booking is confirmed. */
  reference: z.string().nullable(),
  buyerName: z.string(),
  buyerEmail: z.string(),
  status: z.string(),
  currency: z.string(),
  subtotalMinor: minor,
  bookingFeeMinor: minor,
  paymentFeeMinor: minor,
  discountMinor: minor,
  customerFeeMinor: minor,
  totalMinor: minor,
  /** When an unpaid hold lapses. The countdown on the checkout screen reads this. */
  holdExpiresAt: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  createdAt: z.string(),
  /** The venue's IANA zone. The session time is printed in it. */
  timeZone: z.string().nullish(),
  event: z.object({ title: z.string(), slug: z.string() }),
  eventSession: z.object({ startsAt: z.string() }),
  _count: z.object({ tickets: z.number() }),
  showCancellation: showCancellationSchema,
});

/**
 * GET /bookings/:id. The list row's money and status, plus what only the detail carries:
 * the payment's own status and the issued tickets. Read directly rather than found in
 * page 1 of the list, which made any booking past the 50th "not found".
 */
export const bookingDetailSchema = bookingSchema.omit({ _count: true }).extend({
  event: z.object({
    title: z.string(),
    slug: z.string(),
    venue: z.object({ name: z.string().nullish(), city: z.string().nullish() }).nullish(),
    /** The event's own refund rule: whether it offers refunds, and until how long before. */
    refundsEnabled: z.boolean().nullish(),
    refundCutoffHours: z.number().nullish(),
    refundPolicy: z.string().nullish(),
    /** IN_PERSON, ONLINE or HYBRID; an ONLINE event's venue is a placeholder. */
    attendanceMode: z.string().nullish(),
  }),
  payment: z.object({ status: z.string(), provider: z.string().nullish() }).nullish(),
  tickets: z.array(z.object({ id: z.string(), status: z.string().nullish() })).default([]),
  /** What was ordered. Tickets are issued only once paid, so an unpaid booking has none. */
  items: z
    .array(
      z.object({
        kind: z.string().nullish(),
        quantity: z.number(),
        label: z.string().nullish(),
        ticketType: z.object({ name: z.string() }).nullish(),
        /** Present on an add-on line (kind ADDON). */
        addOn: z.object({ name: z.string(), type: z.string().nullish() }).nullish(),
        bundle: z.object({ name: z.string() }).nullish(),
      }),
    )
    .nullish(),
  /**
   * An online event's join link. The API sends it only to a holder who is still entitled
   * (confirmed, or partly refunded with a ticket left). Anything but https is dropped here too.
   */
  onlineAccess: z
    .object({
      joinUrl: z.string().refine((u) => u.startsWith('https://'), 'https only'),
      instructions: z.string().nullish(),
    })
    .nullish()
    .catch(null),
});

/**
 * How many tickets a booking is for. Counted from what was ORDERED: an unpaid booking said
 * "Tickets 0" because tickets are issued only after payment (seen on QA, 2026-10-24). Add-ons
 * are not tickets; a bundle's
 * ticket lines are. Falls back to the issued tickets when the order lines are not sent.
 */
export function ticketCount(booking: Pick<BookingDetail, 'items' | 'tickets'>): number {
  const ordered = (booking.items ?? [])
    // A bundle's tickets are stored as kind BUNDLE lines that carry a ticket type.
    .filter((i) => {
      const kind = i.kind ?? 'TICKET';
      return kind === 'TICKET' || (kind === 'BUNDLE' && !!i.ticketType);
    })
    .reduce((sum, i) => sum + i.quantity, 0);
  return ordered > 0 ? ordered : booking.tickets.length;
}

/** What a line of the order is called: its own label, else whatever it is an instance of. */
export function orderItemName(item: NonNullable<BookingDetail['items']>[number]): string {
  return item.label ?? item.ticketType?.name ?? item.addOn?.name ?? item.bundle?.name ?? '';
}

/** The add-ons on a booking, by name and quantity: what the confirmation lists beside the tickets. */
export function addOnItems(
  booking: Pick<BookingDetail, 'items'>,
): { name: string; quantity: number }[] {
  return (booking.items ?? [])
    .filter((i) => (i.kind ?? '').toUpperCase() === 'ADDON' || (!i.kind && i.addOn))
    .map((i) => ({
      name: orderItemName(i) || t('mobileBooking.checkout.addOn'),
      quantity: i.quantity,
    }));
}

/** The bundles on a booking, by name and quantity, as the website's confirmation lists them. */
export function bundleItems(
  booking: Pick<BookingDetail, 'items'>,
): { name: string; quantity: number }[] {
  return (booking.items ?? [])
    .filter((i) => (i.kind ?? '').toUpperCase() === 'BUNDLE' || (!i.kind && i.bundle))
    .map((i) => ({
      name: orderItemName(i) || t('mobileBooking.checkout.bundle'),
      quantity: i.quantity,
    }));
}

/**
 * The word in front of a booking's amount: "Paid" only when money actually moved.
 *
 * The screen used `pending ? 'Total' : 'Paid'`, so a hold that was released or lapsed
 * without payment read "Paid Rs 1,440.24" (seen on QA, 2026-12-05). The payment's own
 * status decides; without one (an older API), a confirmed or refunded booking is the
 * only proof of a charge. A free booking has nothing paid, so it says "Total".
 */
export function amountLabel(
  booking: Pick<BookingDetail, 'status' | 'payment' | 'totalMinor'>,
): string {
  const paid = t('mobileBooking.amount.paid');
  const total = t('mobileBooking.amount.total');
  if (booking.totalMinor <= 0) return total;
  const moved = ['SUCCEEDED', 'REFUNDED', 'PARTIALLY_REFUNDED'];
  if (booking.payment) {
    return moved.includes(booking.payment.status.toUpperCase()) ? paid : total;
  }
  return ['CONFIRMED', 'REFUNDED', 'PARTIALLY_REFUNDED'].includes(booking.status.toUpperCase())
    ? paid
    : total;
}

export const bookingPageSchema = z.object({
  data: z.array(bookingSchema),
  meta: paginationMetaSchema,
});

export const ticketSchema = z.object({
  id: z.string(),
  serial: z.string(),
  status: z.string(),
  holderName: z.string().nullable(),
  ticketType: z.string(),
  event: z.object({ title: z.string(), slug: z.string() }),
  startsAt: z.string(),
  /**
   * When the session ends (ISO). Additive (2026-12): older servers omit it, so it is optional,
   * and nothing here reads it yet. Declared so the field is part of the contract, not stripped.
   */
  endsAt: z.string().nullish(),
  /**
   * The signed payload the scanner verifies. The app NEVER renders, logs, copies or
   * transmits this — it exists on the type only because it arrives in the response.
   * Display uses `qrDataUrl`, which the API renders server-side; generating a code from
   * this token client-side would mean inventing a QR encoding the scanner never agreed
   * to, and the first anyone would know is a queue that will not move.
   *
   * NULL when this viewer may see the ticket but not present it — e.g. the buyer of a
   * ticket they transferred to someone else (tickets.service.ts `mayPresent`). It was a
   * required string, so one transferred ticket failed the parse of the WHOLE wallet and
   * the customer saw no tickets at all. Missing and empty are treated the same as null.
   */
  qrToken: z.string().nullish(),
  /**
   * Server-rendered QR as a data: URI. This is what gets displayed and cached.
   *
   * NULL for a ticket whose barcode is a vendor code the server cannot draw as a QR. Not
   * optional-by-accident: a non-nullable string here failed the parse of the WHOLE wallet
   * array, so one such ticket emptied every ticket on the device. TicketQr already renders
   * its "code isn't available" state for it.
   */
  qrDataUrl: z.string().nullable(),
  bookingId: z.string(),
  bookingRef: z.string().nullable(),
  /**
   * The venue's IANA zone. Kept in the offline cache too, so a saved ticket shows the time
   * at the venue with no signal; without it the time fell back to the phone's zone.
   */
  timezone: z.string().nullish(),
  experienceType: z.string(),
  seatLabel: z.string().nullable(),
  venueName: z.string().nullable(),
  /** IN_PERSON, ONLINE or HYBRID. An ONLINE ticket has no venue to print (venueName null). */
  attendanceMode: z.string().nullish(),
  screenName: z.string().nullable(),
  cinemaName: z.string().nullable(),
  assignmentStatus: z.string(),
  attendeeName: z.string().nullable(),
  ownedByViewer: z.boolean(),
  assignedToViewer: z.boolean(),
  /**
   * The ticket has been transferred to someone else (an accepted transfer link). The giver still
   * sees it, as "Transferred", and the API withholds its code from them. Optional: an older API
   * did not send it.
   */
  transferred: z.boolean().nullish(),
  /** Set when the show (or its event) was cancelled; the API then sends no code. Optional. */
  showCancellation: showCancellationSchema,
});

export type Booking = z.infer<typeof bookingSchema>;
export type BookingDetail = z.infer<typeof bookingDetailSchema>;
export type Ticket = z.infer<typeof ticketSchema>;

/**
 * Booking states the API emits, grouped by what the customer should do about them.
 * Kept as a lookup rather than a union on the schema so an unrecognised status from a
 * newer API renders as itself instead of failing the whole list.
 */
export function bookingTone(status: string): 'success' | 'warning' | 'error' | 'neutral' {
  switch (status.toUpperCase()) {
    case 'CONFIRMED':
    case 'COMPLETED':
      return 'success';
    case 'PENDING':
    case 'HELD':
    case 'AWAITING_PAYMENT':
    // PENDING_PAYMENT is the status the API actually emits for an unpaid hold; the three
    // above are older or hypothetical spellings. Without it, the one state that genuinely
    // needs the user to act rendered in the neutral grey reserved for statuses this app
    // has never heard of. Seen on a real QA booking, not in a fixture.
    case 'PENDING_PAYMENT':
    case 'PARTIALLY_REFUNDED':
    case 'DISPUTED':
      return 'warning';
    case 'CANCELLED':
    case 'EXPIRED':
    case 'FAILED':
    case 'REFUNDED':
      return 'error';
    default:
      return 'neutral';
  }
}

/**
 * Whether a booking is still something the customer holds, rather than a dead record.
 *
 * Drives the Upcoming/Past split. The split is otherwise by session time, which is right
 * for live bookings — but a lapsed hold for a future date is not "upcoming" in any sense
 * a person means it. On a real QA account this put two EXPIRED holds in the Upcoming tab
 * and counted them in the badge, so the tab read "Upcoming (3)" when exactly one ticket
 * existed. An overstated count on the surface people open to check they have a ticket is
 * worse than a slightly over-full Past tab.
 *
 * Matched by exclusion so an unrecognised status from a newer API stays visible as live
 * rather than silently vanishing from both tabs.
 */
export function isLiveBooking(status: string): boolean {
  switch (status.toUpperCase()) {
    case 'CANCELLED':
    case 'EXPIRED':
    case 'FAILED':
    // A fully refunded booking admits nobody, so it is not "upcoming" either.
    case 'REFUNDED':
      return false;
    default:
      return true;
  }
}

/**
 * Whether this viewer can present the ticket at the gate. The server withholds the token
 * (null) from a viewer who may see a ticket but not use it; missing or empty counts as
 * withheld.
 */
export function canPresentTicket(ticket: { qrToken?: string | null }): boolean {
  return typeof ticket.qrToken === 'string' && ticket.qrToken.length > 0;
}

/** Words for a booking status, so the screen never shows a raw enum like PENDING_PAYMENT. */
export function bookingStatusLabel(status: string): string {
  switch (status.toUpperCase()) {
    case 'CONFIRMED':
      return t('common.status.CONFIRMED');
    case 'PENDING_PAYMENT':
      return t('mobileBooking.status.PENDING_PAYMENT');
    case 'PARTIALLY_REFUNDED':
      return t('mobileBooking.status.PARTIALLY_REFUNDED');
    case 'REFUNDED':
      return t('common.status.REFUNDED');
    case 'CANCELLED':
      return t('common.status.CANCELLED');
    case 'EXPIRED':
      return t('common.status.EXPIRED');
    case 'DISPUTED':
      return t('mobileBooking.status.DISPUTED');
    default:
      return status;
  }
}

/**
 * What a ticket's status means at the door. The API's TicketStatus is ACTIVE,
 * TRANSFERRED, CHECKED_IN, CANCELLED, REFUNDED or VOID. The app used to test for
 * "VALID", which the API never sends, so every good ticket showed as grey; and it
 * showed the QR for every status, so a refunded ticket looked usable.
 *
 * Only ACTIVE shows a code. CHECKED_IN keeps it hidden too: the ticket has been used,
 * and a second scan would be refused at the gate anyway.
 */
export function ticketState(status: string): {
  label: string;
  tone: 'success' | 'warning' | 'error' | 'neutral';
  showCode: boolean;
} {
  switch (status.toUpperCase()) {
    case 'ACTIVE':
      return { label: t('mobileBooking.ticket.valid'), tone: 'success', showCode: true };
    case 'CHECKED_IN':
      return { label: t('common.ticketStatus.CHECKED_IN'), tone: 'neutral', showCode: false };
    case 'TRANSFERRED':
      return { label: t('common.ticketStatus.TRANSFERRED'), tone: 'neutral', showCode: false };
    case 'CANCELLED':
      return { label: t('common.ticketStatus.CANCELLED'), tone: 'error', showCode: false };
    case 'REFUNDED':
      return { label: t('common.ticketStatus.REFUNDED'), tone: 'error', showCode: false };
    case 'VOID':
      return { label: t('common.ticketStatus.VOID'), tone: 'error', showCode: false };
    default:
      // A status this build does not know. Show it as itself and do not offer a code
      // the gate may refuse.
      return { label: status, tone: 'neutral', showCode: false };
  }
}

/**
 * What the screens say about a cancelled show, or null when it goes ahead (or the API did not
 * say: an older server). Two separate facts, as the website shows them: the show was cancelled
 * and the ticket cannot be used, and - on a booking - where the refund stands.
 */
export function cancelledShow(subject: {
  showCancellation?: { scope: string; refund?: string | null } | null;
}): { title: string; noEntry: string; refund: string | null } | null {
  const c = subject.showCancellation;
  if (!c) return null;
  const scope = c.scope.toUpperCase() === 'EVENT' ? 'EVENT' : 'SHOW';
  const refund = c.refund ? c.refund.toUpperCase() : null;
  const known = ['NOT_STARTED', 'REQUESTED', 'IN_PROGRESS', 'REFUNDED', 'NOT_DUE'];
  return {
    title: t(`common.showCancellation.${scope}`),
    noEntry: t('common.showCancellation.noEntry'),
    refund:
      refund && known.includes(refund)
        ? `${t('common.showCancellation.refundLabel')}: ${t(`common.showCancellation.refund.${refund}`)}`
        : null,
  };
}
