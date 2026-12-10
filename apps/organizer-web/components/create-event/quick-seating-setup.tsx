'use client';

import { useMemo, useState } from 'react';
import { Armchair, Plus, Trash2 } from 'lucide-react';
import { Button, IconButton, IconTile, Input } from '@eticketsgo/web-kit';
import {
  LEVEL_COLOURS,
  QUICK_MAX_LEVELS,
  planQuickSeating,
  rowRange,
  suggestedLevelNames,
  type QuickLevelInput,
  type QuickSeatingPlan,
} from '@/lib/quick-seating';

/**
 * Numbered seats for this venue, set up without leaving the event wizard.
 *
 * Three answers - what the hall is called, how many seats, and the price levels front to back -
 * and a picture of the room that follows them as they are typed. One button saves the venue (if
 * it is new), adds the hall and publishes its seat map; the wizard then seats every date in it.
 * See `lib/quick-seating.ts` for why it is built this way.
 */

interface LevelDraft {
  name: string;
  price: string;
}

export interface QuickSeatingSubmit {
  hallName: string;
  plan: QuickSeatingPlan;
  levels: QuickLevelInput[];
}

export function QuickSeatingSetup({
  venueName,
  defaultSeats,
  currencySymbol,
  busy,
  error,
  onCreate,
  onCancel,
}: {
  venueName: string;
  defaultSeats: number | null;
  currencySymbol: string;
  busy: boolean;
  error: string | null;
  onCreate: (input: QuickSeatingSubmit) => void;
  /** Shown only when the venue already has seat maps to go back to. */
  onCancel?: () => void;
}) {
  const [hallName, setHallName] = useState('Main hall');
  const [seats, setSeats] = useState(defaultSeats && defaultSeats > 0 ? String(defaultSeats) : '');
  const [levels, setLevels] = useState<LevelDraft[]>([{ name: 'Standard', price: '' }]);
  const [shown, setShown] = useState<Record<string, string>>({});

  const seatCount = Number(seats);
  const result = useMemo(
    () => (seats.trim() ? planQuickSeating(seatCount, levels.length) : null),
    [seats, seatCount, levels.length],
  );
  const plan = result?.ok ? result.plan : null;

  /* Adding or removing a level renames the levels only while they still carry our names. */
  const setLevelCount = (count: number) => {
    const ours = suggestedLevelNames(levels.length);
    const next = suggestedLevelNames(count);
    setLevels((prev) => {
      const kept = prev
        .slice(0, count)
        .map((l, i) => (l.name === ours[i] ? { ...l, name: next[i] } : l));
      while (kept.length < count) kept.push({ name: next[kept.length], price: '' });
      return kept;
    });
  };

  const problems = (): Record<string, string> => {
    const p: Record<string, string> = {};
    if (!hallName.trim()) p.hall = 'Give the hall a name, for example Main hall.';
    else if (hallName.trim().length > 80) p.hall = 'Keep the hall name to 80 characters.';
    if (!seats.trim()) p.seats = 'How many seats are there?';
    else if (result && !result.ok) p.seats = result.problem;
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

  const submit = () => {
    const p = problems();
    setShown(p);
    if (Object.keys(p).length > 0 || !plan) return;
    onCreate({
      hallName: hallName.trim(),
      plan,
      levels: levels.map((l) => ({
        name: l.name.trim(),
        priceMinor: Math.round(Number(l.price) * 100),
      })),
    });
  };

  return (
    <section
      aria-labelledby="quick-seating-title"
      className="space-y-4 rounded-lg border border-border bg-background-surface p-4"
      data-testid="quick-seating"
    >
      <div className="flex items-start gap-3">
        <IconTile icon={Armchair} tone="blue" size="sm" />
        <div>
          <h3 id="quick-seating-title" className="text-brand-ui font-semibold text-text-primary">
            Set up the seats at {venueName}
          </h3>
          <p className="mt-0.5 text-brand-meta text-text-secondary">
            Tell us how many seats and what they cost. We lay out the rows and you can see the room
            before it is saved.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="qs-hall"
          label="Hall name"
          hint="What the room is called, for example Main hall or Auditorium."
          value={hallName}
          onChange={(e) => setHallName(e.target.value)}
          error={shown.hall}
        />
        <Input
          id="qs-seats"
          label="How many seats?"
          type="number"
          min={1}
          inputMode="numeric"
          value={seats}
          onChange={(e) => setSeats(e.target.value)}
          error={shown.seats ?? (result && !result.ok ? result.problem : undefined)}
        />
      </div>

      <fieldset className="space-y-2">
        <legend className="text-brand-ui font-medium text-text-primary">
          Prices, from the front of the room to the back
        </legend>
        <ul className="space-y-2">
          {levels.map((l, i) => {
            const lp = plan?.levels[i];
            return (
              <li
                key={i}
                className="grid grid-cols-[auto_minmax(0,1fr)_7rem_auto] items-start gap-2"
              >
                <span
                  aria-hidden="true"
                  className="mt-3 h-3 w-3 rounded-sm"
                  style={{ background: LEVEL_COLOURS[i % LEVEL_COLOURS.length] }}
                />
                <Input
                  id={`qs-name${i}`}
                  label={`Level ${i + 1} name`}
                  value={l.name}
                  onChange={(e) =>
                    setLevels((prev) =>
                      prev.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)),
                    )
                  }
                  error={shown[`name${i}`]}
                  hint={
                    lp ? `${rowRange(lp.rowLabels)}, ${lp.seats.toLocaleString()} seats` : undefined
                  }
                />
                <Input
                  id={`qs-price${i}`}
                  label={`Price (${currencySymbol})`}
                  type="number"
                  min={0}
                  step="0.01"
                  inputMode="decimal"
                  value={l.price}
                  onChange={(e) =>
                    setLevels((prev) =>
                      prev.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)),
                    )
                  }
                  error={shown[`price${i}`]}
                />
                {levels.length > 1 ? (
                  <IconButton
                    className="mt-6"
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
              </li>
            );
          })}
        </ul>
        {levels.length < QUICK_MAX_LEVELS ? (
          <Button variant="ghost" size="sm" onClick={() => setLevelCount(levels.length + 1)}>
            <Plus aria-hidden="true" className="h-4 w-4" />
            Add a price level
          </Button>
        ) : null}
      </fieldset>

      {plan ? <RoomPicture plan={plan} levelNames={levels.map((l) => l.name)} /> : null}

      {error ? (
        <p role="alert" className="text-brand-meta text-status-error">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button loading={busy} onClick={submit}>
          Create seating
        </Button>
        {onCancel ? (
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Use an existing seat map
          </Button>
        ) : null}
        <p className="text-brand-meta text-text-muted">
          Wheelchair spaces, balconies and other shapes can be added later in Venues &amp; seating.
        </p>
      </div>
    </section>
  );
}

/** The room as it will be built: stage at the top, one square per seat, coloured by level. */
function RoomPicture({ plan, levelNames }: { plan: QuickSeatingPlan; levelNames: string[] }) {
  const cell = 6;
  const gapX = 2;
  const width = plan.positions * (cell + gapX);
  const stage = 14;
  const height = stage + 8 + plan.rows * (cell + gapX);
  const lastRowIndex = plan.rows - 1;
  const rects: JSX.Element[] = [];
  let rowIndex = 0;
  for (const lp of plan.levels) {
    for (let r = 0; r < lp.rowLabels.length; r++, rowIndex++) {
      for (let p = 1; p <= plan.positions; p++) {
        if (p === plan.aisle) continue;
        if (rowIndex === lastRowIndex && plan.lastRowGaps.includes(p)) continue;
        rects.push(
          <rect
            key={`${rowIndex}-${p}`}
            x={(p - 1) * (cell + gapX)}
            y={stage + 8 + rowIndex * (cell + gapX)}
            width={cell}
            height={cell}
            rx={1.5}
            fill={LEVEL_COLOURS[lp.level % LEVEL_COLOURS.length]}
          />,
        );
      }
    }
  }
  const summary = `${plan.rows} rows of ${plan.seatsPerRow}${plan.aisle ? ' with an aisle down the middle' : ''}, ${plan.seats.toLocaleString()} seats.`;
  return (
    <figure className="space-y-2 rounded-md bg-background-subtle p-3">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="mx-auto block max-h-64 w-full"
        role="img"
        aria-label={`Seat map preview: ${summary}`}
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
        {summary}{' '}
        {plan.levels.length > 1
          ? plan.levels
              .map(
                (lp) =>
                  `${levelNames[lp.level] || `Level ${lp.level + 1}`}: ${rowRange(lp.rowLabels)}`,
              )
              .join('. ') + '.'
          : null}
      </figcaption>
    </figure>
  );
}
