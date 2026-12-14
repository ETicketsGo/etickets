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
 * A face price as the seat map should draw it: its all-in price from the layout's table in an
 * all-in market, the face price otherwise (or when the table has no entry for it).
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
): number {
  if (!layout || !isAllInDisplay(layout.priceDisplayMode)) return faceMinor;
  const allIn = layout.allInPriceMinorByPrice?.[String(faceMinor)];
  return typeof allIn === 'number' ? allIn : faceMinor;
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
 * price. The quote, when it comes, replaces this.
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
  return input.tickets.reduce((sum, t) => sum + headlinePriceMinor(t, input.mode) * t.quantity, 0);
}
