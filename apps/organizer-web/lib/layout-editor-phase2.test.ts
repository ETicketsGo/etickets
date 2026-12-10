import { describe, expect, it } from 'vitest';
import { seatLabelAt, type LayoutDocument } from '@eticketsgo/shared-types';
import { setKinds, removeSection, seatName } from './layout-editor';
import {
  addLandmark,
  addUnits,
  landmarkRect,
  newUnitsProblem,
  phase2Problems,
  removeLandmark,
  renumberRows,
  setArrangement,
  setCurve,
  setSoldWhole,
  shiftRows,
  staggerSection,
  updateLandmark,
  wholeProblems,
} from './layout-editor-phase2';

function room(): LayoutDocument {
  return {
    name: 'Hall',
    categories: [
      {
        key: 'std',
        name: 'Standard',
        colorHex: '#64748B',
        priceMinor: 1000,
        priceSuggested: false,
        regulatoryClass: null,
      },
    ],
    sections: [
      {
        name: 'Stalls',
        categoryKey: 'std',
        shape: [
          [100, 300],
          [500, 300],
          [500, 600],
          [100, 600],
        ],
        labelX: 300,
        labelY: 450,
        tier: 'FLOOR',
        rotationDeg: 0,
        rows: ['A', 'B', 'C', 'D'].map((label) => ({ label, kinds: 'SSSGSSS' })),
      },
    ],
    zones: [],
  };
}

describe('renumbering', () => {
  it('numbers right to left and skips the aisle', () => {
    const d = renumberRows(room(), [{ s: 0, r: 0 }], 'right');
    const row = d.sections[0].rows[0];
    expect(row.labels![0]).toBe('6');
    expect(row.labels![4]).toBe('3');
    expect(row.labels![6]).toBe('1');
    expect(row.labels![3]).toBe('x4');
    expect(seatLabelAt(row, 3)).toBe('x4');
  });
  it('starts at N and leaves other rows alone', () => {
    const d = renumberRows(room(), [{ s: 0, r: 1 }], 'left', 11);
    expect(d.sections[0].rows[1].labels!.filter((l) => !l.startsWith('x'))).toEqual([
      '11',
      '12',
      '13',
      '14',
      '15',
      '16',
    ]);
    expect(d.sections[0].rows[0].labels).toBeUndefined();
  });
  it('odd and even ignores the start', () => {
    const d = renumberRows(room(), [{ s: 0, r: 0 }], 'odd-even', 50);
    expect(d.sections[0].rows[0].labels!.slice(0, 3)).toEqual(['5', '3', '1']);
  });
});

describe('staggered and curved rows', () => {
  it('shifts rows, clamps, and clears at zero', () => {
    let d = shiftRows(room(), [{ s: 0, r: 0 }], 1);
    expect(d.sections[0].rows[0].offsetHalf).toBe(1);
    d = shiftRows(d, [{ s: 0, r: 0 }], 10);
    expect(d.sections[0].rows[0].offsetHalf).toBe(4);
    d = shiftRows(d, [{ s: 0, r: 0 }], -4);
    expect('offsetHalf' in d.sections[0].rows[0]).toBe(false);
  });
  it('staggers every other row and straightens again', () => {
    const d = staggerSection(room(), 0, true);
    expect(d.sections[0].rows.map((r) => r.offsetHalf ?? 0)).toEqual([0, 1, 0, 1]);
    expect(staggerSection(d, 0, false).sections[0].rows.every((r) => !r.offsetHalf)).toBe(true);
  });
  it('sets and clears the curve', () => {
    expect(setCurve(room(), 0, 60).sections[0].curveDeg).toBe(60);
    expect(setCurve(room(), 0, 999).sections[0].curveDeg).toBe(180);
    expect(setCurve(setCurve(room(), 0, 60), 0, 0).sections[0].curveDeg).toBeUndefined();
  });
});

