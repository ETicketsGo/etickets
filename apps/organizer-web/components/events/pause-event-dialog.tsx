'use client';

import { useEffect, useState } from 'react';
import { Button, Dialog } from '@eticketsgo/web-kit';
import { ChangeReasonFields, NO_WHY, useExitOptions, type ChangeWhy } from './change-reason-fields';

/** Pausing sales, confirmed, with the optional "Why?" for the ETicketsGo team. */
export function PauseEventDialog({
  open,
  title,
  busy,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (why: ChangeWhy) => void;
}) {
  const [why, setWhy] = useState<ChangeWhy>(NO_WHY);
  const exitOptions = useExitOptions();
  useEffect(() => {
    if (open) setWhy(NO_WHY);
  }, [open]);
  return (
    <Dialog
      open={open}
      onClose={() => (busy ? undefined : onClose())}
      title="Pause sales?"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Keep selling
          </Button>
          <Button loading={busy} onClick={() => onConfirm(why)}>
            Pause sales
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="break-words text-brand-control text-text-secondary [overflow-wrap:anywhere]">
          Nobody can buy tickets for <span className="font-medium text-text-primary">{title}</span>{' '}
          until you resume. Tickets already sold stay valid.
        </p>
        <ChangeReasonFields
          options={exitOptions.data}
          value={why}
          onChange={setWhy}
          idPrefix="pause-event"
        />
      </div>
    </Dialog>
  );
}
