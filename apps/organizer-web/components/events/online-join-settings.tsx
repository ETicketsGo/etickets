'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, Button, errorMessage, Input, Textarea, useToast } from '@eticketsgo/web-kit';

/** https only, a real host, no user name or password: the same rule the API enforces. */
export function joinUrlError(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  try {
    const url = new URL(v);
    if (url.protocol !== 'https:') return 'Use a link that starts with https://.';
    if (!url.hostname.includes('.') || url.username || url.password) {
      return 'Use a full https:// link, like https://zoom.us/j/123.';
    }
    return null;
  } catch {
    return 'Use a full https:// link, like https://zoom.us/j/123.';
  }
}

/**
 * The join link of an online or hybrid event: where ticket holders go to watch or take part.
 *
 * Saved with its own button, like the selling setting: it changes while the event is on sale
 * (a room is often created the day before) and needs no review, because buyers never see it on
 * the public page. Only people with a valid ticket see it, on their booking and in their
 * confirmation and reminder emails. A changed link is what they see from then on.
 */
export function OnlineJoinSettings({ eventId, disabled }: { eventId: string; disabled: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['event', eventId, 'online-access'];
  const saved = useQuery({ queryKey: key, queryFn: () => api.events.onlineAccess(eventId) });
  const [joinUrl, setJoinUrl] = useState('');
  const [instructions, setInstructions] = useState('');
  useEffect(() => {
    setJoinUrl(saved.data?.joinUrl ?? '');
    setInstructions(saved.data?.instructions ?? '');
  }, [saved.data?.joinUrl, saved.data?.instructions]);

  const error = joinUrlError(joinUrl);
  const dirty =
    joinUrl.trim() !== (saved.data?.joinUrl ?? '') ||
    instructions.trim() !== (saved.data?.instructions ?? '');

  const save = useMutation({
    mutationFn: () =>
      api.events.setOnlineAccess(eventId, {
        joinUrl: joinUrl.trim() || null,
        instructions: joinUrl.trim() ? instructions.trim() || null : null,
      }),
    onSuccess: (data) => {
      toast.push(data.joinUrl ? 'Join link saved.' : 'Join link removed.', 'success');
      qc.setQueryData(key, data);
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  return (
    <fieldset
      className="space-y-3 rounded-lg border border-border p-4 sm:p-5"
      data-testid="online-join-settings"
    >
      <legend className="px-1 text-brand-ui font-semibold text-text-primary">Join link</legend>
      <p className="text-brand-meta text-text-muted">
        Only people with a valid ticket see this link: on their booking, and in their confirmation
        and reminder emails. It is never shown on the event page.
      </p>
      {saved.isError ? (
        <p role="alert" className="text-brand-meta text-status-error">
          {errorMessage(saved.error)}
        </p>
      ) : null}
      <Input
        id="online-join-url"
        label="Join link"
        type="url"
        inputMode="url"
        placeholder="https://"
        value={joinUrl}
        disabled={disabled || saved.isPending}
        error={error ?? undefined}
        hint="For example a Zoom, Google Meet or YouTube link. Must start with https://."
        onChange={(e) => setJoinUrl(e.target.value)}
      />
      <Textarea
        id="online-join-instructions"
        label="How to join"
        rows={3}
        maxLength={1000}
        value={instructions}
        disabled={disabled || saved.isPending || !joinUrl.trim()}
        hint="Optional. A passcode, or when the room opens."
        onChange={(e) => setInstructions(e.target.value)}
      />
      <div className="flex justify-end">
        <Button
          variant="outline"
          disabled={disabled || !dirty || error !== null || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? 'Saving...' : joinUrl.trim() ? 'Save join link' : 'Remove join link'}
        </Button>
      </div>
    </fieldset>
  );
}
