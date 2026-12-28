'use client';

import { useQuery } from '@tanstack/react-query';
import {
  api,
  EVENT_CHANGE_REASON_LABELS,
  reasonLabel,
  Select,
  Textarea,
  type EventChangeAction,
  type ExitOptions,
} from '@eticketsgo/web-kit';

/**
 * The optional "Why?" in the cancel, delete and pause dialogs. Never required, and it never gets
 * in the way: the answer is sent AFTER the action worked, and a failure to send it is ignored.
 * Shown only while the platform has the questions switched on (GET /feedback/exit-options).
 */
export interface ChangeWhy {
  reason: string;
  comment: string;
}

export const NO_WHY: ChangeWhy = { reason: '', comment: '' };

/** Whether the optional questions are on, and the reason codes to offer. Asked once, cached. */
export function useExitOptions() {
  return useQuery({
    queryKey: ['exit-options'],
    queryFn: () => api.retention.exitOptions(),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** What to send, or null when the person picked nothing and wrote nothing. */
export function whyToSend(why: ChangeWhy): { reason?: string; comment?: string } | null {
  const reason = why.reason.trim();
  const comment = why.comment.trim();
  if (!reason && !comment) return null;
  return { ...(reason ? { reason } : {}), ...(comment ? { comment } : {}) };
}

/**
 * Record the answer after the action succeeded. Quiet by design: nothing here may make a
 * cancelled, deleted or paused event look like it failed.
 */
export async function sendChangeWhy(
  organizationId: string | null | undefined,
  eventId: string,
  action: EventChangeAction,
  why: ChangeWhy | undefined,
): Promise<void> {
  const body = why ? whyToSend(why) : null;
  if (!organizationId || !body) return;
  try {
    await api.retention.recordEventChange(organizationId, { eventId, action, ...body });
  } catch {
    // The action already happened. Not worth a message.
  }
}

export function ChangeReasonFields({
  options,
  value,
  onChange,
  idPrefix,
}: {
  options: ExitOptions | undefined;
  value: ChangeWhy;
  onChange: (next: ChangeWhy) => void;
  idPrefix: string;
}) {
  if (!options?.enabled) return null;
  return (
    <div
      className="space-y-3 rounded-md border border-border bg-background-subtle p-3"
      data-testid="change-reason-fields"
    >
      <p className="text-brand-control font-medium text-text-primary">Why? (optional)</p>
      <Select
        id={`${idPrefix}-why`}
        label="Main reason"
        value={value.reason}
        onChange={(e) => onChange({ ...value, reason: e.target.value })}
      >
        <option value="">Prefer not to say</option>
        {options.eventChangeReasons.map((code) => (
          <option key={code} value={code}>
            {reasonLabel(EVENT_CHANGE_REASON_LABELS, code)}
          </option>
        ))}
      </Select>
      <Textarea
        id={`${idPrefix}-why-comment`}
        label="Anything else? (optional)"
        rows={2}
        maxLength={1000}
        value={value.comment}
        hint="This helps us improve ETicketsGo. It does not change what happens to your event."
        onChange={(e) => onChange({ ...value, comment: e.target.value })}
      />
    </div>
  );
}
