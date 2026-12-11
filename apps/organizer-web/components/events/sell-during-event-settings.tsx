'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, Button, errorMessage, Input, useToast } from '@eticketsgo/web-kit';
import {
  SELL_DURING_EVENT_MAX_STOP_MINUTES,
  sellDuringEventBody,
  sellDuringEventFormFrom,
  stopMinutesError,
  type SellDuringEventForm,
} from './sell-during-event-model';

/**
 * "Keep selling after the event starts": walk-ups and passers-by can buy online or at the
 * counter until the event ends, or until a set number of minutes before the end.
 *
 * Saved with its own button, not with "Save changes": the event's details lock while it is on
 * sale, and this is the setting an organizer reaches for on the day, while selling.
 */
export function SellDuringEventSettings({
  eventId,
  sellDuringEvent,
  sellDuringEventStopMinutes,
  disabled,
}: {
  eventId: string;
  sellDuringEvent?: boolean;
  sellDuringEventStopMinutes?: number;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const saved = sellDuringEventFormFrom({ sellDuringEvent, sellDuringEventStopMinutes });
  const [form, setForm] = useState<SellDuringEventForm>(saved);
  // Follows the server when it changes (a save here, or another tab), not on every render.
  useEffect(() => {
    setForm(sellDuringEventFormFrom({ sellDuringEvent, sellDuringEventStopMinutes }));
  }, [sellDuringEvent, sellDuringEventStopMinutes]);

  const error = stopMinutesError(form);
  const body = sellDuringEventBody(form);
  const savedBody = sellDuringEventBody(saved);
  const dirty =
    body.sellDuringEvent !== savedBody.sellDuringEvent ||
    body.sellDuringEventStopMinutes !== savedBody.sellDuringEventStopMinutes;

  const save = useMutation({
    mutationFn: () => api.events.setSalesWindow(eventId, body),
    onSuccess: () => {
      toast.push('Saved.', 'success');
      qc.invalidateQueries({ queryKey: ['event', eventId] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  return (
    <fieldset
      className="space-y-3 rounded-lg border border-border p-4 sm:p-5"
      data-testid="sell-during-event"
    >
      <legend className="px-1 text-brand-ui font-semibold text-text-primary">
        Selling during the event
      </legend>
      <label className="flex items-start gap-3">
        <input
          id="sell-during-event"
          type="checkbox"
          className="mt-1 h-4 w-4 accent-action-primary"
          checked={form.sellDuringEvent}
          disabled={disabled}
          onChange={(e) => setForm({ ...form, sellDuringEvent: e.target.checked })}
        />
        <span className="text-brand-ui">
          <span className="font-medium">Keep selling after the event starts</span>
          <span className="mt-1 block text-brand-meta text-text-muted">
            Walk-ups and passers-by can buy online or at your counter until the event ends.
          </span>
        </span>
      </label>
      {form.sellDuringEvent && (
        <Input
          id="sell-during-event-stop"
          label="Stop selling this many minutes before the end"
          type="number"
          inputMode="numeric"
          min={0}
          max={SELL_DURING_EVENT_MAX_STOP_MINUTES}
          step={1}
          value={form.stopMinutes}
          disabled={disabled}
          error={error ?? undefined}
          hint="0 keeps selling until the end. Tickets bought after the start cannot be cancelled for a refund."
          onChange={(e) => setForm({ ...form, stopMinutes: e.target.value })}
        />
      )}
      <div className="flex justify-end">
        <Button
          variant="outline"
          disabled={disabled || !dirty || error !== null || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? 'Saving...' : 'Save selling setting'}
        </Button>
      </div>
    </fieldset>
  );
}
