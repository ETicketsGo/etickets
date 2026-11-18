/**
 * What a row on the admin event list says about tickets: free or paid, the price range in each
 * currency it sells in, and how many of its tickets are sold out of how many there are.
 *
 * ── WHERE EACH FIGURE COMES FROM ───────────────────────────────────────────────────
 * Nothing here is a new definition. Sold and capacity are the ticket inventory's own counters,
 * added up the way the organizer's event list adds them (`listForOrg`), so the two consoles
 * cannot disagree about the same event. Prices are the ticket types' list prices - what the
 * organizer set, before any booking fee or tax, because that is what a reviewer is checking.
 *
 * Several currencies are kept apart, never added: an event that sells in INR and USD shows two
 * ranges, not one meaningless number.
 */

export interface PriceRow {
  eventId: string;
  currency: string;
  minMinor: number;
  maxMinor: number;
}

export interface StockRow {
  eventId: string;
  capacity: number;
  sold: number;
}

export interface AdminEventTicketing {
  /** As the organizer declared it. A free event sells nothing for money. */
  isFree: boolean;
  /** One range per currency, cheapest currency code first so the order is stable. */
  prices: { currency: string; minMinor: number; maxMinor: number }[];
  /** Null when the event has no ticket stock at all yet. */
  capacity: number | null;
  sold: number | null;
}

export function assembleAdminTicketing(
  events: { id: string; isFree: boolean }[],
  prices: PriceRow[],
  stock: StockRow[],
): Map<string, AdminEventTicketing> {
  const out = new Map<string, AdminEventTicketing>();
  for (const e of events) {
    out.set(e.id, { isFree: e.isFree, prices: [], capacity: null, sold: null });
  }
  for (const p of prices) {
    const row = out.get(p.eventId);
    if (!row) continue;
    row.prices.push({
      currency: p.currency.trim().toUpperCase(),
      minMinor: Number(p.minMinor),
      maxMinor: Number(p.maxMinor),
    });
  }
  for (const s of stock) {
    const row = out.get(s.eventId);
    if (!row) continue;
    row.capacity = (row.capacity ?? 0) + Number(s.capacity);
    row.sold = (row.sold ?? 0) + Number(s.sold);
  }
  for (const row of out.values()) {
    row.prices.sort((a, b) => a.currency.localeCompare(b.currency));
  }
  return out;
}
