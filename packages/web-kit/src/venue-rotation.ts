import type { VenueFocalPoint, VenueLandmark, VenuePoint, VenueSectionSummary } from './api';
import { MAP_CANVAS } from './venue-map-view';

/**
 * Turning the venue plan, a quarter turn at a time, for a buyer who wants to see the room from
 * another side.
 *
 * The plan is turned by moving its outlines (about the middle of the 0-1000 canvas, which a quarter
 * turn maps onto itself), not by tilting the picture. So every block is still the same element
 * with the same id, a tap or a key press lands on the block it shows, and every name is written
 * upright where its block now is. Nothing about a block, a seat or a price changes.
 */

/** A point turned `turns` quarter turns clockwise about the middle of the canvas. */
export function rotatePoint([x, y]: VenuePoint, turns: number): VenuePoint {
  const q = ((Math.round(turns) % 4) + 4) % 4;
  const m = MAP_CANVAS;
  if (q === 1) return [m - y, x];
  if (q === 2) return [m - x, m - y];
  if (q === 3) return [y, m - x];
  return [x, y];
}

const turnShape = (shape: VenuePoint[] | null, turns: number) =>
  shape ? shape.map((p) => rotatePoint(p, turns)) : shape;

function turnLabelAt<T extends { labelX: number | null; labelY: number | null }>(
  item: T,
  turns: number,
): { labelX: number | null; labelY: number | null } {
  if (item.labelX === null || item.labelY === null) return { labelX: null, labelY: null };
  const [labelX, labelY] = rotatePoint([item.labelX, item.labelY], turns);
  return { labelX, labelY };
}

/** The stage, the blocks and the landmarks, all turned together. A zero turn returns them as given. */
export function rotateVenue(
  venue: {
    focal: VenueFocalPoint;
    sections: VenueSectionSummary[];
    landmarks?: VenueLandmark[];
  },
  turns: number,
): {
  focal: VenueFocalPoint;
  sections: VenueSectionSummary[];
  landmarks?: VenueLandmark[];
} {
  if (((Math.round(turns) % 4) + 4) % 4 === 0) return venue;
  return {
    focal: { ...venue.focal, shape: turnShape(venue.focal.shape, turns) },
    sections: venue.sections.map((s) => ({
      ...s,
      shape: turnShape(s.shape, turns),
      ...turnLabelAt(s, turns),
    })),
    landmarks: venue.landmarks?.map((l) => ({
      ...l,
      shape: turnShape(l.shape, turns) as VenuePoint[],
      ...turnLabelAt(l, turns),
    })),
  };
}
