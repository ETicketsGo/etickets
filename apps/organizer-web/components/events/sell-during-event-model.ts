/**
 * The organizer's "keep selling after the event starts" setting, as the edit page holds it.
 *
 * Saved on its own (PATCH /events/:id/sales-window), not with the event's details: the details
 * lock while an event is on sale, and this is a setting an organizer changes on the day.
 */
export interface SellDuringEventForm {
  sellDuringEvent: boolean;
  /** As typed. '' reads as 0. */
  stopMinutes: string;
}

export const SELL_DURING_EVENT_MAX_STOP_MINUTES = 1440;

export function sellDuringEventFormFrom(event: {
  sellDuringEvent?: boolean;
  sellDuringEventStopMinutes?: number;
}): SellDuringEventForm {
  return {
    sellDuringEvent: event.sellDuringEvent ?? false,
    stopMinutes: String(event.sellDuringEventStopMinutes ?? 0),
  };
}

/** The problem with the typed minutes, in words, or null when there is none. */
export function stopMinutesError(form: SellDuringEventForm): string | null {
  if (!form.sellDuringEvent) return null;
  const text = form.stopMinutes.trim();
  if (text === '') return null;
  if (!/^\d+$/.test(text)) return 'Enter a whole number of minutes.';
  if (Number(text) > SELL_DURING_EVENT_MAX_STOP_MINUTES) {
    return `Enter ${SELL_DURING_EVENT_MAX_STOP_MINUTES} minutes or fewer.`;
  }
  return null;
}

/** What is sent. Off always sends 0 minutes, so turning it back on starts from the end. */
export function sellDuringEventBody(form: SellDuringEventForm): {
  sellDuringEvent: boolean;
  sellDuringEventStopMinutes: number;
} {
  return {
    sellDuringEvent: form.sellDuringEvent,
    sellDuringEventStopMinutes: form.sellDuringEvent ? Number(form.stopMinutes.trim() || '0') : 0,
  };
}
