import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayoutDocument } from '@eticketsgo/shared-types';

const theaterOps = {
  layouts: vi.fn(),
  deleteDraft: vi.fn(),
  createLayoutFromTemplate: vi.fn(),
  layoutDocument: vi.fn(),
  saveLayoutDocument: vi.fn(),
  publishLayout: vi.fn(),
};
vi.mock('@eticketsgo/web-kit', () => ({ api: { theaterOps } }));

const { fitLabel, guessRoomShape, withCategoryPrices } = await import('./room-shape');
const { publishTemplateSeating } = await import('./quick-seating-save');

const doc = (): LayoutDocument =>
  ({
    name: 'Stadium',
    categories: [
      {
        key: 'a',
        name: 'Lower tier',
        colorHex: '#000',
        priceMinor: 100,
        priceSuggested: true,
        regulatoryClass: null,
      },
      {
        key: 'b',
        name: 'Upper tier',
        colorHex: '#111',
        priceMinor: 50,
        priceSuggested: true,
        regulatoryClass: null,
      },
    ],
    sections: [],
  }) as unknown as LayoutDocument;

describe('guessRoomShape', () => {
  it('opens a stadium as a stadium and an arena as an arena', () => {
    expect(guessRoomShape('Boise Stadium')).toBe('STADIUM');
    expect(guessRoomShape('Idaho Central Arena')).toBe('ARENA');
    expect(guessRoomShape('Morrison Center Auditorium')).toBe('AUDITORIUM');
    expect(guessRoomShape('Egyptian Theatre')).toBe('PROSCENIUM');
  });
  it('falls back to rows facing a stage when the name says nothing', () => {
    expect(guessRoomShape('The Grind Cafe')).toBe('ROWS');
    expect(guessRoomShape('')).toBe('ROWS');
  });
});

describe('withCategoryPrices', () => {
  it('writes the typed price into each named category and marks it chosen', () => {
    const out = withCategoryPrices(doc(), [
      { category: 'lower tier', priceMinor: 250000 },
      { category: 'Upper tier', priceMinor: 90000 },
    ]);
    expect(out.categories.map((c) => [c.priceMinor, c.priceSuggested])).toEqual([
      [250000, false],
      [90000, false],
    ]);
  });
  it('leaves a category nobody priced as the template worked it out', () => {
    const out = withCategoryPrices(doc(), [{ category: 'Lower tier', priceMinor: 1 }]);
    expect(out.categories[1]).toMatchObject({ priceMinor: 50, priceSuggested: true });
  });
});

describe('publishTemplateSeating', () => {
  const choice = {
    template: 'STADIUM' as const,
    name: 'Stadium',
    targetSeats: 20000,
    fit: 'EXACT' as const,
    prices: [
      { category: 'Lower tier', priceMinor: 250000 },
      { category: 'Upper tier', priceMinor: 90000 },
    ],
  };
  beforeEach(() => {
    Object.values(theaterOps).forEach((f) => f.mockReset());
    theaterOps.layoutDocument.mockResolvedValue({ document: doc() });
    theaterOps.createLayoutFromTemplate.mockResolvedValue({ id: 'draft1' });
  });

  it('builds the chosen shape at the chosen size, prices it and publishes it', async () => {
    theaterOps.layouts.mockResolvedValue([]);
    const memo = { current: null };
    expect(await publishTemplateSeating('space1', choice, memo)).toBe(true);
    expect(theaterOps.createLayoutFromTemplate).toHaveBeenCalledWith('space1', {
      template: 'STADIUM',
      basePriceMinor: 90000,
      name: 'Stadium',
      targetSeats: 20000,
      fit: 'EXACT',
    });
    const saved = theaterOps.saveLayoutDocument.mock.calls[0][1] as LayoutDocument;
    expect(saved.categories.map((c) => c.priceMinor)).toEqual([250000, 90000]);
    expect(theaterOps.publishLayout).toHaveBeenCalledWith('draft1');
    expect(memo.current).toBeNull();
  });

  it('after a failure, finishes its own draft instead of starting a second one', async () => {
    theaterOps.layouts.mockResolvedValue([{ id: 'draft1', status: 'DRAFT' }]);
    const memo = { current: { spaceId: 'space1', id: 'draft1', template: 'STADIUM:20000:EXACT' } };
    await publishTemplateSeating('space1', choice, memo);
    expect(theaterOps.createLayoutFromTemplate).not.toHaveBeenCalled();
    expect(theaterOps.publishLayout).toHaveBeenCalledWith('draft1');
  });

  it('starts again when the shape or size changed since the failed press', async () => {
    theaterOps.layouts.mockResolvedValue([{ id: 'old', status: 'DRAFT' }]);
    const memo = { current: { spaceId: 'space1', id: 'old', template: 'ARENA:20000:EXACT' } };
    await publishTemplateSeating('space1', choice, memo);
    expect(theaterOps.deleteDraft).toHaveBeenCalledWith('old');
    expect(theaterOps.createLayoutFromTemplate).toHaveBeenCalledTimes(1);
  });

  it('leaves a space that already has published seats alone', async () => {
    theaterOps.layouts.mockResolvedValue([{ id: 'p', status: 'PUBLISHED' }]);
    expect(await publishTemplateSeating('space1', choice, { current: null })).toBe(false);
    expect(theaterOps.createLayoutFromTemplate).not.toHaveBeenCalled();
  });
});

describe('fitLabel', () => {
  const block = (w: number, h: number): [number, number][] => [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ];
  it('writes the whole name where it fits', () => {
    expect(fitLabel('West 1', block(200, 60))?.text).toBe('West 1');
  });
  it('shortens it in a narrow stand rather than spilling into the next one', () => {
    expect(fitLabel('North 1', block(45, 60))?.text).toBe('N1');
  });
  it('leaves a block too small for even the short name unlabelled', () => {
    expect(fitLabel('North 1', block(12, 12))).toBeNull();
  });
});
