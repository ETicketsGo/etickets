'use client';

import { useMemo } from 'react';
import { blockGeometry } from '@eticketsgo/web-kit';
import { SEAT_KIND_CODE, categoryKeyAt, type LayoutDocument } from '@eticketsgo/shared-types';
import { arrangementOf, unitWord } from '@/lib/layout-editor-phase2';

/**
 * One block drawn the way buyers will see it: curved or staggered rows, tables, boxes.
 * It uses the same drawing rule as the buyer's seat map (`blockGeometry`), so what the organizer
 * sees here is what a buyer gets. A picture only: seats are still chosen in the grid.
 */
export function BlockPreview({ doc, section: s }: { doc: LayoutDocument; section: number }) {
  const section = doc.sections[s];
  const geometry = useMemo(
    () =>
      section
        ? blockGeometry(
            section.rows.map((r) => ({ positions: r.kinds.length, offsetHalf: r.offsetHalf })),
            { arrangement: arrangementOf(section), curveDeg: section.curveDeg },
          )
        : null,
    [section],
  );
  if (!section || !geometry || geometry.seats.length === 0) return null;
  const colour = (row: number, position: number) =>
    doc.categories.find((c) => c.key === categoryKeyAt(section, section.rows[row], position))
      ?.colorHex ?? '#64748B';
  const isUnits = geometry.units.length > 0;
  const word = unitWord(section);
  const wholeNote = section.soldWhole ? ` Each ${word.toLowerCase()} is sold whole.` : '';
  return (
    <figure className="space-y-1.5" data-testid="block-preview">
      <svg
        viewBox={`0 0 ${geometry.width} ${geometry.height}`}
        role="img"
        aria-label={`${section.name} as buyers will see it`}
        className="mx-auto block max-h-72 w-full"
        preserveAspectRatio="xMidYMid meet"
      >
        {geometry.units.map((u) =>
          u.kind === 'TABLE' ? (
            <circle
              key={`u${u.row}`}
              cx={u.cx}
              cy={u.cy}
              r={u.r}
              className="fill-background-subtle stroke-border"
              strokeWidth={0.08}
            />
          ) : (
            <rect
              key={`u${u.row}`}
              x={u.cx - u.hw}
              y={u.cy - u.hh}
              width={u.hw * 2}
              height={u.hh * 2}
              rx={0.3}
              className="fill-background-subtle stroke-border"
              strokeWidth={0.08}
            />
          ),
        )}
        {geometry.seats.map((seat) => {
          const code = section.rows[seat.row].kinds[seat.position];
          if (code === SEAT_KIND_CODE.GAP) return null;
          const c = colour(seat.row, seat.position);
          return (
            <circle
              key={`${seat.row}-${seat.position}`}
              cx={seat.x}
              cy={seat.y}
              r={0.4}
              fill={c}
              fillOpacity={0.25}
              stroke={c}
              strokeWidth={0.1}
            />
          );
        })}
        {isUnits
          ? geometry.units.map((u) => (
              <text
                key={`t${u.row}`}
                x={u.cx}
                y={u.cy}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={0.7}
                className="fill-text-secondary"
              >
                {section.rows[u.row].label}
              </text>
            ))
          : null}
      </svg>
      <figcaption className="text-center text-brand-meta text-text-muted">
        How buyers see {section.name}.{wholeNote}
      </figcaption>
    </figure>
  );
}
