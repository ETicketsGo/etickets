import {
  AVAILABILITY_DISPLAY_MODES,
  FEW_LEFT_THRESHOLD_RANGE,
  FILLING_FAST_PERCENT_RANGE,
  availabilityBadge,
  type AvailabilityBadge,
  type AvailabilityDisplayMode,
} from '@eticketsgo/shared-types';

/**
 * The organizer's "Availability on your event page" setting, as the edit page holds it.
 * Saved on its own (PATCH /events/:id/availability-display) so it can change on a live event.
 */
export interface AvailabilityForm {
  mode: AvailabilityDisplayMode;
  /** As typed. */
  threshold: string;
  /** As typed. */
  percent: string;
}

export const AVAILABILITY_CHOICES: readonly {
  mode: AvailabilityDisplayMode;
  label: string;
  help: string;
}[] = [
  {
    mode: 'COUNT',
    label: 'Only N tickets left',
    help: 'Show the number once a ticket has few left.',
  },
  {
    mode: 'FILLING_FAST',
    label: 'Filling fast',
    help: 'Show it once most of the tickets are sold. No numbers.',
  },
  { mode: 'BOTH', label: 'Both', help: 'Show the number when few are left, else Filling fast.' },
  { mode: 'NONE', label: 'Neither', help: 'Show nothing about how many are left.' },
];

export function availabilityFormFrom(event: {
  availabilityDisplay?: AvailabilityDisplayMode;
  fewLeftThreshold?: number;
  fillingFastPercent?: number;
}): AvailabilityForm {
  return {
    mode: event.availabilityDisplay ?? 'COUNT',
    threshold: String(event.fewLeftThreshold ?? FEW_LEFT_THRESHOLD_RANGE.default),
    percent: String(event.fillingFastPercent ?? FILLING_FAST_PERCENT_RANGE.default),
  };
}

function whole(text: string): number | null {
  return /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
}

export interface AvailabilityErrors {
  threshold: string | null;
  percent: string | null;
}

/** Problems with the typed numbers, in words. A number that is not used is not checked. */
export function availabilityErrors(form: AvailabilityForm): AvailabilityErrors {
  const { min: tMin, max: tMax } = FEW_LEFT_THRESHOLD_RANGE;
  const { min: pMin, max: pMax } = FILLING_FAST_PERCENT_RANGE;
  const t = whole(form.threshold);
  const p = whole(form.percent);
  return {
    threshold:
      (form.mode === 'COUNT' || form.mode === 'BOTH') && (t === null || t < tMin || t > tMax)
        ? `Enter a whole number from ${tMin} to ${tMax}.`
        : null,
    percent:
      (form.mode === 'FILLING_FAST' || form.mode === 'BOTH') && (p === null || p < pMin || p > pMax)
        ? `Enter a whole number from ${pMin} to ${pMax}.`
        : null,
  };
}

/** What is sent. A number the chosen mode does not use keeps its saved value. */
export function availabilityBody(form: AvailabilityForm, saved: AvailabilityForm) {
  const pick = (typed: string, fallback: string) =>
    Number(whole(typed) === null ? fallback : typed);
  return {
    availabilityDisplay: form.mode,
    fewLeftThreshold: pick(form.threshold, saved.threshold),
    fillingFastPercent: pick(form.percent, saved.percent),
  };
}

/** A pretend 200-ticket pool, so the preview uses the very rule buyers get. */
const PREVIEW_CAPACITY = 200;

export interface AvailabilityPreviewRow {
  situation: string;
  badge: AvailabilityBadge | null;
}

export function availabilityPreview(form: AvailabilityForm): AvailabilityPreviewRow[] {
  const body = availabilityBody(form, availabilityFormFrom({}));
  const settings = {
    availabilityDisplay: body.availabilityDisplay,
    fewLeftThreshold: body.fewLeftThreshold,
    fillingFastPercent: body.fillingFastPercent,
  };
  const at = (sold: number, held = 0) =>
    availabilityBadge(
      {
        available: PREVIEW_CAPACITY - sold - held,
        capacity: PREVIEW_CAPACITY,
        sold,
        onSale: true,
        sessionSelling: true,
      },
      settings,
    );
  const soldAtPercent = Math.ceil((PREVIEW_CAPACITY * body.fillingFastPercent) / 100);
  const lastFew = Math.min(body.fewLeftThreshold, PREVIEW_CAPACITY - 1);
  return [
    { situation: 'Plenty left (20 of 200 sold)', badge: at(20) },
    {
      situation: `${soldAtPercent} of 200 sold (${body.fillingFastPercent}%)`,
      badge: at(soldAtPercent),
    },
    { situation: `${lastFew} of 200 left`, badge: at(PREVIEW_CAPACITY - lastFew) },
    { situation: 'Sold out', badge: at(PREVIEW_CAPACITY) },
  ];
}

export function availabilityModeLabel(mode: AvailabilityDisplayMode): string {
  return AVAILABILITY_CHOICES.find((c) => c.mode === mode)?.label ?? mode;
}

export const AVAILABILITY_MODES = AVAILABILITY_DISPLAY_MODES;
