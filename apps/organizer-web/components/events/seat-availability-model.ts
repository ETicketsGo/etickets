import type {
  EventSeatAvailabilityBody,
  EventSeatAvailabilityResult,
  SeatCounts,
} from '@eticketsgo/web-kit';

/** What a section or row looks like right now, from the seats that can still be changed. */
export type AvailState = 'ON' | 'CLOSED' | 'HIDDEN' | 'MIXED' | 'LOCKED';

export type AvailAction = EventSeatAvailabilityBody['action'];

export const ACTION_FOR_STATE: Record<'ON' | 'CLOSED' | 'HIDDEN', AvailAction> = {
  ON: 'OPEN',
  CLOSED: 'CLOSE',
  HIDDEN: 'HIDE',
};

/**
 * Only on-sale, closed and hidden seats can be switched. Sold, held and house seats are never
 * touched, so a block that is all sold is LOCKED rather than "on sale".
 */
export function availState(c: Pick<SeatCounts, 'onSale' | 'closed' | 'hidden'>): AvailState {
  const changeable = c.onSale + c.closed + c.hidden;
  if (changeable === 0) return 'LOCKED';
  if (c.closed === 0 && c.hidden === 0) return 'ON';
  if (c.onSale === 0 && c.hidden === 0) return 'CLOSED';
  if (c.onSale === 0 && c.closed === 0) return 'HIDDEN';
  return 'MIXED';
}

export interface SummaryItem {
  key: string;
  label: string;
  value: number;
}

/** The strip at the top, in plain words. Zero-valued extras are left out to keep it calm. */
export function summaryItems(t: SeatCounts): SummaryItem[] {
  const all: (SummaryItem & { always?: boolean })[] = [
    { key: 'physical', label: 'In the room', value: t.physical, always: true },
    { key: 'onSale', label: 'On sale', value: t.onSale, always: true },
    { key: 'sold', label: 'Sold', value: t.sold, always: true },
    { key: 'held', label: 'Held', value: t.held },
    { key: 'closed', label: 'Closed', value: t.closed },
    { key: 'hidden', label: 'Hidden', value: t.hidden },
    { key: 'house', label: 'House', value: t.house },
  ];
  return all
    .filter((i) => i.always || i.value > 0)
    .map(({ key, label, value }) => ({ key, label, value }));
}

export function extrasLine(t: SeatCounts): string {
  const parts: string[] = [];
  if (t.accessible > 0) parts.push(`${t.accessible} wheelchair spaces and companion seats`);
  if (t.restrictedView > 0) parts.push(`${t.restrictedView} restricted-view seats`);
  return parts.join(' - ');
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Closed 412 seats on 3 dates. 6 sold seats keep their tickets." */
export function resultMessage(r: EventSeatAvailabilityResult): string {
  const changed = r.sessions.reduce((n, s) => n + s.changed, 0);
  const sold = r.sessions.reduce((n, s) => n + s.keptSold, 0);
  const held = r.sessions.reduce((n, s) => n + s.keptHeld, 0);
  const other = r.sessions.reduce((n, s) => n + s.keptOtherBlock, 0);
  const verb = r.action === 'OPEN' ? 'Opened' : r.action === 'CLOSE' ? 'Closed' : 'Hid';
  const dates = plural(r.sessions.length, 'date');
  const head =
    changed === 0
      ? 'Nothing changed. Those seats were already set that way or cannot be changed.'
      : `${verb} ${plural(changed, 'seat')} on ${dates}.`;
  const notes: string[] = [];
  if (sold > 0) notes.push(`${plural(sold, 'sold seat')} keep their tickets.`);
  if (held > 0)
    notes.push(`${plural(held, 'seat')} in checkout ${held === 1 ? 'was' : 'were'} left alone.`);
  if (other > 0)
    notes.push(
      `${plural(other, 'seat')} blocked for other reasons ${other === 1 ? 'was' : 'were'} left alone.`,
    );
  return [head, ...notes].join(' ');
}

export function restrictedMessage(open: boolean, r: EventSeatAvailabilityResult): string {
  const changed = r.sessions.reduce((n, s) => n + s.changed, 0);
  return changed === 0
    ? 'No restricted-view seats needed changing.'
    : `${open ? 'Opened' : 'Closed'} ${plural(changed, 'restricted-view seat')} on ${plural(r.sessions.length, 'date')}.`;
}

/** Segment widths (percent) for the small bar: on sale, sold, closed, hidden. */
export function barParts(c: SeatCounts) {
  const total = c.onSale + c.sold + c.closed + c.hidden;
  const pct = (n: number) => (total === 0 ? 0 : (n / total) * 100);
  return [
    { key: 'onSale', label: 'On sale', pct: pct(c.onSale) },
    { key: 'sold', label: 'Sold', pct: pct(c.sold) },
    { key: 'closed', label: 'Closed', pct: pct(c.closed) },
    { key: 'hidden', label: 'Hidden', pct: pct(c.hidden) },
  ];
}

/** Which dates the panel offers: upcoming, not cancelled, with reserved seating. */
export function seatedDates<
  T extends { screenId?: string | null; startsAt: string; status: string },
>(sessions: T[], now: number): T[] {
  return sessions
    .filter((s) => !!s.screenId && s.status !== 'CANCELLED' && Date.parse(s.startsAt) >= now)
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}
