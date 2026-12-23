'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, Button, errorMessage, Input, useToast } from '@eticketsgo/web-kit';
import type { AvailabilityDisplayMode } from '@eticketsgo/shared-types';
import {
  AVAILABILITY_CHOICES,
  availabilityBody,
  availabilityErrors,
  availabilityFormFrom,
  availabilityPreview,
  type AvailabilityForm,
} from './availability-display-model';

/**
 * "Availability on your event page": whether buyers see "Only N left", "Filling fast", both or
 * neither. Saved with its own button, so it can change while the event is on sale. It changes
 * only what is SAID; what can be bought never changes.
 */
export function AvailabilityDisplaySettings({
  eventId,
  availabilityDisplay,
  fewLeftThreshold,
  fillingFastPercent,
  disabled,
}: {
  eventId: string;
  availabilityDisplay?: AvailabilityDisplayMode;
  fewLeftThreshold?: number;
  fillingFastPercent?: number;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const saved = availabilityFormFrom({ availabilityDisplay, fewLeftThreshold, fillingFastPercent });
  const [form, setForm] = useState<AvailabilityForm>(saved);
  useEffect(() => {
    setForm(availabilityFormFrom({ availabilityDisplay, fewLeftThreshold, fillingFastPercent }));
  }, [availabilityDisplay, fewLeftThreshold, fillingFastPercent]);

  const errors = availabilityErrors(form);
  const invalid = errors.threshold !== null || errors.percent !== null;
  const body = availabilityBody(form, saved);
  const savedBody = availabilityBody(saved, saved);
  const dirty =
    body.availabilityDisplay !== savedBody.availabilityDisplay ||
    body.fewLeftThreshold !== savedBody.fewLeftThreshold ||
    body.fillingFastPercent !== savedBody.fillingFastPercent;

  const save = useMutation({
    mutationFn: () => api.events.setAvailabilityDisplay(eventId, body),
    onSuccess: () => {
      toast.push('Saved.', 'success');
      qc.invalidateQueries({ queryKey: ['event', eventId] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const usesCount = form.mode === 'COUNT' || form.mode === 'BOTH';
  const usesFast = form.mode === 'FILLING_FAST' || form.mode === 'BOTH';

  return (
    <fieldset
      className="space-y-4 rounded-lg border border-border p-4 sm:p-5"
      data-testid="availability-display"
    >
      <legend className="px-1 text-brand-ui font-semibold text-text-primary">
        Availability on your event page
      </legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {AVAILABILITY_CHOICES.map((c) => (
          <label
            key={c.mode}
            className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 has-[:checked]:border-action-primary"
          >
            <input
              type="radio"
              name="availability-display"
              className="mt-1 h-4 w-4 accent-action-primary"
              value={c.mode}
              checked={form.mode === c.mode}
              disabled={disabled}
              onChange={() => setForm({ ...form, mode: c.mode })}
            />
            <span className="text-brand-ui">
              <span className="font-medium">{c.label}</span>
              <span className="mt-0.5 block text-brand-meta text-text-muted">{c.help}</span>
            </span>
          </label>
        ))}
      </div>
      {(usesCount || usesFast) && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {usesCount && (
            <Input
              id="availability-threshold"
              label='Show "Only N left" at or below'
              type="number"
              inputMode="numeric"
              min={1}
              max={100}
              value={form.threshold}
              disabled={disabled}
              error={errors.threshold ?? undefined}
              hint="Tickets left for one ticket type, 1 to 100."
              onChange={(e) => setForm({ ...form, threshold: e.target.value })}
            />
          )}
          {usesFast && (
            <Input
              id="availability-percent"
              label='Show "Filling fast" once this percent is sold'
              type="number"
              inputMode="numeric"
              min={50}
              max={95}
              value={form.percent}
              disabled={disabled}
              error={errors.percent ?? undefined}
              hint="50 to 95. Counts sold tickets only, never held carts."
              onChange={(e) => setForm({ ...form, percent: e.target.value })}
            />
          )}
        </div>
      )}
      <p className="text-brand-meta text-text-muted">
        Buyers see these only while a ticket is on sale. Never on sold-out, closed or cancelled
        tickets, and &quot;Filling fast&quot; never shows for a ticket type with fewer than 10
        tickets. If both would apply, buyers see &quot;Only N left&quot;.
      </p>
      <div data-testid="availability-preview" className="rounded-md bg-background-subtle p-3">
        <p className="text-brand-meta font-semibold text-text-primary">What buyers will see</p>
        <ul className="mt-2 space-y-1.5">
          {availabilityPreview(form).map((row) => (
            <li
              key={row.situation}
              className="flex items-center justify-between gap-3 text-brand-meta"
            >
              <span className="text-text-muted">{row.situation}</span>
              {row.badge ? (
                <span className="rounded-full bg-tint-warning px-2.5 py-0.5 font-medium text-text-primary">
                  {row.badge.kind === 'FEW_LEFT' ? `Only ${row.badge.count} left` : 'Filling fast'}
                </span>
              ) : (
                <span className="text-text-muted">Nothing shown</span>
              )}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex justify-end">
        <Button
          variant="outline"
          disabled={disabled || !dirty || invalid || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? 'Saving...' : 'Save availability setting'}
        </Button>
      </div>
    </fieldset>
  );
}
