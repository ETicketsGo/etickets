import { normaliseFocalPoint, type FocalPoint } from '@eticketsgo/web-kit';

/**
 * Whether moving the focus point to `next` is a change worth saving.
 *
 * Both are rounded the way the API stores them, so a click a hair away from the saved spot,
 * or "Reset to the middle" on a picture already centred, is not a save. Each save cuts every
 * copy of the picture again and adds a line to the event's history, so a save that changes
 * nothing costs the organizer a wait and costs the history its meaning.
 */
export function focalPointChanged(saved: FocalPoint, next: FocalPoint): boolean {
  const a = normaliseFocalPoint(saved.x, saved.y);
  const b = normaliseFocalPoint(next.x, next.y);
  return a.x !== b.x || a.y !== b.y;
}
