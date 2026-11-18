import { money, type AdminEventRow } from '@eticketsgo/web-kit';

/**
 * The words for the ticket columns on the admin event lists (all events, and one organizer's).
 *
 * Prices are the organizer's list prices, before any booking fee or tax - what a reviewer is
 * checking - and each currency is its own range, never added to another.
 */

type Ticketing = NonNullable<AdminEventRow['ticketing']>;

/** "Free", "Rs 399 to Rs 899", "$15 to $60, CA$20", or "No prices yet". */
export function priceWords(t: Ticketing | undefined, isFree?: boolean): string {
  if (t?.isFree ?? isFree) return 'Free';
  if (!t || t.prices.length === 0) return 'No prices yet';
  return t.prices
    .map((p) =>
      p.minMinor === p.maxMinor
        ? money(p.minMinor, p.currency)
        : `${money(p.minMinor, p.currency)} to ${money(p.maxMinor, p.currency)}`,
    )
    .join(', ');
}

/** "2 of 300 sold", or "No tickets yet" for an event with no stock at all. */
export function soldWords(t: Ticketing | undefined): string {
  if (!t || t.capacity === null) return 'No tickets yet';
  return `${(t.sold ?? 0).toLocaleString('en-IN')} of ${t.capacity.toLocaleString('en-IN')} sold`;
}

/** The status tabs, in the order an operator works: what is waiting, then what is live. */
export const EVENT_STATUS_TABS: { value: string; label: string }[] = [
  { value: 'UNDER_REVIEW', label: 'Awaiting review' },
  { value: '', label: 'All' },
  { value: 'PUBLISHED', label: 'Published' },
  { value: 'DRAFT', label: 'Draft' },
  { value: 'PAUSED', label: 'Paused' },
  { value: 'CANCELLED', label: 'Cancelled' },
];
