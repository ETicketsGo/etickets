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

// ── Large rooms: groups, search and filters ─────────────────────────────────────────────

/** Past this many blocks the "Find a block" box appears. */
export const FIND_BLOCK_MIN = 12;
/** More groups than this start collapsed. */
export const COLLAPSE_GROUPS_OVER = 2;

export type BlockFilter = 'ALL' | 'ON' | 'CLOSED' | 'HIDDEN' | 'MIXED';

export const BLOCK_FILTERS: { value: BlockFilter; label: string }[] = [
  { value: 'ALL', label: 'All' },
  { value: 'ON', label: 'On sale' },
  { value: 'CLOSED', label: 'Closed' },
  { value: 'HIDDEN', label: 'Hidden' },
  { value: 'MIXED', label: 'Partly closed' },
];

type Block = { name: string; tier: string | null } & SeatCounts;

export interface BlockGroup<B extends Block = Block> {
  key: string;
  label: string;
  blocks: B[];
  counts: SeatCounts;
}

export function sumCounts(list: SeatCounts[]): SeatCounts {
  const out = { ...list[0]! } as Record<string, number>;
  for (const k of Object.keys(out)) out[k] = 0;
  for (const c of list) for (const k of Object.keys(out)) out[k] += (c as never)[k] as number;
  return out as unknown as SeatCounts;
}

/** "LOWER" -> "Lower". A block with no level goes in "Other blocks". */
export function tierLabel(tier: string | null): string {
  const t = (tier ?? '').trim();
  if (!t) return 'Other blocks';
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

/** Blocks grouped by level, in the order the levels first appear. */
export function groupBlocks<B extends Block>(blocks: B[]): BlockGroup<B>[] {
  const groups = new Map<string, BlockGroup<B>>();
  for (const b of blocks) {
    const label = tierLabel(b.tier);
    const g = groups.get(label) ?? { key: label, label, blocks: [], counts: undefined as never };
    g.blocks.push(b);
    groups.set(label, g);
  }
  return [...groups.values()].map((g) => ({ ...g, counts: sumCounts(g.blocks) }));
}

export function blockMatches(b: SeatCounts, filter: BlockFilter): boolean {
  if (filter === 'ALL') return true;
  return availState(b) === filter;
}

/** How many blocks each filter chip would show. */
export function filterCounts(blocks: SeatCounts[]): Record<BlockFilter, number> {
  const out: Record<BlockFilter, number> = {
    ALL: blocks.length,
    ON: 0,
    CLOSED: 0,
    HIDDEN: 0,
    MIXED: 0,
  };
  for (const b of blocks) {
    const s = availState(b);
    if (s === 'ON' || s === 'CLOSED' || s === 'HIDDEN' || s === 'MIXED') out[s] += 1;
  }
  return out;
}

/** The blocks that pass the search text (by name) and the chosen chip. */
export function visibleBlocks<B extends Block>(
  blocks: B[],
  query: string,
  filter: BlockFilter,
): B[] {
  const q = query.trim().toLowerCase();
  return blocks.filter((b) => (!q || b.name.toLowerCase().includes(q)) && blockMatches(b, filter));
}

/**
 * The one line about boxes, tables and booths that cannot be sold because one of their seats is
 * already sold: their free seats are not on sale, and a count that left them out would puzzle.
 * Nothing when there are none.
 */
export function partSoldNote(seats: number | undefined): string | null {
  if (!seats || seats <= 0) return null;
  return `${seats === 1 ? '1 seat is' : `${seats} seats are`} in part-sold boxes and not on sale.`;
}
