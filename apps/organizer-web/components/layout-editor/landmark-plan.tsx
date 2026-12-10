'use client';

import { useRef, useState } from 'react';
import {
  Bath,
  ChevronsUp,
  DoorOpen,
  Drama,
  Footprints,
  Landmark as LandmarkIcon,
  LogOut,
  Plus,
  Square,
  Trash2,
  Wine,
} from 'lucide-react';
import { Button, Card, Input, Select, fitLandmarkLabel } from '@eticketsgo/web-kit';
import type { LandmarkKind, LayoutDocument } from '@eticketsgo/shared-types';
import {
  LANDMARK_CHOICES,
  LANDMARK_LABEL,
  LANDMARK_MAX,
  addLandmark,
  landmarkRect,
  removeLandmark,
  updateLandmark,
} from '@/lib/layout-editor-phase2';
import { CANVAS } from '@/lib/block-geometry';

const ICONS: Record<LandmarkKind, typeof Square> = {
  ENTRANCE: DoorOpen,
  EXIT: LogOut,
  WALKWAY: Footprints,
  STAIRS: ChevronsUp,
  STAGE: Drama,
  BAR: Wine,
  TOILETS: Bath,
  OTHER: Square,
};

/**
 * Entrances, exits, walkways and the stage, placed on the plan so buyers can find their way.
 * Each is a rectangle in the same 1000 by 1000 space as the blocks, drawn with an icon and a
 * name, and never counted as seats. Drag a rectangle on the plan to move it, or type its place.
 */
