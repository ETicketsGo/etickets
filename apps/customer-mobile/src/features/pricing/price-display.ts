/**
 * Which price number to show a buyer BEFORE checkout (issue #785, FTC all-in pricing).
 *
 * Where the API says `priceDisplayMode: 'all_in'` (the US), every number shown for one ticket is
 * the all-in total for that ticket (face + booking fee + processing fee; sales tax is shown at
 * checkout). If the app has no reliable all-in number it shows NO number: never "$X + fees",
 * never the face price. Any other mode, or none (an older API, India), shows exactly what the
 * app always showed.
 *
 * These helpers only CHOOSE a number the API sent; they do no fee arithmetic beyond subtracting
 * two of its numbers for the small "ticket + fees" line. They mirror packages/web-kit/src/price-display.ts.
 * Display only: carts, requests and checkout still use the face `priceMinor`.
 */

import { t } from '@/i18n';

/** An open string on purpose: an unknown mode must read as "itemised", not fail a parse. */
export type PriceMode = string | null | undefined;

export function isAllIn(mode: PriceMode): boolean {
  return mode === 'all_in';
}

/* ---------- cards and showtime rows ---------- */

export interface ListingPriceInput {
  fromPriceMinor?: number | null;
  priceDisplayMode?: PriceMode;
  fromPriceIncludesFees?: boolean | null;
  fromPriceWithheld?: boolean | null;
}

export type ListingPrice =
  | { kind: 'none' }
  | { kind: 'free' }
  /** A "from" figure; `includesFees` is true only for an all-in number. */
  | { kind: 'from'; minor: number; includesFees: boolean }
  /** All-in market, no honest number: say "See prices". */
  | { kind: 'see-prices' };

export function listingPrice(card: ListingPriceInput): ListingPrice {
  const minor = card.fromPriceMinor;
  if (!isAllIn(card.priceDisplayMode)) {
    if (minor == null) return { kind: 'none' };
    return minor === 0 ? { kind: 'free' } : { kind: 'from', minor, includesFees: false };
  }
  if (minor === 0) return { kind: 'free' };
  if (card.fromPriceWithheld === true) return { kind: 'see-prices' };
  if (minor == null) return { kind: 'none' };
  if (card.fromPriceIncludesFees === true) return { kind: 'from', minor, includesFees: true };
  return { kind: 'see-prices' };
}

/** Plain-English text for a listing price, or null for nothing. `format` renders minor units. */
export function listingPriceText(
  card: ListingPriceInput,
  format: (minor: number) => string,
): string | null {
  const p = listingPrice(card);
  switch (p.kind) {
    case 'none':
      return null;
    case 'free':
      return t('common.state.free');
    case 'see-prices':
      return t('common.state.seePrices');
    case 'from':
      return t(p.includesFees ? 'mobileEvents.price.fromAllIn' : 'mobileEvents.price.from', {
        price: format(p.minor),
      });
  }
}

/* ---------- ticket types on the event screen ---------- */

export interface TicketPriceInput {
  priceMinor: number;
  allInPriceMinor?: number | null;
}

export type TicketPrice =
  | { kind: 'free' }
  | { kind: 'amount'; minor: number; ticketMinor: number | null; feesMinor: number | null }
  | { kind: 'at-checkout' };

export function ticketPrice(ticket: TicketPriceInput, mode: PriceMode): TicketPrice {
  if (ticket.priceMinor <= 0) return { kind: 'free' };
  if (!isAllIn(mode)) {
    return { kind: 'amount', minor: ticket.priceMinor, ticketMinor: null, feesMinor: null };
  }
  const allIn = ticket.allInPriceMinor;
  if (typeof allIn !== 'number') return { kind: 'at-checkout' };
  const fees = allIn - ticket.priceMinor;
  return fees > 0
    ? { kind: 'amount', minor: allIn, ticketMinor: ticket.priceMinor, feesMinor: fees }
    : { kind: 'amount', minor: allIn, ticketMinor: null, feesMinor: null };
}

/**
 * The "From" figure of an event: the cheapest-by-face ticket's displayed number. Null when
 * there is nothing to show (no tickets, or an all-in market where that ticket has no all-in).
 * 0 means free.
 */
export function fromTicketMinor(tickets: TicketPriceInput[], mode: PriceMode): number | null {
  if (tickets.length === 0) return null;
  const cheapest = tickets.reduce((a, b) => (b.priceMinor < a.priceMinor ? b : a));
  const p = ticketPrice(cheapest, mode);
  if (p.kind === 'free') return 0;
  return p.kind === 'amount' ? p.minor : null;
}

