/**
 * The scarcity badge on a ticket or a date: "Only N left" or "Filling fast".
 *
 * One pure rule, used by the API (which sends the result) and by the organizer console (which
 * previews it), so a buyer and an organizer never see two different answers.
 *
 * -- HONESTY RULES ------------------------------------------------------------------------
 *  - Nothing when tickets are not on sale (closed, not yet open), sold out, or the session is
 *    cancelled, over, or started and no longer selling. Scarcity is a claim about what can be
 *    bought right now.
 *  - "Only N left" only when 0 < available <= the organizer's threshold. `available` already
 *    leaves out held seats, so a cart someone is paying for is not counted as free.
 *  - "Filling fast" only from CONFIRMED sales (holds are left out, so abandoned carts cannot
 *    inflate it), at or above the organizer's percentage, with something still to buy, and
 *    never for a tiny pool (under 10), where one sale moves the percentage a long way.
 *  - In BOTH mode, if both qualify only "Only N left" shows: one badge, the more specific one.
 */

export const AVAILABILITY_DISPLAY_MODES = ['NONE', 'FILLING_FAST', 'COUNT', 'BOTH'] as const;
export type AvailabilityDisplayMode = (typeof AVAILABILITY_DISPLAY_MODES)[number];

export const DEFAULT_AVAILABILITY_DISPLAY: AvailabilityDisplayMode = 'COUNT';
export const FEW_LEFT_THRESHOLD_RANGE = { min: 1, max: 100, default: 10 } as const;
export const FILLING_FAST_PERCENT_RANGE = { min: 50, max: 95, default: 70 } as const;
/** Below this many seats or tickets, "filling fast" is never claimed. */
export const FILLING_FAST_MIN_CAPACITY = 10;

export type AvailabilityBadge = { kind: 'FEW_LEFT'; count: number } | { kind: 'FILLING_FAST' };

export interface AvailabilitySettings {
  availabilityDisplay: AvailabilityDisplayMode;
  fewLeftThreshold: number;
  fillingFastPercent: number;
}

export const DEFAULT_AVAILABILITY_SETTINGS: AvailabilitySettings = {
  availabilityDisplay: DEFAULT_AVAILABILITY_DISPLAY,
  fewLeftThreshold: FEW_LEFT_THRESHOLD_RANGE.default,
  fillingFastPercent: FILLING_FAST_PERCENT_RANGE.default,
};

export interface AvailabilityInput {
  /** Buyable right now: capacity minus sold minus held. */
  available: number;
  /** Actual sellable inventory (zone capacity, sellable seats, inventory total). */
  capacity: number;
  /** Confirmed sales only; never holds. */
  sold: number;
  /** Whether this ticket is inside its own sales window. */
  onSale: boolean;
  /** Whether the date itself is still selling (not cancelled, over, or closed after start). */
  sessionSelling: boolean;
}

function clampInt(value: number | null | undefined, min: number, max: number, fallback: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function availabilityBadge(
  input: AvailabilityInput,
  settings: Partial<AvailabilitySettings> = {},
): AvailabilityBadge | null {
  const mode = settings.availabilityDisplay ?? DEFAULT_AVAILABILITY_DISPLAY;
  if (mode === 'NONE') return null;
  if (!input.onSale || !input.sessionSelling) return null;
  const available = Math.floor(input.available);
  if (!Number.isFinite(available) || available <= 0) return null;

  const threshold = clampInt(
    settings.fewLeftThreshold,
    FEW_LEFT_THRESHOLD_RANGE.min,
    FEW_LEFT_THRESHOLD_RANGE.max,
    FEW_LEFT_THRESHOLD_RANGE.default,
  );
  if ((mode === 'COUNT' || mode === 'BOTH') && available <= threshold) {
    return { kind: 'FEW_LEFT', count: available };
  }

  if (mode === 'FILLING_FAST' || mode === 'BOTH') {
    const percent = clampInt(
      settings.fillingFastPercent,
      FILLING_FAST_PERCENT_RANGE.min,
      FILLING_FAST_PERCENT_RANGE.max,
      FILLING_FAST_PERCENT_RANGE.default,
    );
    if (input.capacity >= FILLING_FAST_MIN_CAPACITY && input.sold >= 0) {
      if (input.sold * 100 >= input.capacity * percent) return { kind: 'FILLING_FAST' };
    }
  }
  return null;
}

/**
 * A date's badge from its ticket types' badges: the most urgent one. "Only N left" beats
 * "Filling fast"; of several counts, the smallest.
 */
export function strongestAvailabilityBadge(
  badges: Array<AvailabilityBadge | null | undefined>,
): AvailabilityBadge | null {
  let fast: AvailabilityBadge | null = null;
  let few: Extract<AvailabilityBadge, { kind: 'FEW_LEFT' }> | null = null;
  for (const b of badges) {
    if (!b) continue;
    if (b.kind === 'FEW_LEFT') {
      if (!few || b.count < few.count) few = b;
    } else fast = b;
  }
  return few ?? fast;
}
