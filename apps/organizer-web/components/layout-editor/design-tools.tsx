'use client';

import { useState } from 'react';
import { ArrowLeft, ArrowRight, Plus } from 'lucide-react';
import { Button, Dialog, Input, Select } from '@eticketsgo/web-kit';
import {
  ROW_OFFSET_MAX_HALVES,
  type LayoutDocument,
  type SectionArrangement,
} from '@eticketsgo/shared-types';
import {
  ARRANGEMENT_OPTIONS,
  CURVE_CHOICES,
  NUMBERING_OPTIONS,
  isStaggered,
  newUnitsProblem,
  renumberRows,
  rowsOfSection,
  setArrangement,
  setCurve,
  setSoldWhole,
  shiftRows,
  staggerSection,
  unitWord,
  wholeProblems,
  type NewUnits,
} from '@/lib/layout-editor-phase2';
import type { QuickNumbering } from '@/lib/quick-seating';

type Rows = { s: number; r: number }[];

/** Number the seats of some rows, and shift them sideways by half seats. */
export function RowTools({
  doc,
  rows,
  scope,
  idPrefix,
  onChange,
}: {
  doc: LayoutDocument;
  rows: Rows;
  idPrefix: string;
  /** What the rows are, in words: "row C", "3 rows", "every row of Stalls". */
  scope: string;
  onChange: (next: LayoutDocument) => void;
}) {
  const [numbering, setNumbering] = useState<QuickNumbering>('left');
  const [start, setStart] = useState('1');
  const offsets = rows.map(({ s, r }) => doc.sections[s]?.rows[r]?.offsetHalf ?? 0);
  const same = offsets.every((o) => o === offsets[0]);
  return (
    <div className="space-y-4">
      <div className="space-y-2 border-t border-border pt-3" data-testid="number-seats">
        <p className="text-brand-ui font-medium text-text-primary">Number the seats of {scope}</p>
        <Select
          id={`${idPrefix}-numbering`}
          label="Number seats"
          value={numbering}
          onChange={(e) => setNumbering(e.target.value as QuickNumbering)}
        >
          {NUMBERING_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
        {numbering !== 'odd-even' ? (
          <Input
            id={`${idPrefix}-numbering-start`}
            label="Start at"
            type="number"
            min={1}
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />
        ) : null}
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onChange(renumberRows(doc, rows, numbering, Number(start) || 1))}
        >
          Number seats
        </Button>
        <p className="text-brand-meta text-text-muted">
          Aisles and gaps are skipped, so the numbers carry on across them.
        </p>
      </div>
      <div className="space-y-2 border-t border-border pt-3" data-testid="shift-rows">
        <p className="text-brand-ui font-medium text-text-primary">Shift half a seat</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            icon={ArrowLeft}
            disabled={offsets.every((o) => o <= -ROW_OFFSET_MAX_HALVES)}
            onClick={() => onChange(shiftRows(doc, rows, -1))}
          >
            Left
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon={ArrowRight}
            disabled={offsets.every((o) => o >= ROW_OFFSET_MAX_HALVES)}
            onClick={() => onChange(shiftRows(doc, rows, 1))}
          >
            Right
          </Button>
          <span className="text-brand-meta text-text-muted" data-testid="shift-state">
            {same
              ? offsets[0] === 0
                ? 'In line'
                : `Shifted ${Math.abs(offsets[0]) / 2} seat${Math.abs(offsets[0]) === 2 ? '' : 's'} ${offsets[0] < 0 ? 'left' : 'right'}`
              : 'Shifted by different amounts'}
          </span>
        </div>
        <p className="text-brand-meta text-text-muted">
          Up to {ROW_OFFSET_MAX_HALVES / 2} seats either way. Staggered rows let each person see
          between the heads in front.
        </p>
      </div>
    </div>
  );
}

