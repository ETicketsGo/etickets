'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  ButtonLink,
  Dialog,
  errorMessage,
  Select,
  Skeleton,
} from '@eticketsgo/web-kit';

/**
 * Copy a seat layout to another space of the same organization: a new draft there, with every
 * seat, price and landmark kept. The copy is a draft, so nothing is sold from it until it is
 * published. Spaces are listed by venue, because two venues can each have a "Main hall".
 */
export function CopyLayoutDialog({
  layoutId,
  layoutName,
  organizationId,
  fromScreenId,
  onClose,
}: {
  layoutId: string;
  layoutName: string;
  organizationId: string;
  fromScreenId: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [target, setTarget] = useState('');
  const spaces = useQuery({
    queryKey: ['venue-spaces', organizationId],
    queryFn: () => api.venues.allSpaces(organizationId),
  });
  const venues = useQuery({
    queryKey: ['venues', organizationId],
    queryFn: () => api.venues.list(organizationId),
  });
  const copy = useMutation({
    mutationFn: () => api.theaterOps.cloneLayout(layoutId, undefined, target),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['screen', target, 'layouts'] });
      void qc.invalidateQueries({ queryKey: ['space', target] });
    },
  });

  const venueName = (id?: string | null) => venues.data?.find((v) => v.id === id)?.name;
  const options = (spaces.data ?? [])
    .filter((s) => s.id !== fromScreenId)
    .map((s) => ({
      id: s.id,
      label: [venueName(s.venueId) ?? s.cinemaName, s.name].filter(Boolean).join(' - '),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const made = copy.data;

  return (
    <Dialog
      open
      onClose={onClose}
      title="Copy to another space"
      footer={
        made ? (
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              disabled={!target}
              loading={copy.isPending}
              onClick={() => copy.mutate()}
              data-testid="copy-layout-go"
            >
              Copy layout
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3 text-brand-ui">
        {made ? (
          <>
            <p role="status">
              Copied {layoutName} to a new draft in the other space. Nothing is sold from it until
              you publish it.
            </p>
            <ButtonLink
              href={`/organizer/spaces/${encodeURIComponent(made.screenId ?? target)}/layouts/${made.id}/edit`}
              data-testid="open-copy"
            >
              Open the copy
            </ButtonLink>
          </>
        ) : spaces.isPending || venues.isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <>
            <p className="text-text-secondary">
              Make a copy of {layoutName} in another space. You can then change the copy without
              touching this one.
            </p>
            {options.length === 0 ? (
              <p role="note" className="rounded-md bg-background-subtle p-3">
                You have no other space to copy to. Add a space under Venues &amp; seating first.
              </p>
            ) : (
              <Select
                id="copy-target"
                label="Copy to"
                value={target}
                onChange={(e) => setTarget(e.target.value)}
              >
                <option value="">Choose a space</option>
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
            {copy.isError ? (
              <p role="alert" className="rounded-md bg-status-error/10 p-2.5">
                {errorMessage(copy.error)}
              </p>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}
