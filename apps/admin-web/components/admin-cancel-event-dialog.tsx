'use client';

import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  Dialog,
  Textarea,
  errorMessage,
  useToast,
  type AdminCancelEventBody,
  type CancellationCostBearer,
} from '@eticketsgo/web-kit';
import { ADMIN_CANCEL_CHOICES, BEARER_WORDS, reasonOk } from '@/lib/cancellation-costs';

/**
 * Cancelling an event from the admin console (POST /admin/events/:id/cancel).
 *
 * The same cancellation the organizer makes: every date still to come is cancelled, every buyer
 * gets a refund request for everything they paid and is told. What only an admin decides is who
 * pays the processing fee the payment provider keeps on each refund (owner rules 2026-12-13): the
 * organizer when it is their fault, ETicketsGo when it is ours, otherwise the admin chooses. A
 * reason is required, the server asks for a fresh second factor, and the decision is made once.
 */
export function AdminCancelEventDialog({
  open,
  onClose,
  eventId,
  eventTitle,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  eventId: string;
  eventTitle: string;
  onDone: () => void;
}) {
  const toast = useToast();
  const [responsibility, setResponsibility] = useState<AdminCancelEventBody['responsibility'] | ''>(
    '',
  );
  const [bearer, setBearer] = useState<CancellationCostBearer | ''>('');
  const [reason, setReason] = useState('');

  const reset = () => {
    setResponsibility('');
    setBearer('');
    setReason('');
  };
  const close = () => {
    reset();
    onClose();
  };

  const cancel = useMutation({
    mutationFn: () =>
      api.admin.cancelEvent(eventId, {
        responsibility: responsibility as AdminCancelEventBody['responsibility'],
        ...(responsibility === 'ADMIN_OTHER'
          ? { costBearer: bearer as CancellationCostBearer }
          : {}),
        reason: reason.trim(),
      }),
    onSuccess: (r) => {
      toast.push(
        `Cancelled. ${r.datesCancelled} date${r.datesCancelled === 1 ? '' : 's'} cancelled; every buyer gets a full refund request and has been told.`,
        'success',
      );
      reset();
      onDone();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const ready =
    responsibility !== '' &&
    (responsibility !== 'ADMIN_OTHER' || bearer !== '') &&
    reasonOk(reason);

  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Cancel ${eventTitle}?`}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            Keep event
          </Button>
          <Button
            variant="danger"
            loading={cancel.isPending}
            disabled={!ready}
            onClick={() => cancel.mutate()}
          >
            Cancel event
          </Button>
        </>
      }
    >
      <div className="space-y-4" data-testid="admin-cancel-event">
        <p className="text-brand-ui text-text-secondary">
          Nothing more can be sold and every date still to come is cancelled. Every buyer gets back
          everything they paid, and is told. This cannot be undone.
        </p>
        <fieldset className="space-y-2">
          <legend className="mb-1 text-brand-ui font-medium text-text-primary">
            Why is it cancelled?
          </legend>
          {ADMIN_CANCEL_CHOICES.map((c) => (
            <label key={c.value} className="flex items-start gap-2 text-brand-ui text-text-primary">
              <input
                type="radio"
                name="cancel-responsibility"
                value={c.value}
                checked={responsibility === c.value}
                onChange={() => {
                  setResponsibility(c.value);
                  if (c.value !== 'ADMIN_OTHER') setBearer('');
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
        {responsibility === 'ADMIN_OTHER' ? (
          <fieldset className="space-y-2 rounded-md border border-border p-3">
            <legend className="px-1 text-brand-ui font-medium text-text-primary">
              Who pays the processing fee?
            </legend>
            {(['ORGANIZER', 'PLATFORM'] as const).map((b) => (
              <label key={b} className="flex items-center gap-2 text-brand-ui text-text-primary">
                <input
                  type="radio"
                  name="cancel-bearer"
                  value={b}
                  checked={bearer === b}
                  onChange={() => setBearer(b)}
                />
                {BEARER_WORDS[b]}
              </label>
            ))}
          </fieldset>
        ) : null}
        <Textarea
          label="Reason"
          value={reason}
          maxLength={500}
          rows={3}
          placeholder="What happened, in a sentence or two"
          hint="At least 10 characters. Stored with the cancellation and in the audit log."
          onChange={(e) => setReason(e.target.value)}
        />
        <p className="text-brand-meta text-text-muted">
          You will be asked for a fresh code from your authenticator. Who pays is decided once.
        </p>
      </div>
    </Dialog>
  );
}
