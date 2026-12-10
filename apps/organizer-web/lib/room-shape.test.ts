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
const { startQuickDraft } = await import('./quick-seating-save');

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

describe('startQuickDraft (a venue shape)', () => {
  const input = {
    shape: 'TEMPLATE' as const,
    hallName: 'Main hall',
    seats: 1500,
    closedAreas: [],
    choice: {
      template: 'STADIUM' as const,
      name: 'Stadium',
      targetSeats: 1500,
      fit: 'EXACT' as const,
      prices: [
        { category: 'Lower tier', priceMinor: 250000 },
        { category: 'Upper tier', priceMinor: 90000 },
      ],
    },
  };
  beforeEach(() => {
    Object.values(theaterOps).forEach((f) => f.mockReset());
    theaterOps.layoutDocument.mockResolvedValue({ document: doc() });
    theaterOps.createLayoutFromTemplate.mockResolvedValue({ id: 'draft1' });
    theaterOps.layouts.mockResolvedValue([]);
  });

  it('starts a priced DRAFT for the designer and does not publish it', async () => {
    theaterOps.layouts.mockResolvedValue([]);
    const memo = { current: null };
    expect(await startQuickDraft('space1', input, memo)).toEqual({ draftId: 'draft1' });
    expect(theaterOps.createLayoutFromTemplate).toHaveBeenCalledWith('space1', {
      template: 'STADIUM',
      basePriceMinor: 90000,
      name: 'Stadium',
      targetSeats: 1500,
      fit: 'EXACT',
    });
    const saved = theaterOps.saveLayoutDocument.mock.calls[0][1] as LayoutDocument;
    expect(saved.categories.map((c) => c.priceMinor)).toEqual([250000, 90000]);
    expect(theaterOps.publishLayout).not.toHaveBeenCalled();
  });

  it('marks no seat wheelchair or companion: the organizer chooses them', async () => {
    theaterOps.layouts.mockResolvedValue([]);
    const withBays = doc();
    (withBays as any).sections = [{ name: 'North 1', rows: [{ label: 'A', kinds: 'WCSSGSS' }] }];
    theaterOps.layoutDocument.mockResolvedValue({ document: withBays });
    await startQuickDraft('space1', input, { current: null });
    const saved = theaterOps.saveLayoutDocument.mock.calls[0][1] as LayoutDocument;
    expect(saved.sections[0].rows[0].kinds).toBe('SSSSGSS');
  });

  it('reopening with the same answers keeps the draft and the edits made in it', async () => {
    const memo: { current: { spaceId: string; id: string; template: string } | null } = {
      current: null,
    };
    const first = await startQuickDraft('space1', input, memo);
    theaterOps.layouts.mockResolvedValue([
      { id: (first as { draftId: string }).draftId, status: 'DRAFT' },
    ]);
    theaterOps.createLayoutFromTemplate.mockClear();
    theaterOps.saveLayoutDocument.mockClear();
    expect(await startQuickDraft('space1', input, memo)).toEqual(first);
    expect(theaterOps.createLayoutFromTemplate).not.toHaveBeenCalled();
    expect(theaterOps.saveLayoutDocument).not.toHaveBeenCalled();
    expect(theaterOps.deleteDraft).not.toHaveBeenCalled();
  });

  it('starts again when the answers changed since the last press', async () => {
    const memo: { current: { spaceId: string; id: string; template: string } | null } = {
      current: null,
    };
    const first = (await startQuickDraft('space1', input, memo)) as { draftId: string };
    theaterOps.layouts.mockResolvedValue([{ id: first.draftId, status: 'DRAFT' }]);
    theaterOps.createLayoutFromTemplate.mockClear();
    await startQuickDraft(
      'space1',
      { ...input, choice: { ...input.choice, targetSeats: 1600 } },
      memo,
    );
    expect(theaterOps.deleteDraft).toHaveBeenCalledWith(first.draftId);
    expect(theaterOps.createLayoutFromTemplate).toHaveBeenCalledTimes(1);
  });

  it('after a failed save, a retry replaces that draft rather than leaving two', async () => {
    const memo: { current: { spaceId: string; id: string; template: string } | null } = {
      current: null,
    };
    theaterOps.saveLayoutDocument.mockRejectedValueOnce(new Error('offline'));
    await expect(startQuickDraft('space1', input, memo)).rejects.toThrow('offline');
    const half = memo.current!.id;
    theaterOps.layouts.mockResolvedValue([{ id: half, status: 'DRAFT' }]);
    await startQuickDraft('space1', input, memo);
    expect(theaterOps.deleteDraft).toHaveBeenCalledWith(half);
  });

  it('leaves a space that already has published seats alone', async () => {
    theaterOps.layouts.mockResolvedValue([{ id: 'p', status: 'PUBLISHED' }]);
    expect(await startQuickDraft('space1', input, { current: null })).toEqual({ published: true });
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