/**
 * The total a cart shows before the checkout's quote arrives. Itemised: the face subtotal, as
 * before. All-in: the sum of all-in prices, or null (no number) if any paid ticket lacks one.
 */
export function preQuoteTotalMinor(
  lines: (TicketPriceInput & { quantity: number })[],
  mode: PriceMode,
  /**
   * Add-ons and bundles in the cart, at their face price. They have no all-in price (see
   * addOnPriceText). null = a cart line is not loaded (or no longer offered), so its price is
   * unknown: no number then, in any market, as a guess could read lower than the charge.
   */
  extrasMinor: number | null = 0,
): number | null {
  if (extrasMinor === null) return null;
  // All-in: an add-on has no all-in figure, so no number until the quote prices it with its fees.
  if (isAllIn(mode) && extrasMinor > 0) return null;
  let total = extrasMinor;
  for (const l of lines) {
    const p = ticketPrice(l, mode);
    if (p.kind === 'at-checkout') return null;
    if (p.kind === 'amount') total += p.minor * l.quantity;
  }
  return total;
}

/** The English wording, kept for tests. Screens show `allInNoteText()` / `priceAtCheckoutText()`. */
export const ALL_IN_NOTE = 'Prices include all fees. Any sales tax is shown at checkout.';
export const PRICE_AT_CHECKOUT = 'Price shown at checkout';

/** The all-in note in the language in use. */
export function allInNoteText(): string {
  return t('storefront.event.allInNote');
}

/** "Price shown at checkout" in the language in use. */
export function priceAtCheckoutText(): string {
  return t('storefront.event.priceAtCheckout');
}

/* ---------- seat map ---------- */

export interface SeatLayoutPriceInput {
  priceDisplayMode?: PriceMode;
  allInPriceMinorByPrice?: Record<string, number> | null;
}

/** A face price as the seat map shows it: a number, or null (no number) when all-in is missing. */
export function seatPriceMinor(
  faceMinor: number,
  layout: SeatLayoutPriceInput | null | undefined,
): number | null {
  if (!layout || !isAllIn(layout.priceDisplayMode) || faceMinor <= 0) return faceMinor;
  const allIn = layout.allInPriceMinorByPrice?.[String(faceMinor)];
  return typeof allIn === 'number' ? allIn : null;
}

/** Total for the chosen seats before a quote: sum of displayed prices, null if any is missing. */
export function seatSelectionDisplayTotal(
  faces: number[],
  layout: SeatLayoutPriceInput | null | undefined,
): number | null {
  let total = 0;
  for (const face of faces) {
    const p = seatPriceMinor(face, layout);
    if (p == null) return null;
    total += p;
  }
  return total;
}

/* ---------- the booking bar on the event screen ---------- */

/**
 * What the event screen's booking bar shows for the chosen tickets. The server's quote for the
 * whole cart wins, as on the website: per-order fees are charged once, so N x the one-ticket
 * all-in price overstates a bigger order. The pre-quote figure only stands in while the quote
 * loads or if it fails, and its label keeps saying what it is.
 */
export function bookingBarTotal(input: {
  quotedTotalMinor: number | null;
  fallbackTotalMinor: number | null;
  mode: PriceMode;
}): { minor: number | null; note: string } {
  // The quote's total carries GST / sales tax as well as fees.
  if (input.quotedTotalMinor != null) {
    return { minor: input.quotedTotalMinor, note: t('mobileEvents.price.feesAndTaxesIncluded') };
  }
  return {
    minor: input.fallbackTotalMinor,
    note: isAllIn(input.mode)
      ? t('mobileEvents.price.feesIncluded')
      : t('mobileEvents.price.beforeFees'),
  };
}

/* ---------- is this cart free? ---------- */

/**
 * Whether the cart is free, from the server's quote whenever add-ons or bundles are in it: a
 * free event can sell a paid add-on, so "free event" no longer means "nothing is charged".
 * With extras and no quote yet the answer is "not free" (never promise "Nothing is charged"
 * ahead of the price). Without extras a free event is free, as before.
 */
export function cartIsFree(input: {
  eventIsFree: boolean | null | undefined;
  hasExtras: boolean;
  quotedTotalMinor: number | null | undefined;
}): boolean {
  if (input.quotedTotalMinor != null) return input.quotedTotalMinor === 0;
  return input.eventIsFree === true && !input.hasExtras;
}
