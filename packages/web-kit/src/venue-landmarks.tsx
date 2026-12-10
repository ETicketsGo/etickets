import type { VenueLandmark, VenueLandmarkKind, VenuePoint } from './api';
import { textWidth } from './venue-map-labels';

/**
 * Landmarks on the venue plan: entrances, exits, walkways, stairs, the bar, the toilets.
 *
 * They are there to find your way, so they are drawn quietly: an outlined shape with a small
 * icon and a name, under the blocks so a block's own name is never covered, and never a button.
 * Entrances and exits are the one thing drawn in a colour of their own, because they are the
 * landmarks people look for.
 */

export const LANDMARK_KIND_NAMES_EN: Record<VenueLandmarkKind, string> = {
  ENTRANCE: 'Entrance',
  EXIT: 'Exit',
  WALKWAY: 'Walkway',
  STAIRS: 'Stairs',
  STAGE: 'Stage',
  BAR: 'Bar',
  TOILETS: 'Toilets',
  OTHER: 'Other',
};

/** Slate for ordinary landmarks, teal for the ways in and out. Both read on a light plan. */
const QUIET = '#475569';
const WAY = '#0F766E';
const colourOf = (kind: VenueLandmarkKind) =>
  kind === 'ENTRANCE' || kind === 'EXIT' ? WAY : QUIET;

/** Icon paths on a 24-unit square, stroked, no fill. */
const ICONS: Record<VenueLandmarkKind, string> = {
  ENTRANCE: 'M3 12h12M10 6l6 6-6 6M20 4v16',
  EXIT: 'M21 12H9M14 6l-6 6 6 6M4 4v16',
  WALKWAY: 'M4 12h16M15 7l5 5-5 5',
  STAIRS: 'M4 19h5v-5h5V9h6',
  STAGE: 'M3 9h18v4H3zM7 13v6M17 13v6',
  BAR: 'M5 5h14l-7 8zM12 13v6M8 19h8',
  TOILETS: 'M12 4v16M8 4h-1v6h2V4zM15 4h2l1 6h-4zM16 10v10',
  OTHER: 'M12 12m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
};

const toPoints = (shape: VenuePoint[]) => shape.map(([x, y]) => `${x},${y}`).join(' ');

