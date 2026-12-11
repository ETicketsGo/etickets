import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayoutDocument } from '@eticketsgo/shared-types';
import type { QuickDraftMemo } from './quick-seating-save';

const theaterOps = {
  layouts: vi.fn(),
  deleteDraft: vi.fn(),
  createLayoutFromTemplate: vi.fn(),
  layoutDocument: vi.fn(),
  saveLayoutDocument: vi.fn(),
  publishLayout: vi.fn(),
};
vi.mock('@eticketsgo/web-kit', () => ({ api: { theaterOps } }));

const { fitLabel, guessRoomShape, withAreaPrices, withCategoryPrices } =
  await import('./room-shape');
const { startQuickDraft } = await import('./quick-seating-save');
const { defaultQuickSpec, planQuickSeating, quickLayoutDocument } = await import('./quick-seating');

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
    zones: [],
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

describe('withAreaPrices', () => {
  /* Three blocks of the lower tier, one of the upper; block "Upper tier" shares its kind's name. */
  const blocks = (): LayoutDocument => {
    const d = doc();
    (d as any).zones = [];
    (d as any).sections = [
      { name: '101', categoryKey: 'a', rows: [{ label: 'A', kinds: 'SSWC' }] },
      { name: '102', categoryKey: 'a', rows: [{ label: 'A', kinds: 'SSSS', categoryKey: 'a' }] },
      { name: '103', categoryKey: 'a', rows: [{ label: 'A', kinds: 'SS' }] },
      { name: 'Upper tier', categoryKey: 'b', rows: [{ label: 'A', kinds: 'SS' }] },
    ];
    return d;
  };
  const kindOf = {
    '101': 'Lower tier',
    '102': 'Lower tier',
    '103': 'Lower tier',
    'Upper tier': 'Upper tier',
  };
  const priceOf = (d: LayoutDocument, section: string) => {
    const s = d.sections.find((x) => x.name === section)!;
    return d.categories.find((c) => c.key === s.categoryKey)!;
  };

  it('gives each priced area its own price level and leaves the rest at their kind', () => {
    const out = withAreaPrices(
      blocks(),
      [
        { area: '101', priceMinor: 900 },
        { area: 'Upper tier', priceMinor: 70 },
      ],
      kindOf,
    );
    expect(priceOf(out, '101')).toMatchObject({ name: '101', priceMinor: 900, colorHex: '#000' });
    expect(priceOf(out, 'Upper tier')).toMatchObject({ name: 'Upper tier area', priceMinor: 70 });
    expect(priceOf(out, '102')).toMatchObject({ name: 'Lower tier', priceMinor: 100 });
    expect(priceOf(out, '103').key).toBe('a');
    expect(out.categories).toHaveLength(4);
    // The seats and the organizer's wheelchair marks are untouched.
    expect(out.sections[0].rows[0].kinds).toBe('SSWC');
  });

  it('a row that named the old kind follows its area to the new price', () => {
    const out = withAreaPrices(blocks(), [{ area: '102', priceMinor: 500 }], kindOf);
    expect(out.sections[1].rows[0].categoryKey).toBeUndefined();
    expect(priceOf(out, '102').priceMinor).toBe(500);
  });

  it('changing an area price updates its level; clearing it puts the area back and drops the level', () => {
    const once = withAreaPrices(blocks(), [{ area: '101', priceMinor: 900 }], kindOf);
    const again = withAreaPrices(once, [{ area: '101', priceMinor: 950 }], kindOf);
    expect(priceOf(again, '101').priceMinor).toBe(950);
    expect(again.categories).toHaveLength(3);
    const cleared = withAreaPrices(again, [], kindOf);
    expect(priceOf(cleared, '101').key).toBe('a');
    expect(cleared.categories.map((c) => c.name)).toEqual(['Lower tier', 'Upper tier']);
  });

  it('prices only the front rows of an area, row A first, and leaves the rest at its kind', () => {
    const d = blocks();
    d.sections[0].rows = [
      { label: 'A', kinds: 'SS' },
      { label: 'B', kinds: 'SS' },
      { label: 'C', kinds: 'WC' },
    ];
    const out = withAreaPrices(d, [{ area: '101', priceMinor: 800, frontRows: 2 }], kindOf);
    const front = out.categories.find((c) => c.name === '101 front rows')!;
    expect(front.priceMinor).toBe(800);
    expect(out.sections[0].categoryKey).toBe('a');
    expect(out.sections[0].rows.map((r) => r.categoryKey)).toEqual([
      front.key,
      front.key,
      undefined,
    ]);
    expect(out.sections[0].rows[2].kinds).toBe('WC');

    // Changed to the whole area, then cleared: nothing made for it is left behind.
    const whole = withAreaPrices(out, [{ area: '101', priceMinor: 700 }], kindOf);
    expect(whole.sections[0].rows.every((r) => r.categoryKey === undefined)).toBe(true);
    expect(priceOf(whole, '101')).toMatchObject({ name: '101', priceMinor: 700 });
    expect(whole.categories.some((c) => c.name === '101 front rows')).toBe(false);
    const cleared = withAreaPrices(whole, [], kindOf);
    expect(cleared.categories.map((c) => c.name)).toEqual(['Lower tier', 'Upper tier']);
    expect(cleared.sections[0].categoryKey).toBe('a');
  });

  it('front rows covering the whole area price the whole area', () => {
    const out = withAreaPrices(blocks(), [{ area: '103', priceMinor: 5, frontRows: 1 }], kindOf);
    expect(priceOf(out, '103')).toMatchObject({ name: '103', priceMinor: 5 });
  });

  it('leaves an area the organizer added in the designer alone', () => {
    const d = blocks();
    d.sections.push({ name: 'Box 1', categoryKey: 'b', rows: [] } as any);
    const out = withAreaPrices(d, [{ area: 'Box 1', priceMinor: 1 }], kindOf);
    expect(out.sections[4].categoryKey).toBe('b');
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
      areaPrices: [] as { area: string; priceMinor: number }[],
      kindOf: {} as Record<string, string>,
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

  const fresh = (): QuickDraftMemo => ({ current: null });
  /** The draft after the organizer worked on it: a wheelchair space and companion seat marked. */
  const edited = (): LayoutDocument => {
    const d = doc();
    (d as any).sections = [{ name: 'North 1', rows: [{ label: 'A', kinds: 'WCSS' }] }];
    return d;
  };
  /** A first press, then the designer's draft as the next press finds it. */
  const started = async (memo: QuickDraftMemo, after: LayoutDocument = doc()) => {
    await startQuickDraft('space1', input, memo);
    theaterOps.layouts.mockResolvedValue([{ id: 'draft1', status: 'DRAFT' }]);
    theaterOps.layoutDocument.mockResolvedValue({ document: after });
    theaterOps.createLayoutFromTemplate.mockClear();
    theaterOps.saveLayoutDocument.mockClear();
  };
  const bigger = { ...input, choice: { ...input.choice, targetSeats: 1600 } };

  it('reopening with the same answers keeps the draft and the edits made in it', async () => {
    const memo = fresh();
    await started(memo, edited());
    expect(await startQuickDraft('space1', input, memo)).toEqual({ draftId: 'draft1' });
    expect(theaterOps.createLayoutFromTemplate).not.toHaveBeenCalled();
    expect(theaterOps.saveLayoutDocument).not.toHaveBeenCalled();
    expect(theaterOps.deleteDraft).not.toHaveBeenCalled();
  });

  it('a price change is written into the edited draft and keeps its seats and wheelchair marks', async () => {
    const memo = fresh();
    await started(memo, edited());
    const confirm = vi.fn();
    const repriced = {
      ...input,
      choice: {
        ...input.choice,
        prices: [{ category: 'Lower tier', priceMinor: 300000 }, input.choice.prices[1]],
      },
    };
    expect(await startQuickDraft('space1', repriced, memo, confirm)).toEqual({ draftId: 'draft1' });
    expect(confirm).not.toHaveBeenCalled();
    expect(theaterOps.deleteDraft).not.toHaveBeenCalled();
    expect(theaterOps.createLayoutFromTemplate).not.toHaveBeenCalled();
    const saved = theaterOps.saveLayoutDocument.mock.calls[0][1] as LayoutDocument;
    expect(saved.categories.map((c) => c.priceMinor)).toEqual([300000, 90000]);
    expect(saved.sections).toEqual(edited().sections);
  });

  it('an area price is written into the edited draft without asking or rebuilding', async () => {
    const memo = fresh();
    const mine = edited();
    (mine as any).zones = [];
    (mine as any).sections[0].categoryKey = 'a';
    await started(memo, mine);
    const confirm = vi.fn();
    const areaPriced = {
      ...input,
      choice: {
        ...input.choice,
        areaPrices: [{ area: 'North 1', priceMinor: 400000 }],
        kindOf: { 'North 1': 'Lower tier' },
      },
    };
    expect(await startQuickDraft('space1', areaPriced, memo, confirm)).toEqual({
      draftId: 'draft1',
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(theaterOps.deleteDraft).not.toHaveBeenCalled();
    const saved = theaterOps.saveLayoutDocument.mock.calls[0][1] as LayoutDocument;
    const own = saved.categories.find((c) => c.key === saved.sections[0].categoryKey)!;
    expect(own).toMatchObject({ name: 'North 1', priceMinor: 400000 });
    expect(saved.sections[0].rows[0].kinds).toBe('WCSS');
  });

  it('a new room size replaces an untouched draft without asking', async () => {
    const memo = fresh();
    await started(memo);
    const confirm = vi.fn();
    await startQuickDraft('space1', bigger, memo, confirm);
    expect(confirm).not.toHaveBeenCalled();
    expect(theaterOps.deleteDraft).toHaveBeenCalledWith('draft1');
    expect(theaterOps.createLayoutFromTemplate).toHaveBeenCalledTimes(1);
  });

  it('a new room size asks before throwing away an edited draft, and No keeps it', async () => {
    const memo = fresh();
    await started(memo, edited());
    const confirm = vi.fn().mockResolvedValue(false);
    expect(await startQuickDraft('space1', bigger, memo, confirm)).toEqual({ cancelled: true });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(theaterOps.deleteDraft).not.toHaveBeenCalled();
    expect(theaterOps.createLayoutFromTemplate).not.toHaveBeenCalled();
    expect(theaterOps.saveLayoutDocument).not.toHaveBeenCalled();
  });

  it('edits made before a price change still count: a new room size afterwards asks', async () => {
    const memo = fresh();
    await started(memo, edited());
    const repriced = {
      ...input,
      choice: {
        ...input.choice,
        prices: [{ category: 'Lower tier', priceMinor: 1 }, input.choice.prices[1]],
      },
    };
    await startQuickDraft('space1', repriced, memo);
    const confirm = vi.fn().mockResolvedValue(false);
    const biggerRepriced = { ...repriced, choice: { ...repriced.choice, targetSeats: 1600 } };
    expect(await startQuickDraft('space1', biggerRepriced, memo, confirm)).toEqual({
      cancelled: true,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(theaterOps.deleteDraft).not.toHaveBeenCalled();
  });

  it('a new room size with the organizer agreeing starts again', async () => {
    const memo = fresh();
    await started(memo, edited());
    const confirm = vi.fn().mockResolvedValue(true);
    await startQuickDraft('space1', bigger, memo, confirm);
    expect(theaterOps.deleteDraft).toHaveBeenCalledWith('draft1');
    expect(theaterOps.createLayoutFromTemplate).toHaveBeenCalledTimes(1);
  });

  it('after a failed save, a retry replaces that draft rather than leaving two', async () => {
    const memo = fresh();
    theaterOps.saveLayoutDocument.mockRejectedValueOnce(new Error('offline'));
    await expect(startQuickDraft('space1', input, memo)).rejects.toThrow('offline');
    const half = memo.current!.id;
    theaterOps.layouts.mockResolvedValue([{ id: half, status: 'DRAFT' }]);
    const confirm = vi.fn();
    await startQuickDraft('space1', input, memo, confirm);
    expect(confirm).not.toHaveBeenCalled();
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

describe('startQuickDraft (rows facing a stage)', () => {
  beforeEach(() => {
    Object.values(theaterOps).forEach((f) => f.mockReset());
    theaterOps.createLayoutFromTemplate.mockResolvedValue({ id: 'rows1' });
    theaterOps.layouts.mockResolvedValue([]);
  });

  it('a price change keeps the edited rows draft and reprices each level', async () => {
    const r = planQuickSeating({ ...defaultQuickSpec(200, 2) });
    if (!r.ok) throw new Error(r.problem);
    const levels = [
      { name: 'Stalls', priceMinor: 50000 },
      { name: 'Balcony', priceMinor: 30000 },
    ];
    const input = { shape: 'ROWS' as const, hallName: 'Hall', plan: r.plan, levels };
    const memo: QuickDraftMemo = { current: null };
    const built = quickLayoutDocument(r.plan, levels, 'Rows of seats');
    theaterOps.layoutDocument.mockResolvedValue({ document: built });
    await startQuickDraft('space1', input, memo);

    const editedDoc = structuredClone(built);
    editedDoc.sections[0].rows[0].kinds = 'W' + editedDoc.sections[0].rows[0].kinds.slice(1);
    theaterOps.layouts.mockResolvedValue([{ id: 'rows1', status: 'DRAFT' }]);
    theaterOps.layoutDocument.mockResolvedValue({ document: editedDoc });
    theaterOps.saveLayoutDocument.mockClear();
    const confirm = vi.fn();
    const repriced = { ...input, levels: [levels[0], { name: 'Balcony', priceMinor: 35000 }] };
    expect(await startQuickDraft('space1', repriced, memo, confirm)).toEqual({ draftId: 'rows1' });
    expect(confirm).not.toHaveBeenCalled();
    expect(theaterOps.deleteDraft).not.toHaveBeenCalled();
    const saved = theaterOps.saveLayoutDocument.mock.calls[0][1] as LayoutDocument;
    expect(saved.categories.map((c) => c.priceMinor)).toEqual([50000, 35000]);
    expect(saved.sections).toEqual(editedDoc.sections);
  });
});
