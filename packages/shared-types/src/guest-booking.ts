import type { ShowCancellation } from './show-cancellation';
/**
 * What a buyer with no account is shown of their own booking.
 *
 * ── WHY THIS IS NOT THE ACCOUNT BOOKING SHAPE ──────────────────────────────────────
 * The signed-in booking payload is a near-complete projection of the row: the buyer's email,
 * every fee column, the coupon, the payment, the pricing policy that priced it. It is safe
 * there because the reader proved who they are with a password.
 *
 * A guest proves nothing but possession of a token that arrived by email — forwardable, and
 * sitting in an inbox for years. So this is a deliberately SMALLER shape, enumerated field by
 * field rather than spread from the row, and adding to it is a decision somebody has to make
 * here rather than one that happens by including a relation. That is why the email is masked
 * and the fee columns collapse to four totals: a forwarded link shows somebody where to sit,
 * not who bought the seat or what card paid for it.
 */

/** Which show, where, and in whose clock. */
export interface GuestBookingEvent {
  title: string;
  slug: string;
  /** The organizer's refund terms, shown before the buyer pays. Absent on an older API. */
  refundsEnabled?: boolean;
  refundCutoffHours?: number;
  refundPolicy?: string | null;
  startsAt: string;
  /**
   * The zone the show actually starts in — the screen's cinema first, then the venue.
   *
   * Null rather than a guess when neither is known. A client can fall back visibly; it cannot
   * tell that a confidently returned zone was invented, which is how a ticket and its
   * confirmation email once disagreed by eleven and a half hours.
   */
  timeZone: string | null;
  venueName: string | null;
  cinemaName: string | null;
  screenName: string | null;
}

/**
 * Who bought it, as much as a link-holder may be told.
 *
 * `emailMasked` is never the full address. The link is forwardable and the person who opens
 * it may not be the buyer, so this is enough for the buyer to recognise their own booking and
 * not enough for anybody else to learn an address they did not already have.
 */
export interface GuestBookingBuyer {
  name: string;
  emailMasked: string;
  /** The mobile number given at checkout, masked the same way (`+91 ********10`); null when none. */
  phoneMasked?: string | null;
}

/**
 * The money, in integer minor units, exactly as the booking recorded it.
 *
 * ── WHY FOUR NUMBERS WERE NOT ENOUGH ───────────────────────────────────────────────
 * This used to be subtotal, fees, tax and total, and the guest screen printed them as a column.
 * They do not add up, and cannot: an Indian ticket price is GST-INCLUSIVE, so `taxMinor` counts
 * the tax already sitting inside `subtotalMinor` as well as the tax added on top of the fees.
 * A buyer saw 499 + 20.18 + 79.76 over a total of 522.82 and reported it, correctly, as wrong.
 *
 * There is no way to draw that honestly from four numbers, because the split between "already
 * inside the ticket" and "added to the fee" is not recoverable from their sum. So the guest is
 * sent the same fields the account holder's screen has always had, and both render through the
 * one `PriceBreakdown` that knows an inclusive tax is a memo and not an addend.
 */
export interface GuestBookingTotals {
  subtotalMinor: number;
  /** What the customer pays in fees, all in — not the platform's or the organizer's share. */
  feesMinor: number;
  /** Every tax on the booking, INCLUDING the part already inside the ticket price. */
  taxMinor: number;
  totalMinor: number;
  discountMinor: number;
  bookingFeeMinor: number;
  paymentFeeMinor: number;
  /** Whether the customer's fee figure already has its tax inside it. */
  customerFeeInclusiveMinor: number;
  feeTaxRateBasisPoints: number;
  /** The tax added ON TOP of the fees - the only part of `taxMinor` that is an addend. */
  feeTaxMinor: number;
  maintenanceMinor: number;
  /* The same union the breakdown takes: how the statutory charge relates to the ticket price. */
  maintenanceTreatment:
    'NOT_APPLICABLE' | 'INCLUDED_IN_TICKET_PRICE' | 'ADDED_TO_TICKET_PRICE' | 'UNCONFIRMED';
  /**
   * Every tax line the booking recorded, per rate.
   *
   * `basis` and `inclusive` say what each line was levied on and whether it already sat inside
   * the price. Without them the breakdown cannot tell the GST inside the ticket from the GST
   * added on the fees, and it drew all of it against the tickets.
   */
  taxLines: {
    label: string;
    rateBasisPoints: number;
    amountMinor: number;
    basis?: 'TICKETS' | 'FEES' | 'TICKETS_AND_FEES';
    inclusive?: boolean;
  }[];
}