/** How a block is drawn: curve, staggered rows, rows or tables, boxes and booths. */
export function BlockLookTools({
  doc,
  s,
  onChange,
}: {
  doc: LayoutDocument;
  s: number;
  onChange: (next: LayoutDocument) => void;
}) {
  const section = doc.sections[s];
  if (!section) return null;
  const arrangement = section.arrangement ?? 'ROWS';
  const isRows = arrangement === 'ROWS';
  const word = unitWord(section).toLowerCase();
  const curve = section.curveDeg ?? 0;
  const preset = CURVE_CHOICES.find((c) => c.deg === curve);
  const problems = wholeProblems(section);
  return (
    <div className="space-y-4 border-t border-border pt-3" data-testid="block-look">
      <Select
        id="arrangement"
        label="Drawn as"
        value={arrangement}
        onChange={(e) => onChange(setArrangement(doc, s, e.target.value as SectionArrangement))}
      >
        {ARRANGEMENT_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
      {!isRows ? (
        <div className="space-y-1.5">
          <label className="flex items-start gap-3">
            <input
              id="sold-whole"
              type="checkbox"
              className="mt-1 h-4 w-4 accent-action-primary"
              checked={!!section.soldWhole}
              onChange={(e) => onChange(setSoldWhole(doc, s, e.target.checked))}
            />
            <span className="text-brand-ui">
              <span className="font-medium">Sell each one as a whole</span>
              <span className="mt-1 block text-brand-meta text-text-muted">
                A buyer takes the whole {word} or none of it. Each row of this block is one {word}.
              </span>
            </span>
          </label>
          {problems.map((p) => (
            <p key={p} role="alert" className="rounded-md bg-status-error/10 p-2.5 text-brand-meta">
              {p}
            </p>
          ))}
        </div>
      ) : null}
      {isRows ? (
        <>
          <div className="space-y-2">
            <Select
              id="curve"
              label="Curve"
              value={preset ? String(preset.deg) : 'custom'}
              onChange={(e) =>
                e.target.value !== 'custom' && onChange(setCurve(doc, s, Number(e.target.value)))
              }
            >
              {CURVE_CHOICES.map((c) => (
                <option key={c.deg} value={c.deg}>
                  {c.label}
                </option>
              ))}
              {!preset ? <option value="custom">Custom ({curve} degrees)</option> : null}
            </Select>
            <label className="block text-brand-meta text-text-secondary" htmlFor="curve-fine">
              Fine adjust: {curve} degrees
              <input
                id="curve-fine"
                type="range"
                min={0}
                max={180}
                step={5}
                value={curve}
                onChange={(e) => onChange(setCurve(doc, s, Number(e.target.value)))}
                className="mt-1 h-6 w-full accent-action-primary"
              />
            </label>
          </div>
          <div className="space-y-1.5">
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onChange(staggerSection(doc, s, true))}
              >
                Stagger every other row
              </Button>
              {isStaggered(section) ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onChange(staggerSection(doc, s, false))}
                >
                  Put rows in line
                </Button>
              ) : null}
            </div>
            <p className="text-brand-meta text-text-muted">
              Shift one row by itself from the Selected tab.
            </p>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** Add a block of tables or boxes: how many, and how many seats each. */
export function AddUnitsDialog({
  doc,
  kind,
  defaultCategoryKey,
  onClose,
  onAdd,
}: {
  doc: LayoutDocument;
  kind: 'TABLES' | 'BOXES';
  defaultCategoryKey: string;
  onClose: () => void;
  onAdd: (units: NewUnits) => void;
}) {
  const word = kind === 'TABLES' ? 'table' : 'box';
  const [count, setCount] = useState('6');
  const [seats, setSeats] = useState(kind === 'TABLES' ? '8' : '4');
  const [categoryKey, setCategoryKey] = useState(defaultCategoryKey);
  const spec: NewUnits = {
    kind,
    count: Number(count),
    seatsEach: Number(seats),
    categoryKey,
  };
  const problem = newUnitsProblem(doc, spec);
  return (
    <Dialog
      open
      onClose={onClose}
      title={kind === 'TABLES' ? 'Add tables' : 'Add boxes'}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            icon={Plus}
            disabled={!!problem}
            onClick={() => onAdd(spec)}
            data-testid="add-units"
          >
            Add {kind === 'TABLES' ? 'tables' : 'boxes'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-brand-ui">
        <div className="grid grid-cols-2 gap-2">
          <Input
            id="units-count"
            label={kind === 'TABLES' ? 'How many tables' : 'How many boxes'}
            type="number"
            min={1}
            max={120}
            value={count}
            onChange={(e) => setCount(e.target.value)}
          />
          <Input
            id="units-seats"
            label={`Seats in each ${word}`}
            type="number"
            min={1}
            max={kind === 'BOXES' ? 20 : 200}
            value={seats}
            onChange={(e) => setSeats(e.target.value)}
          />
        </div>
        <Select
          id="units-category"
          label="Ticket category"
          value={categoryKey}
          onChange={(e) => setCategoryKey(e.target.value)}
        >
          {doc.categories.map((c) => (
            <option key={c.key} value={c.key}>
              {c.name}
            </option>
          ))}
        </Select>
        <p className="text-text-secondary">
          {kind === 'BOXES'
            ? 'Each box is sold whole: a buyer takes all of its seats. You can change that in the block settings.'
            : 'Each table is sold by the seat. You can sell whole tables instead in the block settings.'}
        </p>
        {problem ? (
          <p role="alert" className="rounded-md bg-status-error/10 p-2.5">
            {problem}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

export { rowsOfSection };
