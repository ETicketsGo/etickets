import type { PriceDisplayMode } from './api';

/*
  ── ALL-IN PRICES (issue #785, FTC 16 CFR Part 464) ─────────────────────────────────
  In a market whose prices are shown all-in (the US), the number a buyer sees first - on a
  card, the event page, the seat map - is the total with every mandatory fee in it, worked
  out by the API with the checkout's own calculator. These helpers only CHOOSE which of the
  API's numbers to show; none of them does fee arithmetic beyond subtracting two of them for
  the secondary "fees" line. India (itemised) gets back exactly the number it got before.
*/

/** Whether prices for this market are shown all-in. Absent (an older API) is itemised. */
export function isAllInDisplay(mode: PriceDisplayMode | null | undefined): boolean {
  return mode === 'all_in';
}

/**
 * Whether a listing's "from" price includes every mandatory fee. Only when the market shows
 * prices all-in AND the API says it worked the all-in figure out.
 */
export function listingIncludesFees(card: {
  priceDisplayMode?: PriceDisplayMode | null;
  fromPriceIncludesFees?: boolean | null;
}): boolean {
  return isAllInDisplay(card.priceDisplayMode) && card.fromPriceIncludesFees === true;
}

/**
 * Whether a listing in an all-in market must show NO number (#785 phase 2: "$X + fees" is not an
 * accepted fallback). True when the API withheld the price (a paid ticket with no honest all-in
 * figure), or sent a paid number it does not vouch for as all-in (a card saved before the all-in
 * fields, say). The storefront then says "See prices". Never true in an itemised market (India).
 */
export function listingPriceWithheld(card: {
  priceDisplayMode?: PriceDisplayMode | null;
  fromPriceMinor?: number | null;
  fromPriceIncludesFees?: boolean | null;
  fromPriceWithheld?: boolean | null;
}): boolean {
  if (!isAllInDisplay(card.priceDisplayMode)) return false;
  if (card.fromPriceWithheld === true) return true;
  const minor = card.fromPriceMinor;
  return typeof minor === 'number' && minor > 0 && card.fromPriceIncludesFees !== true;
}

/**
 * The price fields a card snapshot (recently viewed, wishlist) stores for an event page's first
 * ticket, as the API's listing would send them: all-in, or withheld, in an all-in market; the
 * face price in an itemised one.
 */
export function cardPriceFromTicket(
  ticket: { priceMinor: number; allInPriceMinor?: number | null } | null | undefined,
  mode: PriceDisplayMode | null | undefined,
): { fromPriceMinor: number | null; fromPriceIncludesFees: boolean; fromPriceWithheld: boolean } {
  if (!ticket)
    return { fromPriceMinor: null, fromPriceIncludesFees: false, fromPriceWithheld: false };
  if (!isAllInDisplay(mode)) {
    return {
      fromPriceMinor: ticket.priceMinor,
      fromPriceIncludesFees: false,
      fromPriceWithheld: false,
    };
  }
  if (ticketIncludesFees(ticket, mode)) {
    return {
      fromPriceMinor: headlinePriceMinor(ticket, mode),
      fromPriceIncludesFees: true,
      fromPriceWithheld: false,
    };
  }
  return { fromPriceMinor: null, fromPriceIncludesFees: false, fromPriceWithheld: true };
}

/**
 * The headline price of one ticket: its all-in price where the market shows one and the API
 * sent it, else the face price - exactly what was shown before.
 */
export function headlinePriceMinor(
  ticket: { priceMinor: number; allInPriceMinor?: number | null },
  mode: PriceDisplayMode | null | undefined,
): number {
  return isAllInDisplay(mode) && typeof ticket.allInPriceMinor === 'number'
    ? ticket.allInPriceMinor
    : ticket.priceMinor;
}

/**
 * Whether one ticket's headline price includes every mandatory fee: an all-in market and an
 * all-in price from the API (or nothing to pay). False in an all-in market when the API could
 * not work one out - the storefront then shows no number for it - and always false in an
 * itemised market.
 */
export function ticketIncludesFees(
  ticket: { priceMinor: number; allInPriceMinor?: number | null },
  mode: PriceDisplayMode | null | undefined,
): boolean {
  if (!isAllInDisplay(mode)) return false;
  return ticket.priceMinor <= 0 || typeof ticket.allInPriceMinor === 'number';
}

/**
 * A face price as the seat map should draw it: its all-in price from the layout's table in an
 * all-in market, the face price in an itemised one. NULL in an all-in market when the table
 * has no entry for it (the API could not work it out): the map then shows no number for it.
 */
export function seatMapPriceMinor(
  faceMinor: number,
  layout:
    | {
        priceDisplayMode?: PriceDisplayMode | null;
        allInPriceMinorByPrice?: Record<string, number> | null;
      }
    | null
    | undefined,
): number | null {
  if (!layout || !isAllInDisplay(layout.priceDisplayMode)) return faceMinor;
  if (faceMinor <= 0) return faceMinor;
  const allIn = layout.allInPriceMinorByPrice?.[String(faceMinor)];
  return typeof allIn === 'number' ? allIn : null;
}

/**
 * The fee part of one ticket's all-in price, for the secondary breakdown ("Ticket $25.00 +
 * fees $2.03"). Null when there is nothing to break down.
 */
export function allInFeesMinor(ticket: {
  priceMinor: number;
  allInPriceMinor?: number | null;
}): number | null {
  if (typeof ticket.allInPriceMinor !== 'number') return null;
  const fees = ticket.allInPriceMinor - ticket.priceMinor;
  return fees > 0 ? fees : null;
}

/**
 * The total a cart shows BEFORE the checkout's quote arrives (or if it fails).
 *
 * Itemised (India): the face subtotal plus extras, exactly as before. All-in (the US, #785): the
 * face subtotal would be lower than the checkout charges, so it is the sum of the tickets'
 * all-in prices (each the one-ticket checkout total; a bigger order never pays more each), and
 * `null` - no figure at all - while the cart holds add-ons or bundles, which have no all-in
 * price, or a ticket the API could not give an all-in price for. The quote, when it comes, replaces this.
 */
export function preQuoteTotalMinor(input: {
  mode: PriceDisplayMode | null | undefined;
  tickets: { priceMinor: number; allInPriceMinor?: number | null; quantity: number }[];
  /** Add-ons and bundles in the cart, at their face price. */
  extrasMinor?: number;
}): number | null {
  const extras = input.extrasMinor ?? 0;
  if (!isAllInDisplay(input.mode)) {
    return input.tickets.reduce((sum, t) => sum + t.priceMinor * t.quantity, 0) + extras;
  }
  if (extras > 0) return null;
  // A paid ticket with no all-in price (the API failed closed): no honest total before the quote.
  if (input.tickets.some((t) => t.priceMinor > 0 && typeof t.allInPriceMinor !== 'number')) {
    return null;
  }
  return input.tickets.reduce((sum, t) => sum + headlinePriceMinor(t, input.mode) * t.quantity, 0);
}
