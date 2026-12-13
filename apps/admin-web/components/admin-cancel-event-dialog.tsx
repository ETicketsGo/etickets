'use client';

import { useMutation } from '@tanstack/react-query';
import { api, Button, Dialog, errorMessage, useToast } from '@eticketsgo/web-kit';
import { CancelDecisionFields, useCancelDecision } from './cancel-decision-fields';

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
  const d = useCancelDecision();
  const close = () => {
    d.reset();
    onClose();
  };

  const cancel = useMutation({
    mutationFn: () => api.admin.cancelEvent(eventId, d.body()),
    onSuccess: (r) => {
      toast.push(
        `Cancelled. ${r.datesCancelled} date${r.datesCancelled === 1 ? '' : 's'} cancelled; every buyer gets a full refund request and has been told.`,
        'success',
      );
      d.reset();
      onDone();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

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
            disabled={!d.ready}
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
        <CancelDecisionFields d={d} name="cancel" />
      </div>
    </Dialog>
  );
}
