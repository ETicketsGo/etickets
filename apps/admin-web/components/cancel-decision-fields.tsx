'use client';

import { useState } from 'react';
import {
  Textarea,
  type AdminCancelEventBody,
  type CancellationCostBearer,
} from '@eticketsgo/web-kit';
import { ADMIN_CANCEL_CHOICES, BEARER_WORDS, reasonOk } from '@/lib/cancellation-costs';

/**
 * The decision an admin makes whenever ETicketsGo cancels (owner rules 2026-12-13): why it is
 * cancelled - the organizer's fault, ETicketsGo's fault, or another reason with who pays chosen -
 * and a reason. Shared by the event cancel and by deciding a remaining date of a cancelled event.
 */
export function useCancelDecision() {
  const [responsibility, setResponsibility] = useState<AdminCancelEventBody['responsibility'] | ''>(
    '',
  );
  const [bearer, setBearer] = useState<CancellationCostBearer | ''>('');
  const [reason, setReason] = useState('');
  const ready =
    responsibility !== '' &&
    (responsibility !== 'ADMIN_OTHER' || bearer !== '') &&
    reasonOk(reason);
  return {
    responsibility,
    setResponsibility,
    bearer,
    setBearer,
    reason,
    setReason,
    ready,
    reset: () => {
      setResponsibility('');
      setBearer('');
      setReason('');
    },
    body: (): AdminCancelEventBody => ({
      responsibility: responsibility as AdminCancelEventBody['responsibility'],
      ...(responsibility === 'ADMIN_OTHER' ? { costBearer: bearer as CancellationCostBearer } : {}),
      reason: reason.trim(),
    }),
  };
}

export type CancelDecision = ReturnType<typeof useCancelDecision>;

export function CancelDecisionFields({ d, name }: { d: CancelDecision; name: string }) {
  return (
    <>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-brand-ui font-medium text-text-primary">
          Why is it cancelled?
        </legend>
        {ADMIN_CANCEL_CHOICES.map((c) => (
          <label key={c.value} className="flex items-start gap-2 text-brand-ui text-text-primary">
            <input
              type="radio"
              name={`${name}-responsibility`}
              value={c.value}
              checked={d.responsibility === c.value}
              onChange={() => {
                d.setResponsibility(c.value);
                if (c.value !== 'ADMIN_OTHER') d.setBearer('');
              }}
              className="mt-1"
            />
            <span>
              {c.label}
              <span className="block text-brand-meta text-text-muted">{c.effect}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {d.responsibility === 'ADMIN_OTHER' ? (
        <fieldset className="space-y-2 rounded-md border border-border p-3">
          <legend className="px-1 text-brand-ui font-medium text-text-primary">
            Who pays the processing fee?
          </legend>
          {(['ORGANIZER', 'PLATFORM'] as const).map((b) => (
            <label key={b} className="flex items-center gap-2 text-brand-ui text-text-primary">
              <input
                type="radio"
                name={`${name}-bearer`}
                value={b}
                checked={d.bearer === b}
                onChange={() => d.setBearer(b)}
              />
              {BEARER_WORDS[b]}
            </label>
          ))}
        </fieldset>
      ) : null}
      <Textarea
        label="Reason"
        value={d.reason}
        maxLength={500}
        rows={3}
        placeholder="What happened, in a sentence or two"
        hint="At least 10 characters. Stored with the cancellation and in the audit log."
        onChange={(e) => d.setReason(e.target.value)}
      />
      <p className="text-brand-meta text-text-muted">
        Choosing ETicketsGo to pay needs the finance permission. You will be asked for a fresh code
        from your authenticator. Who pays is decided once.
      </p>
    </>
  );
}
