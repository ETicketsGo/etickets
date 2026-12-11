'use client';

import { useRef, type KeyboardEvent } from 'react';
import type { LayoutTemplateOutline } from '@eticketsgo/web-kit';
import { Skeleton } from '@eticketsgo/web-kit';
import { templateSizeNote } from '@/lib/layout-gallery';
import { EVENT_ROOM_SHAPES, ROWS_SHAPE, type RoomShape } from '@/lib/room-shape';
import { LayoutThumbnail } from '../layout-thumbnail';

/**
 * "What shape is the room?" - the first question of the seat setup. One card per shape, each
 * drawn from the API's own template at the organizer's seat count, so the picture is the room
 * that will be built and the number on the card is the number it sells.
 */
export function RoomShapePicker({
  value,
  onChange,
  outlines,
  loading,
}: {
  value: RoomShape;
  onChange: (shape: RoomShape) => void;
  /** Every template sized to the seat count; null while loading or when it failed. */
  outlines: LayoutTemplateOutline[] | null;
  loading: boolean;
}) {
  const group = useRef<HTMLDivElement>(null);
  const order: RoomShape[] = ['ROWS', ...EVENT_ROOM_SHAPES];
  /* The radio pattern: one Tab stop for the group, arrow keys move and choose. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const edge = e.key === 'Home' ? 0 : e.key === 'End' ? order.length - 1 : null;
    if (step === undefined && edge === null) return;
    e.preventDefault();
    const i = order.indexOf(value);
    const next = order[edge ?? (i + (step ?? 0) + order.length) % order.length];
    onChange(next);
    group.current?.querySelector<HTMLButtonElement>(`[data-testid="room-shape-${next}"]`)?.focus();
  };
  const card = (
    shape: RoomShape,
    label: string,
    sentence: string,
    outline: LayoutTemplateOutline | null,
  ) => {
    const on = value === shape;
    const size = outline ? templateSizeNote(outline) : null;
    return (
      <button
        key={shape}
        type="button"
        role="radio"
        aria-checked={on}
        tabIndex={on ? 0 : -1}
        data-testid={`room-shape-${shape}`}
        onClick={() => onChange(shape)}
        className={`flex h-full flex-col gap-1.5 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
          on
            ? 'border-action-primary bg-tint-primary ring-1 ring-action-primary'
            : 'border-border hover:bg-background-subtle'
        }`}
      >
        {shape === 'ROWS' ? (
          <RowsThumbnail />
        ) : loading ? (
          <Skeleton className="h-28 w-full" />
        ) : (
          <LayoutThumbnail decorative outline={outline} label={label} />
        )}
        <span className="text-brand-ui font-semibold text-text-primary">{label}</span>
        <span
          className={`text-brand-meta leading-snug ${on ? 'text-text-primary' : 'text-text-muted'}`}
        >
          {sentence}
        </span>
        {size ? (
          <span
            className={`mt-auto text-brand-meta tabular-nums ${on ? 'text-text-primary' : 'text-text-secondary'}`}
          >
            {size.warning ?? size.capacity}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <fieldset>
      <legend className="text-brand-ui font-medium text-text-primary">
        What shape is the room?
      </legend>
      <p className="mt-0.5 text-brand-meta text-text-muted">
        Pick the one closest to your venue. You can choose which areas to sell next, and change
        anything later in the full designer.
      </p>
      <div
        ref={group}
        role="radiogroup"
        aria-label="Shape of the room"
        onKeyDown={onKeyDown}
        className="mt-2 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-3"
        data-testid="room-shapes"
      >
        {card('ROWS', ROWS_SHAPE.label, ROWS_SHAPE.sentence, null)}
        {EVENT_ROOM_SHAPES.map((key) => {
          const outline = outlines?.find((o) => o.key === key) ?? null;
          return card(key, outline?.label ?? key, outline?.description ?? '', outline);
        })}
      </div>
    </fieldset>
  );
}

/** Rows facing a stage, drawn the way the other cards are: stage at the top, a block of rows. */
function RowsThumbnail() {
  const rows = Array.from({ length: 7 }, (_, r) => r);
  const cols = Array.from({ length: 12 }, (_, c) => c);
  return (
    <svg
      viewBox="0 0 1000 1000"
      aria-hidden="true"
      focusable="false"
      className="h-28 w-full rounded-md border border-border bg-background-subtle"
    >
      <rect x={250} y={80} width={500} height={90} rx={12} className="fill-text-primary/80" />
      {rows.map((r) =>
        cols.map((c) => (
          <rect
            key={`${r}-${c}`}
            x={130 + c * 62 + (c >= 6 ? 40 : 0)}
            y={260 + r * 95}
            width={46}
            height={60}
            rx={8}
            fill="#7C3AED"
            fillOpacity={0.7}
          />
        )),
      )}
    </svg>
  );
}