const centroid = (shape: VenuePoint[]): VenuePoint => {
  const sum = shape.reduce<[number, number]>((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
  return [sum[0] / shape.length, sum[1] / shape.length];
};

/** A landmark can be drawn only if it has an outline. */
export const drawableLandmarks = (landmarks: VenueLandmark[] | undefined): VenueLandmark[] =>
  (landmarks ?? []).filter((l) => Array.isArray(l.shape) && l.shape.length >= 3);

/** One small icon, for the map and the key. */
export function LandmarkIcon({ kind, size = 14 }: { kind: VenueLandmarkKind; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={colourOf(kind)}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[kind]} />
    </svg>
  );
}

/** What fits inside a landmark's outline: its icon, its name, and how large the name is. */
export interface LandmarkLabelFit {
  showIcon: boolean;
  showText: boolean;
  font: number;
  /** Width of what is written (icon, gap and name as shown). */
  total: number;
}

/**
 * Chooses what to write inside a landmark of `w` by `h`, in the same units as the sizes given.
 *
 * The name shrinks (down to `fontMin`) before it is given up, and the icon is given up before
 * the name: "Walkway" in a narrow walkway is still a name; an icon beside it is not worth the
 * room. A name is never abbreviated and never spills outside the outline, so a label at the edge
 * of a plan is never cut off by the drawing's own bounds. Pure, so both the buyer's plan and the
 * organizer's designer share it and it is tested without a browser.
 */
export function fitLandmarkLabel(o: {
  label: string;
  w: number;
  h: number;
  icon: number;
  gap: number;
  fontMax: number;
  fontMin: number;
  /** Room left clear inside the outline on each side. */
  pad?: number;
}): LandmarkLabelFit {
  const pad = o.pad ?? o.gap;
  const usable = o.w - 2 * pad;
  const perUnit = textWidth(o.label, 1) || 1;
  const maxByHeight = o.h * 0.8;
  const none: LandmarkLabelFit = { showIcon: false, showText: false, font: 0, total: 0 };
  const iconFits = o.icon * 1.1 <= o.h && o.icon <= usable;
  const withIcon = Math.min(o.fontMax, maxByHeight, (usable - o.icon - o.gap) / perUnit);
  if (iconFits && withIcon >= o.fontMin) {
    return {
      showIcon: true,
      showText: true,
      font: withIcon,
      total: o.icon + o.gap + textWidth(o.label, withIcon),
    };
  }
  const alone = Math.min(o.fontMax, maxByHeight, usable / perUnit);
  if (alone >= o.fontMin) {
    return { showIcon: false, showText: true, font: alone, total: textWidth(o.label, alone) };
  }
  if (iconFits) return { showIcon: true, showText: false, font: 0, total: o.icon };
  return none;
}

/**
 * The landmarks, as SVG for the venue map. `pxPerUnit` is how many screen pixels one map unit is
 * now, so the name and icon stay readable at any zoom.
 *
 * What is written depends on the room the outline gives it (see `fitLandmarkLabel`), and it is
 * kept inside the outline even when the label point sits near an edge.
 */
export function LandmarkLayer({
  landmarks,
  pxPerUnit,
}: {
  landmarks: VenueLandmark[];
  pxPerUnit: number;
}) {
  const icon = 14 / pxPerUnit;
  const font = 11 / pxPerUnit;
  const gap = 4 / pxPerUnit;
  return (
    <g data-testid="venue-landmarks" pointerEvents="none">
      {landmarks.map((landmark, i) => {
        const colour = colourOf(landmark.kind);
        const xs = landmark.shape.map((p) => p[0]);
        const ys = landmark.shape.map((p) => p[1]);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const w = maxX - minX;
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const h = maxY - minY;
        const [mx, my] = centroid(landmark.shape);
        const cx = landmark.labelX ?? mx;
        const labelY = landmark.labelY ?? my;
        const fit = fitLandmarkLabel({
          label: landmark.label,
          w,
          h,
          icon,
          gap,
          fontMax: font,
          fontMin: font * 0.8,
        });
        // Centred on the label point, then pulled back inside the outline's width.
        const pad = Math.min(gap, w / 10);
        const left = Math.max(minX + pad, Math.min(cx - fit.total / 2, maxX - pad - fit.total));
        // And in its height: the text is centred on `cy`, so half its size must stay inside.
        const half = Math.max(icon, fit.font) / 2;
        const cy = Math.max(minY + half, Math.min(labelY, maxY - half));
        return (
          <g key={`${landmark.kind}-${i}`} data-landmark={landmark.kind}>
            <title>{landmark.label}</title>
            <polygon
              points={toPoints(landmark.shape)}
              fill={colour}
              fillOpacity={0.08}
              stroke={colour}
              strokeOpacity={0.7}
              strokeWidth={1.5}
              strokeDasharray="6 4"
              vectorEffect="non-scaling-stroke"
            />
            {fit.showIcon ? (
              <svg
                x={left}
                y={cy - icon / 2}
                width={icon}
                height={icon}
                viewBox="0 0 24 24"
                fill="none"
                stroke={colour}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={ICONS[landmark.kind]} />
              </svg>
            ) : null}
            {fit.showText ? (
              <text
                x={left + (fit.showIcon ? icon + gap : 0)}
                y={cy}
                dominantBaseline="central"
                fill={colour}
                fontSize={fit.font}
                fontWeight={600}
                data-landmark-label={landmark.label}
              >
                {landmark.label}
              </text>
            ) : null}
          </g>
        );
      })}
    </g>
  );
}

/** The key: one entry for each kind of landmark on the plan, and none for kinds that are absent. */
export function LandmarkKey({
  landmarks,
  names,
}: {
  landmarks: VenueLandmark[];
  names?: Partial<Record<VenueLandmarkKind, string>>;
}) {
  const kinds = [...new Set(landmarks.map((l) => l.kind))];
  return (
    <>
      {kinds.map((kind) => (
        <span key={kind} className="flex items-center gap-1.5" data-landmark-key={kind}>
          <LandmarkIcon kind={kind} />
          {names?.[kind] ?? LANDMARK_KIND_NAMES_EN[kind]}
        </span>
      ))}
    </>
  );
}