/** One line of the order as it was priced. */
export interface GuestBookingItem {
  label: string;
  quantity: number;
  unitPriceMinor: number;
  seatLabel: string | null;
}

/**
 * One ticket, with its gate credential only when there is one to give.
 *
 * `qrToken`/`qrDataUrl` are null unless the booking is CONFIRMED, and null as well for a
 * ticket that has been transferred away — the credential belongs to whoever holds it now,
 * not to whoever paid.
 */
export interface GuestBookingTicket {
  id: string;
  /** The ticket's serial, as printed and as typed in at the door when a QR will not scan. */
  serial: string;
  seatLabel: string | null;
  ticketTypeName: string | null;
  qrToken: string | null;
  qrDataUrl: string | null;
  checkedInAt: string | null;
}

/**
 * What happened to a payment that reached us after this booking ended (2026-11-25). Null when
 * there was none. `stage` drives the buyer's message: their money is safe and being returned,
 * the refund has started (with its reference), or it is complete.
 */
export interface LatePaymentView {
  stage: 'RECEIVED' | 'CONFIRMED' | 'REFUND_INITIATED' | 'REFUND_COMPLETED' | 'REFUND_DELAYED';
  amountMinor: number;
  currency: string;
  refundId: string | null;
  refundInitiatedAt: string | null;
  refundProcessedAt: string | null;
}

/**
 * An online or hybrid event's join link, for a holder whose booking still entitles them
 * (confirmed, or partly refunded with a ticket left). Null otherwise. Never on a public event.
 */
export interface OnlineJoinAccess {
  joinUrl: string;
  /** Plain text from the organizer: a passcode, when the room opens. */
  instructions: string | null;
}

export interface GuestBookingView {
  id: string;
  /** Null on a booking that has not been confirmed: a reference is assigned when it is paid. */
  reference: string | null;
  status: string;
  currency: string;
  holdExpiresAt: string | null;
  /** A payment that arrived after the hold lapsed, and its refund. Absent on older servers. */
  latePayment?: LatePaymentView | null;
  /** The join link of an online event, for a valid holder. Absent on older servers. */
  onlineAccess?: OnlineJoinAccess | null;
  /**
   * Set when the show (or the whole event) was cancelled: which, and where the refund stands.
   * Null when it goes ahead. Absent on older servers.
   */
  showCancellation?: ShowCancellation | null;
  event: GuestBookingEvent;
  buyer: GuestBookingBuyer;
  totals: GuestBookingTotals;
  items: GuestBookingItem[];
  tickets: GuestBookingTicket[];
  /**
   * When the emailed link stops working, or null when the booking was opened with the
   * checkout session rather than a link.
   *
   * Sent so the page can say so before the reader finds out by being turned away.
   */
  accessExpiresAt: string | null;
}

/**
 * One issued financial document, listed.
 *
 * ── WHY THIS IS A SEPARATE SHAPE FROM THE RECEIPT ROW ──────────────────────────────
 * The stored row carries the whole frozen document as JSON — every line, the buyer's full name
 * and address, the seller's tax registration. This is the INDEX: enough to say "you have an
 * invoice, numbered this, for this much, issued then", which is what a list needs. The document
 * itself travels once, rendered, as `html`.
 */
export interface GuestReceiptDocument {
  id: string;
  /** TAX_INVOICE · RECEIPT · CREDIT_NOTE, as the platform issued it. */
  kind: string;
  /** The gapless series number a customer or an accountant quotes. */
  number: string;
  issuedAt: string;
  /** Integer minor units, never a float, and in `currency` — not the reader's. */
  totalMinor: number;
  currency: string;
}

/**
 * What a guest who has proven the address gets back for their own documents.
 *
 * `html` is the PRIMARY document — the sale document, invoice or receipt — rendered by the same
 * code the account route renders it with, so a guest's invoice and an account holder's are the
 * same document and not two renderings that can disagree about an amount.
 *
 * An empty list and an empty string are the honest answer for a booking with no document yet:
 * a booking is confirmed and its receipt issued in one transaction, but a free booking has no
 * sale to document, and a booking that has not been paid for has nothing to show. None of those
 * is an error, and none of them should look like the platform losing somebody's invoice.
 */
export interface GuestReceiptsView {
  documents: GuestReceiptDocument[];
  html: string;
}

/**
 * The result of attaching a guest booking to an account.
 *
 * Deliberately two fields. Anything more would tempt a client to read the booking out of the
 * claim response, and after a claim the booking is an ORDINARY account booking: the account
 * routes are where it is read, refunded, receipted and transferred from then on.
 */
export interface GuestBookingClaim {
  bookingId: string;
  /** Always true. A claim that did not happen is an error status, never `claimed: false`. */
  claimed: true;
}
