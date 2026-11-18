'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  api,
  Button,
  Dialog,
  Textarea,
  errorMessage,
  useToast,
  type CampaignStatus,
} from '@eticketsgo/web-kit';
import { useHolds } from '../lib/capabilities';
import { canLiftPause, canPauseStatus } from '../lib/campaigns';

/**
 * The staff brake on a campaign: Pause, and Lift pause. The same two actions, rules and words
 * the campaign list has always had, now shared by the list and the campaign's own page.
 *
 * Both need ORGANIZER_REVIEW and a fresh second factor (the API asks for it); both are audited.
 * Nothing here sends anything: pausing stops a send, lifting a staff pause hands the campaign
 * back to the worker exactly as the organizer left it.
 */
export function CampaignBrake({
  campaign,
  onChanged,
  size = 'sm',
}: {
  campaign: { id: string; name: string; status: CampaignStatus; pausedReason: string | null };
  onChanged?: () => void;
  size?: 'sm' | 'md';
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const canAct = useHolds('ORGANIZER_REVIEW');
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  if (!canAct) return null;
  const pausable = canPauseStatus(campaign.status);
  const liftable = canLiftPause(campaign.pausedReason);
  if (!pausable && !liftable) return null;

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['admin', 'campaigns'] });
    onChanged?.();
  };

  async function release() {
    setBusy(true);
    try {
      await api.admin.campaigns.release(campaign.id);
      toast.push('Pause lifted.', 'success');
      await refresh();
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap justify-end gap-2">
      {pausable && (
        <Button
          variant="outline"
          size={size}
          onClick={(e) => {
            // In a list row: the row is not opened as well.
            e.stopPropagation();
            setOpen(true);
          }}
          aria-label={`Pause ${campaign.name}`}
        >
          Pause
        </Button>
      )}
      {liftable && (
        <Button
          variant="ghost"
          size={size}
          loading={busy}
          onClick={(e) => {
            e.stopPropagation();
            void release();
          }}
          aria-label={`Lift the staff pause on ${campaign.name}`}
        >
          Lift pause
        </Button>
      )}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Pause this campaign"
        description="Nothing more is sent until staff lift the pause. The organizer cannot resume it. This is audited."
        footer={
          <>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Keep sending
            </Button>
            <Button
              variant="danger"
              loading={busy}
              disabled={reason.trim().length < 3}
              onClick={async () => {
                setBusy(true);
                try {
                  await api.admin.campaigns.pause(campaign.id, reason.trim());
                  toast.push('Campaign paused.', 'success');
                  setOpen(false);
                  setReason('');
                  await refresh();
                } catch (err) {
                  toast.push(errorMessage(err), 'error');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Pause campaign
            </Button>
          </>
        }
      >
        <Textarea
          label="Why (kept in the audit log)"
          value={reason}
          maxLength={300}
          onChange={(e) => setReason(e.target.value)}
        />
      </Dialog>
    </div>
  );
}
