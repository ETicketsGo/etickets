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

/**
 * The landmarks, as SVG for the venue map. `pxPerUnit` is how many screen pixels one map unit is
 * now, so the name and icon stay readable at any zoom.
 *
 * What is written depends on the room the outline gives it: icon and name side by side when both
 * fit, the icon alone when only that fits, and nothing when even that would spill out (the
 * outline still has its tooltip and the key). A name is never abbreviated: "ME" for the main
 * entrance helps nobody.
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
        const w = Math.max(...xs) - Math.min(...xs);
        const h = Math.max(...ys) - Math.min(...ys);
        const [mx, my] = centroid(landmark.shape);
        const cx = landmark.labelX ?? mx;
        const cy = landmark.labelY ?? my;
        const textW = textWidth(landmark.label, font);
        const both = icon + gap + textW <= w * 0.92 && icon * 1.1 <= h;
        const iconOnly = !both && icon * 1.1 <= Math.min(w, h);
        const total = both ? icon + gap + textW : icon;
        const left = cx - total / 2;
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
            {both || iconOnly ? (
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
            {both ? (
              <text
                x={left + icon + gap}
                y={cy}
                dominantBaseline="central"
                fill={colour}
                fontSize={font}
                fontWeight={600}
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