describe('tables, boxes and booths', () => {
  it('defaults sold-whole on for boxes and booths, off for tables', () => {
    expect(setArrangement(room(), 0, 'BOXES').sections[0].soldWhole).toBe(true);
    expect(setArrangement(room(), 0, 'BOOTHS').sections[0].soldWhole).toBe(true);
    const tables = setArrangement(room(), 0, 'TABLES').sections[0];
    expect(tables.arrangement).toBe('TABLES');
    expect(tables.soldWhole).toBe(false);
    const rows = setArrangement(setArrangement(room(), 0, 'BOXES'), 0, 'ROWS').sections[0];
    expect(rows.arrangement).toBeUndefined();
    expect(rows.soldWhole).toBeUndefined();
  });
  it('says which unit is too big to sell whole', () => {
    const big = removeSection(
      addUnits(room(), { kind: 'BOXES', count: 2, seatsEach: 4, categoryKey: 'std' }, null).doc,
      0,
    );
    expect(wholeProblems(big.sections[0])).toEqual([]);
    big.sections[0].rows[1].kinds = 'S'.repeat(25);
    expect(wholeProblems(big.sections[0])[0]).toMatch(/Box 2 .* 25 seats/);
    expect(phase2Problems(big)).toHaveLength(1);
    expect(wholeProblems(setSoldWhole(big, 0, false).sections[0])).toEqual([]);
  });
  it('adds a block of boxes, one row each, sold whole', () => {
    const { doc, index } = addUnits(
      room(),
      { kind: 'BOXES', count: 6, seatsEach: 4, categoryKey: 'std' },
      null,
    );
    const s = doc.sections[index];
    expect(index).toBe(1);
    expect(s.arrangement).toBe('BOXES');
    expect(s.soldWhole).toBe(true);
    expect(s.rows.map((r) => r.label)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(s.rows.every((r) => r.kinds === 'SSSS')).toBe(true);
    expect(seatName(doc, { s: index, r: 1, p: 2 })).toBe('Box 2 seat 3');
  });
  it('adds tables not sold whole, and refuses silly numbers', () => {
    const { doc, index } = addUnits(
      room(),
      { kind: 'TABLES', count: 3, seatsEach: 8, categoryKey: 'std' },
      null,
    );
    expect(doc.sections[index].arrangement).toBe('TABLES');
    expect(doc.sections[index].soldWhole).toBeUndefined();
    expect(
      newUnitsProblem(room(), { kind: 'BOXES', count: 2, seatsEach: 30, categoryKey: 'std' }),
    ).toMatch(/at most 20/);
    expect(
      newUnitsProblem(room(), { kind: 'TABLES', count: 0, seatsEach: 4, categoryKey: 'std' }),
    ).toMatch(/1 to 120/);
  });
});

describe('landmarks', () => {
  it('adds, renames, moves, resizes and removes', () => {
    let d = addLandmark(room(), 'ENTRANCE');
    expect(d.landmarks).toHaveLength(1);
    expect(d.landmarks![0].label).toBe('Entrance');
    d = addLandmark(d, 'ENTRANCE');
    expect(d.landmarks![1].label).toBe('Entrance 2');
    d = updateLandmark(d, 0, { label: 'Main door', kind: 'OTHER', x: 10, y: 20, w: 200, h: 50 });
    expect(landmarkRect(d.landmarks![0])).toEqual({ x: 10, y: 20, w: 200, h: 50 });
    expect(d.landmarks![0]).toMatchObject({ label: 'Main door', kind: 'OTHER', labelX: 110 });
    d = updateLandmark(d, 0, { x: 5000, w: 5 });
    expect(landmarkRect(d.landmarks![0]).x + landmarkRect(d.landmarks![0]).w).toBeLessThanOrEqual(
      1000,
    );
    expect(landmarkRect(d.landmarks![0]).w).toBe(10);
    d = removeLandmark(d, 0);
    expect(d.landmarks!.map((l) => l.label)).toEqual(['Entrance 2']);
  });
  it('asks for a name', () => {
    const d = updateLandmark(addLandmark(room(), 'EXIT'), 0, { label: ' ' });
    expect(phase2Problems(d)).toEqual(['Give every landmark a name.']);
  });
});

describe('round trip', () => {
  it('keeps every phase-2 field through edits that do not touch it', () => {
    let d = room();
    d = setCurve(d, 0, 60);
    d = staggerSection(d, 0, true);
    d = addUnits(d, { kind: 'BOXES', count: 2, seatsEach: 4, categoryKey: 'std' }, null).doc;
    d = addUnits(d, { kind: 'TABLES', count: 2, seatsEach: 6, categoryKey: 'std' }, null).doc;
    for (const k of ['ENTRANCE', 'EXIT', 'WALKWAY'] as const) d = addLandmark(d, k);
    d = renumberRows(d, [{ s: 0, r: 0 }], 'right');
    const saved = JSON.parse(JSON.stringify(d)) as LayoutDocument;
    // Any ordinary edit goes through the copy and must not drop a field.
    const edited = setKinds(saved, [{ s: 0, r: 2, p: 0 }], 'GAP');
    expect(edited.landmarks).toEqual(saved.landmarks);
    expect(edited.sections[0].curveDeg).toBe(60);
    expect(edited.sections[0].rows.map((r) => r.offsetHalf ?? 0)).toEqual([0, 1, 0, 1]);
    expect(edited.sections[0].rows[0].labels).toEqual(saved.sections[0].rows[0].labels);
    expect(edited.sections[1]).toEqual(saved.sections[1]);
    expect(edited.sections[2].arrangement).toBe('TABLES');
    // And the JSON the server stores is what comes back.
    expect(JSON.parse(JSON.stringify(edited.landmarks))).toEqual(saved.landmarks);
  });
});
