'use client';

import { useEffect, useState } from 'react';
import {
  Button,
  Dialog,
  Textarea,
  type EventRemovalMode,
  type EventRemoveResult,
} from '@eticketsgo/web-kit';

/**
 * What the delete dialog says, for what "Delete" will do to this event.
 *
 * A draft nobody else has seen is deleted outright. Anything the platform team has seen
 * (submitted, approved, published) is archived instead: on PROD an organizer deleted an approved,
 * published event the day after it was approved and nothing was left to trace it (2026-12-13).
 * The organizer is told that up front, and asked why, because the platform team is told too.
 */
export function deleteDialogCopy(removal: EventRemovalMode | null | undefined, title: string) {
  if (removal === 'DELETE') {
    return {
      heading: 'Delete this event?',
      body: `${title} will be deleted, with its sessions, ticket types and images. This cannot be undone.`,
      askReason: false,
      confirm: 'Delete event',
    };
  }
  // Unknown is treated as archive: the API decides again, and archiving loses nothing.
  return {
    heading: 'Delete this event?',
    body: `${title} has been seen by the ETicketsGo team, so it will be archived rather than erased. Buyers can no longer find it or buy tickets, and it leaves your event list. ETicketsGo keeps its record, and our team is told.`,
    askReason: true,
    confirm: 'Delete event',
  };
}

/** The toast after a delete, for what actually happened. */
export function deleteOutcomeMessage(result: Pick<EventRemoveResult, 'outcome'> | undefined) {
  return result?.outcome === 'ARCHIVED'
    ? 'Event removed from your list and archived. Buyers can no longer see it.'
    : 'Event deleted.';
}

/**
 * The confirmation for "Delete event", on the events list and on an event's own page. The reason
 * is required when the event will be archived; it goes to the ETicketsGo team with the notice.
 */
export function DeleteEventDialog({
  open,
  title,
  removal,
  owningOrg,
  busy,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  removal: EventRemovalMode | null | undefined;
  /** The event's own organization, named in the sentence when known. */
  owningOrg?: string | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  // A fresh reason each time the dialog opens, for whichever event it is about.
  useEffect(() => {
    if (open) setReason('');
  }, [open, title]);
  const copy = deleteDialogCopy(removal, owningOrg ? `${title} in ${owningOrg}` : title);
  const missing = copy.askReason && reason.trim().length < 3;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={copy.heading}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={busy}
            disabled={missing}
            onClick={() => onConfirm(reason.trim())}
          >
            {copy.confirm}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="break-words [overflow-wrap:anywhere]">{copy.body}</p>
        {copy.askReason ? (
          <Textarea
            label="Why are you deleting it?"
            rows={3}
            maxLength={500}
            value={reason}
            hint="Required. Sent to the ETicketsGo team with the notice."
            onChange={(e) => setReason(e.target.value)}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
