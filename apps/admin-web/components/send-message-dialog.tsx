'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  api,
  Button,
  Dialog,
  Input,
  Select,
  Textarea,
  errorMessage,
  useToast,
} from '@eticketsgo/web-kit';

export interface MessageRecipient {
  id: string;
  name: string | null;
  email: string | null;
}

export const SUBJECT_MAX = 150;
export const BODY_MAX = 5000;

/** Whether the message can be sent: a one-line subject and a body, both within the limits. */
export function messageProblem(subject: string, body: string): string | null {
  const s = subject.trim();
  const b = body.trim();
  if (!s) return 'Write a subject.';
  if (s.length > SUBJECT_MAX) return `The subject can be up to ${SUBJECT_MAX} characters.`;
  if (!b) return 'Write the message.';
  if (b.length > BODY_MAX) return `The message can be up to ${BODY_MAX} characters.`;
  return null;
}

/**
 * Write to one person: a one-to-one service message from the team, not marketing. Plain text;
 * {name} becomes the person's first name. Sending needs a recent authenticator code, which the
 * shared step-up dialog asks for and then repeats the send. The API's own words are shown for
 * the refusals (switched off, no address or on the do-not-send list, daily limit).
 */
export function SendMessageDialog({
  open,
  onClose,
  recipients,
  invalidate,
  organizationId,
}: {
  open: boolean;
  onClose: () => void;
  /** One person, or an organizer team's contacts to choose from. */
  recipients: MessageRecipient[];
  /** Query keys to refresh after a send, so the history shows the new message. */
  invalidate: unknown[][];
  /** Set on an organizer's page: the message is filed under that organizer. */
  organizationId?: string;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [toId, setToId] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setToId(recipients[0]?.id ?? '');
      setSubject('');
      setBody('');
      setError(null);
    }
    // Reset only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const to = recipients.find((r) => r.id === toId) ?? recipients[0];
  const problem = messageProblem(subject, body);

  const send = useMutation({
    mutationFn: () =>
      api.admin.communications.send(to!.id, {
        subject: subject.trim(),
        body: body.trim(),
        ...(organizationId ? { organizationId } : {}),
      }),
    onSuccess: () => {
      toast.push('Message queued. It is sent in a moment.', 'success');
      for (const key of invalidate) void qc.invalidateQueries({ queryKey: key });
      onClose();
    },
    onError: (e) => setError(errorMessage(e)),
  });

  return (
    <Dialog
      open={open}
      onClose={() => (send.isPending ? undefined : onClose())}
      title="Write to this person"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={send.isPending}>
            Cancel
          </Button>
          <Button
            loading={send.isPending}
            disabled={!to || problem !== null}
            onClick={() => {
              setError(null);
              send.mutate();
            }}
          >
            Send message
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {recipients.length > 1 ? (
          <Select
            id="message-to"
            label="To"
            value={to?.id ?? ''}
            onChange={(e) => setToId(e.target.value)}
          >
            {recipients.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name ?? 'No name'}
                {r.email ? ` (${r.email})` : ''}
              </option>
            ))}
          </Select>
        ) : (
          <p className="text-brand-ui text-text-secondary">
            To:{' '}
            <span className="font-medium text-text-primary">
              {to?.name ?? 'No name'}
              {to?.email ? ` (${to.email})` : ''}
            </span>
          </p>
        )}
        <p className="rounded-md border border-border bg-background-subtle p-3 text-brand-ui text-text-secondary">
          This is a one-to-one service message from the team. It is not marketing. Do not use it for
          offers or promotions. It is recorded in the audit log, and you will be asked for your
          authenticator code.
        </p>
        <div>
          <Input
            id="message-subject"
            label="Subject"
            value={subject}
            maxLength={SUBJECT_MAX}
            onChange={(e) => setSubject(e.target.value.replace(/[\r\n]+/g, ' '))}
          />
          <p className="mt-1 text-right text-brand-meta tabular-nums text-text-muted">
            {subject.length} / {SUBJECT_MAX}
          </p>
        </div>
        <div>
          <Textarea
            id="message-body"
            label="Message"
            rows={7}
            maxLength={BODY_MAX}
            value={body}
            hint="Plain text. {name} becomes the person's first name."
            onChange={(e) => setBody(e.target.value)}
          />
          <p className="mt-1 text-right text-brand-meta tabular-nums text-text-muted">
            {body.length} / {BODY_MAX}
          </p>
        </div>
        {error ? (
          <p role="alert" className="text-brand-ui font-medium text-status-error">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
