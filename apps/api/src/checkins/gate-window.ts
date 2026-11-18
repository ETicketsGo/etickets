/**
 * Which shows the Check-in screen lists, and what it says about each.
 *
 * ── WHAT CHANGED AND WHY ───────────────────────────────────────────────────────────
 * The list used to run from six hours ago to eighteen hours ahead. An organizer preparing the
 * night before - checking the right show is there, briefing door staff, testing a phone - found
 * an empty screen that said "Shows appear here on the day they run" (raised in the QA
 * organizer demonstrations, November 2026). So a show now appears 24 hours before it starts, and stays until its END plus a
 * grace period, so a long show and the stragglers after it are still on the list.
 *
 * ── LISTED IS NOT THE SAME AS "SCANNING OPENS" ─────────────────────────────────────
 * This decides what the screen LISTS. It does not open or close scanning: the scan rules
 * (QR signature, wrong show, already used, cancelled or refunded booking, staff membership) are
 * unchanged, and they have never held a ticket back by the clock. The screen says where a show
 * stands - starts in 20 hours, on now, ended - so nobody reads "listed" as "doors are open".
 */

/**
 * The events whose shows the Check-in screen lists: ones people hold valid tickets for.
 *
 * PUBLISHED and SOLD_OUT are on sale or full; PAUSED has stopped SELLING but the tickets already
 * sold stay valid, so its door still opens; COMPLETED is set after the run and its last show can
 * still be inside the grace period. A DRAFT or UNDER_REVIEW event was never on sale, a CANCELLED
 * one admits nobody, and an ARCHIVED one is put away - none of them belongs at a door.
 * This narrows the LIST only; the scan rules decide every ticket as before.
 */
export const GATE_EVENT_STATUSES = ['PUBLISHED', 'SOLD_OUT', 'PAUSED', 'COMPLETED'] as const;

/** How far ahead of its start a show is listed. */
export const GATE_LEAD_HOURS = 24;
/** How long after its end a show stays listed, unless the deployment says otherwise. */
export const DEFAULT_GATE_GRACE_HOURS = 6;
/** The longest grace a deployment may set: a day after the end is already yesterday's show. */
export const MAX_GATE_GRACE_HOURS = 24;

const HOUR = 60 * 60 * 1000;

/** `CHECKIN_GATE_GRACE_HOURS`, read safely: anything unusable is the default. */
export function gateGraceHours(raw: string | number | undefined | null): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_GATE_GRACE_HOURS;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_GATE_GRACE_HOURS;
  return Math.min(n, MAX_GATE_GRACE_HOURS);
}

/** The window as two instants: listed if it starts before `startsBefore`, ends after `endsAfter`. */
export function gateWindow(now: Date, graceHours: number) {
  return {
    startsBefore: new Date(now.getTime() + GATE_LEAD_HOURS * HOUR),
    endsAfter: new Date(now.getTime() - graceHours * HOUR),
  };
}

export type GatePhase = 'UPCOMING' | 'ON_NOW' | 'ENDED';

/**
 * Where a show stands. A session whose stored end is not after its start (bad data) is
 * treated as ending when it starts, so it never reads "on now" for ever.
 */
export function gatePhase(s: { startsAt: Date; endsAt: Date | null }, now: Date): GatePhase {
  const start = s.startsAt.getTime();
  const end = s.endsAt && s.endsAt.getTime() > start ? s.endsAt.getTime() : start;
  if (now.getTime() < start) return 'UPCOMING';
  if (now.getTime() <= end) return 'ON_NOW';
  return 'ENDED';
}
