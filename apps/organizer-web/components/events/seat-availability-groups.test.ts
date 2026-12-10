import { describe, expect, it } from 'vitest';
import type { SeatCounts } from '@eticketsgo/web-kit';
import { filterCounts, groupBlocks, visibleBlocks } from './seat-availability-model';

const c = (over: Partial<SeatCounts>): SeatCounts => ({
  physical: 10,
  onSale: 10,
  sold: 0,
  held: 0,
  closed: 0,
  hidden: 0,
  house: 0,
  otherBlocked: 0,
  restrictedView: 0,
  restrictedViewOnSale: 0,
  accessible: 0,
  partSoldUnits: 0,
  ...over,
});
const b = (name: string, tier: string | null, over: Partial<SeatCounts> = {}) => ({
  name,
  tier,
  ...c(over),
});
const blocks = [
  b('101', 'LOWER'),
  b('102', 'LOWER', { onSale: 0, closed: 10 }),
  b('201', 'UPPER', { onSale: 5, closed: 5 }),
  b('Floor', null, { onSale: 0, hidden: 10 }),
];

describe('large room blocks', () => {
  it('groups by level with summed counts', () => {
    const g = groupBlocks(blocks);
    expect(g.map((x) => x.label)).toEqual(['Lower', 'Upper', 'Other blocks']);
    expect(g[0]!.counts).toMatchObject({ physical: 20, onSale: 10, closed: 10 });
  });
  it('counts and filters by state, and searches by name', () => {
    expect(filterCounts(blocks)).toEqual({ ALL: 4, ON: 1, CLOSED: 1, HIDDEN: 1, MIXED: 1 });
    expect(visibleBlocks(blocks, '', 'CLOSED').map((x) => x.name)).toEqual(['102']);
    expect(visibleBlocks(blocks, ' 20', 'ALL').map((x) => x.name)).toEqual(['201']);
    expect(visibleBlocks(blocks, 'floor', 'ON')).toEqual([]);
  });
});