export function LandmarkPlan({
  doc,
  focal,
  editable,
  onChange,
}: {
  doc: LayoutDocument;
  focal: { label: string; shape: [number, number][] | null } | null;
  editable: boolean;
  onChange: (next: LayoutDocument) => void;
}) {
  const landmarks = doc.landmarks ?? [];
  const svg = useRef<SVGSVGElement>(null);
  /** A landmark being dragged: where the pointer started, and how far it has moved since. */
  const [drag, setDrag] = useState<{
    index: number;
    x: number;
    y: number;
    dx: number;
    dy: number;
  } | null>(null);
  const [adding, setAdding] = useState<LandmarkKind>('ENTRANCE');

  /** The pointer's place on the plan, in plan units. */
  const at = (e: React.PointerEvent) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box) return [0, 0] as const;
    return [
      ((e.clientX - box.left) / box.width) * CANVAS,
      ((e.clientY - box.top) / box.height) * CANVAS,
    ] as const;
  };

  /** One undo step per drag, not one per pixel. */
  const endDrag = () => {
    if (!drag) return;
    const l = landmarks[drag.index];
    setDrag(null);
    if (!l || (Math.abs(drag.dx) < 1 && Math.abs(drag.dy) < 1)) return;
    const r = landmarkRect(l);
    onChange(updateLandmark(doc, drag.index, { x: r.x + drag.dx, y: r.y + drag.dy }));
  };

  return (
    <Card
      title="Landmarks"
      padding="sm"
      action={
        editable ? (
          <div className="flex flex-wrap items-end justify-end gap-2">
            <Select
              id="landmark-kind-new"
              label="What to add"
              value={adding}
              onChange={(e) => setAdding(e.target.value as LandmarkKind)}
            >
              {LANDMARK_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </Select>
            <Button
              size="sm"
              variant="secondary"
              icon={Plus}
              disabled={landmarks.length >= LANDMARK_MAX}
              onClick={() => onChange(addLandmark(doc, adding))}
              data-testid="add-landmark"
            >
              Add {LANDMARK_LABEL[adding].toLowerCase()}
            </Button>
          </div>
        ) : undefined
      }
    >
      <p className="mb-3 text-brand-meta text-text-secondary">
        Show buyers where the doors, exits, walkways and stage are. They are drawn on the plan and
        are never seats.
        {editable ? ' Drag one to move it.' : ''}
      </p>
      <div className="grid grid-cols-1 gap-4">
        <svg
          ref={svg}
          viewBox={`0 0 ${CANVAS} ${CANVAS}`}
          role="img"
          aria-label="Plan with landmarks"
          data-testid="landmark-plan"
          className="aspect-square w-full max-w-sm touch-none rounded-md border border-border bg-background-subtle"
          onPointerMove={(e) => {
            if (!drag) return;
            const [x, y] = at(e);
            setDrag({ ...drag, dx: x - drag.x, dy: y - drag.y });
          }}
          onPointerUp={endDrag}
          onPointerCancel={() => setDrag(null)}
        >
          {focal?.shape && focal.shape.length >= 3 ? (
            <g>
              <polygon
                points={focal.shape.map((p) => p.join(',')).join(' ')}
                className="fill-background-surface stroke-border-input"
                strokeWidth={3}
              />
              <text
                x={focal.shape.reduce((n, p) => n + p[0], 0) / focal.shape.length}
                y={focal.shape.reduce((n, p) => n + p[1], 0) / focal.shape.length}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={28}
                className="fill-text-muted"
              >
                {focal.label}
              </text>
            </g>
          ) : null}
          {doc.sections.map((s, i) =>
            s.shape && s.shape.length >= 3 ? (
              <polygon
                key={`s${i}`}
                points={s.shape.map((p) => p.join(',')).join(' ')}
                fill={doc.categories.find((c) => c.key === s.categoryKey)?.colorHex ?? '#64748B'}
                fillOpacity={0.2}
                className="stroke-border-input"
                strokeWidth={2}
              />
            ) : null,
          )}
          {landmarks.map((l, i) => {
            const base = landmarkRect(l);
            const moving = drag?.index === i ? drag : null;
            const r = {
              ...base,
              x: Math.max(0, Math.min(CANVAS - base.w, base.x + (moving?.dx ?? 0))),
              y: Math.max(0, Math.min(CANVAS - base.h, base.y + (moving?.dy ?? 0))),
            };
            const Icon = ICONS[l.kind];
            const icon = Math.min(48, r.w - 4, r.h - 4);
            // The name shrinks to fit the rectangle, then loses its icon: never cut at the edge.
            const fit = fitLandmarkLabel({
              label: l.label,
              w: r.w,
              h: r.h,
              icon: Math.max(0, icon),
              gap: 6,
              fontMax: Math.max(34, Math.min(44, r.h * 0.6)),
              fontMin: 20,
              pad: 6,
            });
            return (
              <g
                key={i}
                data-testid={`landmark-${l.label}`}
                className={editable ? 'cursor-move' : undefined}
                onPointerDown={(e) => {
                  if (!editable) return;
                  (e.target as Element).setPointerCapture?.(e.pointerId);
                  const [x, y] = at(e);
                  setDrag({ index: i, x, y, dx: 0, dy: 0 });
                }}
              >
                <rect
                  x={r.x}
                  y={r.y}
                  width={r.w}
                  height={r.h}
                  rx={6}
                  className="fill-tint-primary stroke-action-primary"
                  strokeWidth={3}
                />
                {fit.showIcon && icon >= 16 ? (
                  <Icon
                    x={r.x + 6}
                    y={r.y + r.h / 2 - icon / 2}
                    width={icon}
                    height={icon}
                    aria-hidden
                    className="text-text-primary"
                  />
                ) : null}
                {fit.showText ? (
                  <text
                    x={r.x + (fit.showIcon ? icon + 12 : 6)}
                    y={r.y + r.h / 2}
                    dominantBaseline="central"
                    fontSize={fit.font}
                    className="fill-text-primary"
                    style={{ pointerEvents: 'none' }}
                  >
                    {l.label}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>

        <ul className="space-y-3" data-testid="landmark-list">
          {landmarks.length === 0 ? (
            <li className="text-brand-ui text-text-secondary">
              No landmarks yet. {editable ? 'Choose one above and press Add.' : ''}
            </li>
          ) : null}
          {landmarks.map((l, i) => {
            const r = landmarkRect(l);
            const Icon = ICONS[l.kind] ?? LandmarkIcon;
            return (
              <li key={i} className="space-y-2 rounded-md border border-border p-2.5">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
                  <Input
                    id={`landmark-name-${i}`}
                    label="Name"
                    value={l.label}
                    disabled={!editable}
                    maxLength={40}
                    onChange={(e) => onChange(updateLandmark(doc, i, { label: e.target.value }))}
                  />
                  <Select
                    id={`landmark-kind-${i}`}
                    label="Kind"
                    value={l.kind}
                    disabled={!editable}
                    onChange={(e) =>
                      onChange(updateLandmark(doc, i, { kind: e.target.value as LandmarkKind }))
                    }
                  >
                    {LANDMARK_CHOICES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </Select>
                  {editable ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={Trash2}
                      onClick={() => onChange(removeLandmark(doc, i))}
                    >
                      Remove<span className="sr-only"> {l.label}</span>
                    </Button>
                  ) : (
                    <Icon className="h-5 w-5" aria-hidden />
                  )}
                </div>
                {editable ? (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {(
                      [
                        ['x', 'Left', r.x],
                        ['y', 'Top', r.y],
                        ['w', 'Width', r.w],
                        ['h', 'Height', r.h],
                      ] as const
                    ).map(([key, label, value]) => (
                      <Input
                        id={`landmark-${key}-${i}`}
                        label={label}
                        type="number"
                        min={0}
                        max={CANVAS}
                        defaultValue={String(value)}
                        key={`${key}-${value}`}
                        // Applied when the person leaves the box, so typing 200 is not cut to 10.
                        onBlur={(e) => {
                          const n = Number(e.target.value);
                          if (Number.isFinite(n) && n !== value)
                            onChange(updateLandmark(doc, i, { [key]: n }));
                        }}
                      />
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </Card>
  );
}
