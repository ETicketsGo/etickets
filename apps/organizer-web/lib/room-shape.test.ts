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

const { fitLabel, guessRoomShape, restoreParkedKinds, withAreaPrices, withCategoryPrices } =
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
    (d as any).sections = [
      {
        name: '101',
        categoryKey: 'a',
        rows: [
          { label: 'A', kinds: 'SS' },
          { label: 'B', kinds: 'SS' },
          { label: 'C', kinds: 'WC' },
        ],
      },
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
  const catOf = (d: LayoutDocument, section: string) => {
    const s = d.sections.find((x) => x.name === section)!;
    return d.categories.find((c) => c.key === s.categoryKey)!;
  };
  const names = (d: LayoutDocument) => d.categories.map((c) => c.name).sort();
  /* The next press: parked kinds back, as the save does, then the area prices. */
  const press = (d: LayoutDocument, prices: Parameters<typeof withAreaPrices>[1], state?: any) =>
    withAreaPrices(state ? restoreParkedKinds(d, state) : d, prices, kindOf, state);

  it('gives each priced area its own price level and leaves the rest at their kind', () => {
    const out = press(blocks(), [
      { area: '101', priceMinor: 900 },
      { area: 'Upper tier', priceMinor: 70 },
    ]).document;
    expect(catOf(out, '101')).toMatchObject({ name: '101', priceMinor: 900, colorHex: '#000' });
    expect(catOf(out, 'Upper tier')).toMatchObject({ name: 'Upper tier area', priceMinor: 70 });
    expect(catOf(out, '102')).toMatchObject({ name: 'Lower tier', priceMinor: 100 });
    // The seats and the organizer's wheelchair marks are untouched.
    expect(out.sections[0].rows[2].kinds).toBe('WC');
  });

  it('prices only the front rows, row A first, and the rest keeps its kind', () => {
    const out = press(blocks(), [{ area: '101', priceMinor: 800, frontRows: 2 }]).document;
    const front = out.categories.find((c) => c.name === '101 front rows')!;
    expect(front.priceMinor).toBe(800);
    expect(out.sections[0].categoryKey).toBe('a');
    expect(out.sections[0].rows.map((r) => r.categoryKey)).toEqual([
      front.key,
      front.key,
      undefined,
    ]);
  });

  it('changing, switching and clearing an area price leaves nothing of the old one behind', () => {
    const one = press(blocks(), [{ area: '101', priceMinor: 800, frontRows: 2 }]);
    const two = press(one.document, [{ area: '101', priceMinor: 700 }], one.state);
    expect(two.document.sections[0].rows.every((r) => r.categoryKey === undefined)).toBe(true);
    expect(catOf(two.document, '101')).toMatchObject({ name: '101', priceMinor: 700 });
    expect(names(two.document)).toEqual(['101', 'Lower tier', 'Upper tier']);
    const three = press(two.document, [], two.state);
    expect(names(three.document)).toEqual(['Lower tier', 'Upper tier']);
    expect(three.document.sections[0].categoryKey).toBe('a');
  });

  it('fix 1: a level the organizer made with the same name is never repriced or removed', () => {
    const d = blocks();
    d.categories.push({ ...d.categories[0], key: 'mine', name: '101', priceMinor: 5 });
    const one = press(d, [{ area: '101', priceMinor: 900 }]);
    expect(one.document.categories.find((c) => c.key === 'mine')).toMatchObject({
      name: '101',
      priceMinor: 5,
    });
    expect(catOf(one.document, '101')).toMatchObject({ name: '101 2', priceMinor: 900 });
    // Cleared: the box removes only its own level; the organizer's stays, unused or not.
    const two = press(one.document, [], one.state);
    expect(two.document.categories.find((c) => c.key === 'mine')?.priceMinor).toBe(5);
    expect(names(two.document)).not.toContain('101 2');
  });

  it('fix 2: a block the organizer moved to another level in the designer stays there', () => {
    const d = blocks();
    d.sections[2].categoryKey = 'b';
    const out = press(d, [{ area: '103', priceMinor: 1 }]);
    expect(out.document.sections[2].categoryKey).toBe('b');
    expect(out.kept).toEqual(['103']);
    expect(names(out.document)).not.toContain('103');
  });

  it('fix 2: front rows the organizer moved in the designer stay there too', () => {
    const d = blocks();
    d.sections[0].rows[0] = { ...d.sections[0].rows[0], categoryKey: 'b' };
    const out = press(d, [{ area: '101', priceMinor: 1, frontRows: 2 }]);
    expect(out.document.sections[0].rows[0].categoryKey).toBe('b');
    expect(out.kept).toEqual(['101']);
  });

  it('fix 3: a kind left with no seats leaves the list, and comes back when its area does', () => {
    const one = press(blocks(), [{ area: 'Upper tier', priceMinor: 70 }]);
    expect(names(one.document)).toEqual(['Lower tier', 'Upper tier area']);
    expect(one.state.parked.map((c) => c.name)).toEqual(['Upper tier']);
    // A later price change with the area still on its own price: still out of the list.
    const two = press(one.document, [{ area: 'Upper tier', priceMinor: 80 }], one.state);
    expect(names(two.document)).toEqual(['Lower tier', 'Upper tier area']);
    // Cleared: the kind is back, with its seats on it.
    const three = press(two.document, [], two.state);
    expect(names(three.document)).toEqual(['Lower tier', 'Upper tier']);
    expect(catOf(three.document, 'Upper tier')).toMatchObject({
      name: 'Upper tier',
      colorHex: '#111',
    });
  });

  it('review: a block whose rows were all moved never points at a level that is gone', () => {
    const one = press(blocks(), [{ area: 'Upper tier', priceMinor: 70 }]);
    // The organizer puts every row of the block on their own level, leaving the block's default.
    const d = one.document;
    d.categories.push({ ...d.categories[0], key: 'y', name: 'Mine', priceMinor: 9 });
    const s = d.sections.find((x) => x.name === 'Upper tier')!;
    s.rows = s.rows.map((r) => ({ ...r, categoryKey: 'y' }));
    for (const next of [
      press(d, [{ area: 'Upper tier', priceMinor: 80 }], one.state),
      press(d, [], one.state),
    ]) {
      const keys = new Set(next.document.categories.map((c) => c.key));
      for (const sec of next.document.sections) {
        expect(keys.has(sec.categoryKey), sec.name).toBe(true);
        for (const r of sec.rows) if (r.categoryKey) expect(keys.has(r.categoryKey)).toBe(true);
      }
    }
  });

  it('review: rows moved in the designer stay, and the rest of the area keeps its box price', () => {
    const one = press(blocks(), [{ area: '101', priceMinor: 800, frontRows: 2 }]);
    const d = one.document;
    const front = d.categories.find((c) => c.name === '101 front rows')!.key;
    d.sections[0].rows[0] = { ...d.sections[0].rows[0], categoryKey: 'b' };
    const two = press(d, [{ area: '101', priceMinor: 850, frontRows: 2 }], one.state);
    expect(two.kept).toEqual(['101']);
    expect(two.document.sections[0].rows.map((r) => r.categoryKey)).toEqual([
      'b',
      front,
      undefined,
    ]);
    expect(two.document.categories.find((c) => c.key === front)?.priceMinor).toBe(800);
    // Still the box's level: a later clear removes it and row B goes back to its kind.
    const three = press(two.document, [], two.state);
    expect(three.document.sections[0].rows.map((r) => r.categoryKey)).toEqual([
      'b',
      undefined,
      undefined,
    ]);
    expect(names(three.document)).not.toContain('101 front rows');
  });

  it('leaves an area the organizer added in the designer alone', () => {
    const d = blocks();
    d.sections.push({ name: 'Box 1', categoryKey: 'b', rows: [] } as any);
    const out = press(d, [{ area: 'Box 1', priceMinor: 1 }]).document;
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
    expect(await startQuickDraft('space1', repriced, memo, confirm)).toEqual({
      draftId: 'draft1',
      kept: [],
    });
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
      kept: [],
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
