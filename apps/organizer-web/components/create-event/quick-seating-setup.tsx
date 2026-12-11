'use client';

import { useDeferredValue, useMemo, useState, type MutableRefObject } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Armchair, Plus, Trash2 } from 'lucide-react';
import {
  api,
  Button,
  IconButton,
  IconTile,
  Input,
  Select,
  type LayoutTemplateFitMode,
} from '@eticketsgo/web-kit';
import { templateSizeChoices } from '@/lib/layout-gallery';
import type { QuickSeatingSubmit } from '@/lib/quick-seating-save';
import { guessRoomShape, templateCategories, type RoomShape } from '@/lib/room-shape';
import { RoomShapePicker } from './room-shape-picker';
import { TemplateSeating } from './template-seating';
import {
  LEVEL_COLOURS,
  NUMBERING_CHOICES,
  QUICK_LIMITS,
  defaultQuickSpec,
  planQuickSeating,
  planSummary,
  rowRange,
  suggestedLevelNames,
  type QuickNumbering,
  type QuickSeatingPlan,
} from '@/lib/quick-seating';

/**
 * Numbered seats for a venue, set up in one box: in the event wizard and on a new space.
 *
 * The first answers are all most halls need - a name, how many seats, and prices from the front
 * to the back - and each of the rest (rows, aisles, seat numbers, balcony, wheelchair spaces)
 * has an answer filled in that the organizer can change. A drawing of the room follows every
 * change. See `lib/quick-seating.ts` for why it is built this way.
 */

interface LevelDraft {
  name: string;
  price: string;
  /** Empty: share out whatever rows are left. */
  rows: string;
  balcony: boolean;
}

export type { QuickSeatingSubmit };

const fmt = (n: number) => n.toLocaleString('en-US');

