/**
 * The line-item name a hosted checkout page shows the buyer: the event they are paying for.
 *
 * Stripe Checkout used to show "ETicketsGo booking <internal id>", which tells a buyer nothing
 * and exposes an id that is only meant for our own systems. The id still travels with the
 * payment (client_reference_id and metadata), where support and reconciliation read it.
 */
const MAX_NAME = 120;
const FALLBACK = 'ETicketsGo tickets';

export function checkoutItemName(eventTitle: string | null | undefined): string {
  // Collapse whitespace (titles can carry line breaks from the organizer's editor).
  const title = (eventTitle ?? '').replace(/\s+/g, ' ').trim();
  if (!title) return FALLBACK;
  return title.length > MAX_NAME ? `${title.slice(0, MAX_NAME - 3).trimEnd()}...` : title;
}
