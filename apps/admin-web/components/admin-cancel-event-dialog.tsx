'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import {
  api,
  Button,
  Dialog,
  errorMessage,
  processingCostBasisLine,
  useToast,
} from '@eticketsgo/web-kit';
import { adminProcessingCostLine } from '@/lib/cancel-processing-cost';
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
  // What the provider keeps, read fresh each time the dialog opens; never blocks the cancel.
  const preview = useQuery({
    queryKey: ['admin-event-cancel-preview', eventId],
    queryFn: () => api.admin.cancelPreview(eventId),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
  });
  const costLine = adminProcessingCostLine(preview.data?.processingCost);
  const basisLine = processingCostBasisLine(preview.data?.processingCost);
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
        {costLine ? (
          <p
            data-testid="admin-cancel-processing-cost"
            className="rounded-md border border-status-warning/30 bg-tint-warning p-3 text-brand-control text-text-primary"
          >
            {costLine}
            {basisLine ? (
              <span
                data-testid="admin-cancel-processing-basis"
                className="mt-1 block text-text-secondary"
              >
                {basisLine}
              </span>
            ) : null}
          </p>
        ) : null}
        <CancelDecisionFields d={d} name="cancel" />
      </div>
    </Dialog>
  );
}