export function QuickSeatingSetup({
  venueName,
  defaultSeats,
  currencySymbol,
  busy,
  error,
  onCreate,
  onCancel,
  submitLabel = 'Next: check and edit the seats',
  askHallName = true,
  chooseAreas = true,
  submitRef,
}: {
  venueName: string;
  defaultSeats: number | null;
  currencySymbol: string;
  busy: boolean;
  error: string | null;
  onCreate: (input: QuickSeatingSubmit) => void;
  /** Shown only when there is somewhere to go back to. */
  onCancel?: () => void;
  submitLabel?: string;
  /** False on a space's own page, where the hall already has its name. */
  askHallName?: boolean;
  /** Offer areas to take off sale. Only where there is an event to close them for. */
  chooseAreas?: boolean;
  /** Set to this box's own button press, so a page's Continue can do the same thing. */
  submitRef?: MutableRefObject<(() => void) | null>;
}) {
  const [hallName, setHallName] = useState('Main hall');
  const [mode, setMode] = useState<'seats' | 'rows'>('seats');
  const [seats, setSeats] = useState(defaultSeats && defaultSeats > 0 ? String(defaultSeats) : '');
  const [rows, setRows] = useState('');
  const [perRow, setPerRow] = useState('');
  const [aisles, setAisles] = useState('auto');
  const [numbering, setNumbering] = useState<QuickNumbering>('left');
  const [levels, setLevels] = useState<LevelDraft[]>([
    { name: 'Standard', price: '', rows: '', balcony: false },
  ]);
  const [shown, setShown] = useState<Record<string, string>>({});
  const [shape, setShape] = useState<RoomShape>(() => guessRoomShape(venueName));
  const [sizeMode, setSizeMode] = useState<LayoutTemplateFitMode | null>(null);
  const [tPrices, setTPrices] = useState<Record<string, string>>({});
  /* An area's own price, as typed; empty means it sells at its kind's price. */
  const [aPrices, setAPrices] = useState<Record<string, { price: string; rows: string }>>({});
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const rowsShape = shape === 'ROWS';

  /* Every venue shape sized to the seats typed; deferred so typing 1000 is one request, not four. */
  const seatTarget = useDeferredValue(
    mode === 'seats' || !rowsShape ? Number(seats) || 0 : Number(rows) * Number(perRow) || 0,
  );
  const outlinesQ = useQuery({
    queryKey: ['layout-templates', seatTarget || null],
    queryFn: () => api.theaterOps.layoutTemplates(seatTarget || undefined),
    staleTime: Infinity,
    // The last size stays drawn while the next one loads, instead of the room blinking out.
    placeholderData: keepPreviousData,
  });
  /* The drawing matches the number typed (not the size before it): only then can it be built. */
  const drawnForTyped = !outlinesQ.isPlaceholderData && seatTarget === (Number(seats) || 0);
  const outline = rowsShape ? null : (outlinesQ.data?.find((o) => o.key === shape) ?? null);
  const sizeChoices = outline ? templateSizeChoices(outline) : [];
  const chosenSize = sizeChoices.find((c) => c.mode === sizeMode) ?? sizeChoices[0] ?? null;

  const sizeGiven =
    mode === 'seats' ? seats.trim() !== '' : rows.trim() !== '' && perRow.trim() !== '';
  const result = useMemo(() => {
    if (!sizeGiven || shape !== 'ROWS') return null;
    return planQuickSeating({
      ...defaultQuickSpec(Number(seats)),
      mode,
      rows: Number(rows),
      seatsPerRow: Number(perRow),
      aisles: aisles === 'auto' ? 'auto' : Number(aisles),
      numbering,
      // None placed by the system: the organizer marks wheelchair spaces in the designer.
      wheelchairSpaces: 0,
      levels: levels.map((l) => ({
        rows: l.rows.trim() === '' ? null : Number(l.rows),
        balcony: l.balcony,
      })),
    });
  }, [sizeGiven, shape, mode, seats, rows, perRow, aisles, numbering, levels]);
  const plan = result?.ok ? result.plan : null;
  const planProblem = result && !result.ok ? result.problem : undefined;

  const setLevel = (i: number, patch: Partial<LevelDraft>) =>
    setLevels((prev) => prev.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  /* Adding or removing a level renames the levels only while they still carry our names. */
  const setLevelCount = (count: number) => {
    const ours = suggestedLevelNames(levels.length);
    const next = suggestedLevelNames(count);
    setLevels((prev) => {
      const kept = prev
        .slice(0, count)
        .map((l, i) => (l.name === ours[i] ? { ...l, name: next[i] } : l));
      while (kept.length < count)
        kept.push({ name: next[kept.length], price: '', rows: '', balcony: false });
      return kept;
    });
  };

  const problems = (): Record<string, string> => {
    const p: Record<string, string> = {};
    if (!askHallName) {
      /* The hall exists and is named. */
    } else if (!hallName.trim()) p.hall = 'Give the hall a name, for example Main hall.';
    else if (hallName.trim().length > 80) p.hall = 'Keep the hall name to 80 characters.';
    if (!rowsShape) {
      const n = Number(seats);
      if (!seats.trim() || !(n > 0)) p.size = 'How many seats are there?';
      else if (!Number.isInteger(n)) p.size = 'Enter a whole number of seats.';
      else if (n > 250_000) p.size = 'A room can have at most 250,000 seats.';
      else if (!outline || !drawnForTyped)
        p.size = 'The room is still being drawn. Try again in a moment.';
      else if (!chosenSize)
        p.size = `A ${outline.label.toLowerCase()} cannot be built at this size.`;
      if (outline) {
        for (const c of outline.categories) {
          const v = tPrices[c.name] ?? '';
          const n = Number(v);
          if (!v.trim() || !Number.isFinite(n) || n < 0) p[`tprice-${c.name}`] = 'Enter a price.';
        }
        for (const a of outline.sections) {
          const v = (aPrices[a.name]?.price ?? '').trim();
          const r = (aPrices[a.name]?.rows ?? '').trim();
          const n = Number(v);
          const k = Number(r);
          if (v && (!Number.isFinite(n) || n < 0)) p[`aprice-${a.name}`] = 'Enter a price.';
          else if (r && !v) p[`aprice-${a.name}`] = 'Enter a price for these rows.';
          if (r && (!Number.isInteger(k) || k < 1 || k > a.rowLabels.length))
            p[`arows-${a.name}`] = `1 to ${a.rowLabels.length}, or empty for all.`;
        }
        if (chooseAreas && outline.sections.every((s) => closed.has(s.name)))
          p.areas = 'Every area is off sale. Sell at least one.';
      }
      return p;
    }
    if (mode === 'seats' && !seats.trim()) p.size = 'How many seats are there?';
    if (mode === 'rows' && !rows.trim()) p.size = 'How many rows are there?';
    if (mode === 'rows' && !perRow.trim()) p.perRow = 'How many seats in a row?';
    if (!p.size && !p.perRow && planProblem) p.plan = planProblem;
    levels.forEach((l, i) => {
      if (!l.name.trim()) p[`name${i}`] = 'Name this price level.';
      else if (l.name.trim().length > 60) p[`name${i}`] = 'Keep the name to 60 characters.';
      else if (
        levels.some((o, j) => j < i && o.name.trim().toLowerCase() === l.name.trim().toLowerCase())
      )
        p[`name${i}`] = 'Two levels have this name.';
      const n = Number(l.price);
      if (!l.price.trim() || !Number.isFinite(n) || n < 0) p[`price${i}`] = 'Enter a price.';
    });
    return p;
  };

  /* Problems already pointed out, as they stand now: a fixed field stops being red at once,
     and nothing new turns red before the next press. */
  const errs: Record<string, string | undefined> =
    Object.keys(shown).length === 0
      ? {}
      : Object.fromEntries(Object.entries(problems()).filter(([k]) => k in shown));

  const submit = () => {
    const p = problems();
    setShown(p);
    if (Object.keys(p).length > 0) {
      /* Take the organizer to the first thing to fix, wherever on the page they pressed. */
      requestAnimationFrame(() => {
        const box = document.querySelector('[data-testid="quick-seating"]');
        const bad =
          box?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
          box?.querySelector<HTMLElement>('[role="alert"]');
        bad?.scrollIntoView({ block: 'center' });
        if (bad?.matches('input, select, textarea')) bad.focus({ preventScroll: true });
      });
      return;
    }
    if (!rowsShape) {
      if (!outline || !chosenSize) return;
      onCreate({
        shape: 'TEMPLATE',
        hallName: hallName.trim(),
        seats: chosenSize.seats,
        // Only names of this room's areas: a size change can redraw the areas.
        closedAreas: chooseAreas
          ? outline.sections.filter((s) => closed.has(s.name)).map((s) => s.name)
          : [],
        choice: {
          template: outline.key,
          name: outline.label,
          targetSeats: Number(seats),
          fit: chosenSize.mode,
          prices: outline.categories.map((c) => ({
            category: c.name,
            priceMinor: Math.round(Number(tPrices[c.name]) * 100),
          })),
          areaPrices: outline.sections
            .filter((a) => (aPrices[a.name]?.price ?? '').trim() !== '')
            .map((a) => {
              const rows = Number((aPrices[a.name]?.rows ?? '').trim());
              return {
                area: a.name,
                priceMinor: Math.round(Number(aPrices[a.name].price) * 100),
                ...(rows > 0 && rows < a.rowLabels.length ? { frontRows: rows } : {}),
              };
            }),
          kindOf: Object.fromEntries(outline.sections.map((a) => [a.name, a.categoryName])),
        },
      });
      return;
    }
    if (!plan) return;
    onCreate({
      shape: 'ROWS',
      hallName: hallName.trim(),
      plan,
      levels: levels.map((l) => ({
        name: l.name.trim(),
        priceMinor: Math.round(Number(l.price) * 100),
      })),
    });
  };

  if (submitRef) submitRef.current = submit;

  return (
    <section
      aria-labelledby="quick-seating-title"
      className="space-y-5 rounded-lg border border-border bg-background-surface p-4"
      data-testid="quick-seating"
    >
      <div className="flex items-start gap-3">
        <IconTile icon={Armchair} tone="blue" size="sm" />
        <div>
          <h3 id="quick-seating-title" className="text-brand-ui font-semibold text-text-primary">
            Set up the seats at {venueName}
          </h3>
          <p className="mt-0.5 text-brand-meta text-text-secondary">
            Any size of room. Tell us the seats and the prices; everything else has an answer filled
            in that you can change. You see the room before it is saved.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {askHallName ? (
          <Input
            id="qs-hall"
            label="Hall name"
            hint="What the room is called, for example Main hall or Auditorium."
            value={hallName}
            onChange={(e) => setHallName(e.target.value)}
            error={errs.hall}
          />
        ) : null}
        {rowsShape ? (
          <Select
            id="qs-mode"
            label="Size"
            value={mode}
            onChange={(e) => {
              setMode(e.target.value as 'seats' | 'rows');
              setShown({});
            }}
          >
            <option value="seats">I know how many seats</option>
            <option value="rows">I know the rows and seats per row</option>
          </Select>
        ) : null}
        {mode === 'seats' || !rowsShape ? (
          <Input
            id="qs-seats"
            label="How many seats?"
            hint={
              rowsShape
                ? 'Exactly this many are sold. We work out the rows.'
                : 'The room is drawn at this size. You choose the exact number below.'
            }
            type="number"
            min={1}
            inputMode="numeric"
            value={seats}
            onChange={(e) => setSeats(e.target.value)}
            error={errs.size ?? errs.plan ?? planProblem}
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:col-span-1">
            <Input
              id="qs-rows"
              label="Rows"
              type="number"
              min={1}
              inputMode="numeric"
              value={rows}
              onChange={(e) => setRows(e.target.value)}
              error={errs.size ?? errs.plan ?? planProblem}
            />
            <Input
              id="qs-per-row"
              label="Seats in a row"
              hint="Not counting aisles."
              type="number"
              min={1}
              inputMode="numeric"
              value={perRow}
              onChange={(e) => setPerRow(e.target.value)}
              error={errs.perRow}
            />
          </div>
        )}
      </div>

      <RoomShapePicker
        value={shape}
        onChange={(next) => {
          setShape(next);
          setClosed(new Set());
          setAPrices({});
          setSizeMode(null);
          setShown({});
        }}
        outlines={outlinesQ.data ?? null}
        loading={outlinesQ.isPending}
      />
      {outlinesQ.isError && !rowsShape ? (
        <p role="alert" className="text-brand-meta text-status-error">
          We could not draw the venue shapes. Check the connection and try again.
        </p>
      ) : null}

      {!rowsShape ? (
        outline ? (
          <TemplateSeating
            outline={outline}
            planned={Number(seats) || 0}
            sizeMode={chosenSize?.mode ?? null}
            onSizeMode={setSizeMode}
            prices={tPrices}
            onPrice={(category, value) => setTPrices((prev) => ({ ...prev, [category]: value }))}
            priceErrors={Object.fromEntries(
              templateCategories(outline).map((c) => [c.name, errs[`tprice-${c.name}`]]),
            )}
            areaPrices={aPrices}
            onAreaPrice={(area, patch) =>
              setAPrices((prev) => ({
                ...prev,
                [area]: { ...(prev[area] ?? { price: '', rows: '' }), ...patch },
              }))
            }
            areaPriceErrors={Object.fromEntries(
              outline.sections.map((a) => [a.name, errs[`aprice-${a.name}`]]),
            )}
            areaRowErrors={Object.fromEntries(
              outline.sections.map((a) => [a.name, errs[`arows-${a.name}`]]),
            )}
            currencySymbol={currencySymbol}
            closed={closed}
            onClosed={setClosed}
            chooseAreas={chooseAreas}
          />
        ) : null
      ) : null}
      {errs.areas ? (
        <p role="alert" className="text-brand-meta text-status-error">
          {errs.areas}
        </p>
      ) : null}

      {rowsShape ? (
        <>
          <fieldset className="space-y-2">
            <legend className="text-brand-ui font-medium text-text-primary">
              Prices, from the front of the room to the back
            </legend>
            <p className="text-brand-meta text-text-muted">
              A VIP or premium level is usually the first few rows. Leave Rows empty to share the
              rest out evenly.
            </p>
            <ul className="space-y-3">
              {levels.map((l, i) => {
                const lp = plan?.levels[i];
                return (
                  <li key={i} className="rounded-md border border-border p-3">
                    <div className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_6rem_auto]">
                      <Input
                        id={`qs-name${i}`}
                        label={`Level ${i + 1} name`}
                        value={l.name}
                        onChange={(e) => setLevel(i, { name: e.target.value })}
                        error={errs[`name${i}`]}
                      />
                      <Input
                        id={`qs-price${i}`}
                        label={`Price (${currencySymbol})`}
                        type="number"
                        min={0}
                        step="0.01"
                        inputMode="decimal"
                        value={l.price}
                        onChange={(e) => setLevel(i, { price: e.target.value })}
                        error={errs[`price${i}`]}
                      />
                      <Input
                        id={`qs-rows${i}`}
                        label="Rows"
                        type="number"
                        min={1}
                        inputMode="numeric"
                        placeholder="Auto"
                        value={l.rows}
                        onChange={(e) => setLevel(i, { rows: e.target.value })}
                      />
                      {levels.length > 1 ? (
                        <IconButton
                          className="sm:mt-6"
                          icon={Trash2}
                          label={`Remove ${l.name || `level ${i + 1}`}`}
                          onClick={() => {
                            setLevels((prev) => prev.filter((_x, j) => j !== i));
                            setShown({});
                          }}
                        />
                      ) : (
                        <span />
                      )}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                      <span className="inline-flex items-center gap-2 text-brand-meta text-text-secondary">
                        <span
                          aria-hidden="true"
                          className="h-3 w-3 rounded-sm"
                          style={{ background: LEVEL_COLOURS[i % LEVEL_COLOURS.length] }}
                        />
                        {lp
                          ? `${rowRange(lp.rows.map((r) => r.label))}, ${fmt(lp.seats)} seats`
                          : 'Rows worked out from the size'}
                      </span>
                      {i > 0 ? (
                        <label className="inline-flex items-center gap-2 text-brand-meta text-text-primary">
                          <input
                            id={`qs-balcony${i}`}
                            type="checkbox"
                            checked={l.balcony}
                            onChange={(e) => setLevel(i, { balcony: e.target.checked })}
                            className="h-4 w-4"
                          />
                          Upstairs (balcony)
                        </label>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
            {levels.length < QUICK_LIMITS.levels ? (
              <Button variant="ghost" size="sm" onClick={() => setLevelCount(levels.length + 1)}>
                <Plus aria-hidden="true" className="h-4 w-4" />
                Add a price level
              </Button>
            ) : null}
          </fieldset>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Select
              id="qs-aisles"
              label="Aisles"
              value={aisles}
              onChange={(e) => setAisles(e.target.value)}
            >
              <option value="auto">Worked out for me</option>
              <option value="0">No aisle</option>
              <option value="1">1 aisle</option>
              <option value="2">2 aisles</option>
              <option value="3">3 aisles</option>
            </Select>
            <Select
              id="qs-numbering"
              label="Seat numbers"
              value={numbering}
              onChange={(e) => setNumbering(e.target.value as QuickNumbering)}
            >
              {NUMBERING_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </Select>
          </div>

          {plan ? <RoomPicture plan={plan} levelNames={levels.map((l) => l.name)} /> : null}
        </>
      ) : null}

      {error ? (
        <p role="alert" className="text-brand-meta text-status-error">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button loading={busy} onClick={submit}>
          {submitLabel}
        </Button>
        {onCancel ? (
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Use an existing seat map
          </Button>
        ) : null}
      </div>
      <p className="text-brand-meta text-text-muted">
        Next, the seats open in the designer: add or delete blocks, add or remove seats and rows,
        and mark the seats you choose as wheelchair spaces. Nothing is sold until you publish them.
      </p>
    </section>
  );
}

const KIND_FILL: Record<string, string | null> = { S: null, W: '#111827', C: '#9CA3AF' };

/**
 * The room as it will be built: stage at the top, one square per place, coloured by level.
 * Wheelchair spaces are dark, companion seats grey, and both are named in the caption. A big
 * room is drawn as runs of seats rather than one square each, so typing stays quick.
 */
function RoomPicture({ plan, levelNames }: { plan: QuickSeatingPlan; levelNames: string[] }) {
  const cell = 6;
  const pitch = cell + 2;
  const balconyBreak = 10;
  const width = plan.positions * pitch;
  const stage = 14;
  const breaks = plan.levels.filter((l, i) => i > 0 && l.balcony).length * balconyBreak;
  const height = stage + 8 + plan.rows * pitch + breaks;
  const runs = plan.rows * plan.positions > 4000;
  const rects: JSX.Element[] = [];
  let y = stage + 8;
  for (const lp of plan.levels) {
    if (lp.level > 0 && lp.balcony) y += balconyBreak;
    const colour = LEVEL_COLOURS[lp.level % LEVEL_COLOURS.length];
    for (const row of lp.rows) {
      for (let p = 0; p < row.kinds.length; p++) {
        const k = row.kinds[p];
        if (k === 'G') continue;
        let len = 1;
        if (runs) while (p + len < row.kinds.length && row.kinds[p + len] === k) len++;
        rects.push(
          <rect
            key={`${row.label}-${p}`}
            x={p * pitch}
            y={y}
            width={len * pitch - 2}
            height={cell}
            rx={1.5}
            fill={KIND_FILL[k] ?? colour}
          />,
        );
        p += len - 1;
      }
      y += pitch;
    }
  }
  const summary = planSummary(plan);
  const levelsLine =
    plan.levels.length > 1
      ? plan.levels
          .map(
            (lp) =>
              `${levelNames[lp.level] || `Level ${lp.level + 1}`}${lp.balcony ? ' (balcony)' : ''}: ${rowRange(lp.rows.map((r) => r.label))}`,
          )
          .join('. ') + '.'
      : '';
  return (
    <figure className="space-y-2 rounded-md bg-background-subtle p-3">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="mx-auto block max-h-72 w-full"
        role="img"
        aria-label={`Seat map preview: ${summary} ${levelsLine}`}
      >
        <rect
          x={width * 0.15}
          y={0}
          width={width * 0.7}
          height={stage}
          rx={3}
          className="fill-border"
        />
        <text
          x={width / 2}
          y={stage - 4}
          textAnchor="middle"
          fontSize={9}
          className="fill-text-secondary"
        >
          STAGE
        </text>
        {rects}
      </svg>
      <figcaption className="text-center text-brand-meta text-text-secondary">
        {summary} {levelsLine}
        {plan.wheelchair ? ' Dark squares are wheelchair spaces, grey ones companion seats.' : ''}
      </figcaption>
    </figure>
  );
}
