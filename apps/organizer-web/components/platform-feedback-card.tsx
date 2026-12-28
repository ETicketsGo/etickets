'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquareHeart, X } from 'lucide-react';
import { api, Button, Card, Textarea } from '@eticketsgo/web-kit';

const SCORES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

/**
 * "How is ETicketsGo working for you?" - 0 to 10 and an optional comment, on the overview.
 *
 * Offered by the API, which decides: only once one of the organization's events has finished,
 * and at most once every 90 days per person (closing the card counts as being asked). Draws
 * nothing while the switch is off. Closing it is one click and is remembered.
 */
export function PlatformFeedbackCard({ organizationId }: { organizationId: string }) {
  const qc = useQueryClient();
  const [score, setScore] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [hidden, setHidden] = useState(false);

  const prompt = useQuery({
    queryKey: ['platform-feedback-prompt', organizationId],
    queryFn: () => api.retention.platformPrompt(organizationId),
    retry: false,
    staleTime: 10 * 60_000,
  });
  const send = useMutation({
    mutationFn: (body: { score?: number; comment?: string; dismissed?: boolean }) =>
      api.retention.submitPlatform(organizationId, body),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform-feedback-prompt'] }),
  });

  if (hidden || !prompt.data?.show) return null;

  if (send.isSuccess && !send.variables?.dismissed) {
    return (
      <Card>
        <p className="text-brand-ui font-semibold text-text-primary" role="status">
          Thanks for telling us. We read every answer.
        </p>
      </Card>
    );
  }

  const dismiss = () => {
    setHidden(true);
    send.mutate({ dismissed: true });
  };

  return (
    <div data-testid="platform-feedback-card">
      <Card>
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-tint-primary text-action-primary">
            <MessageSquareHeart className="h-5 w-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <h2
                id="platform-feedback-title"
                className="text-brand-control font-semibold text-text-primary"
              >
                How is ETicketsGo working for you?
              </h2>
              <button
                type="button"
                onClick={dismiss}
                className="-m-1 rounded-md p-1 text-text-muted hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Not now"
                title="Not now"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
            <p className="mt-1 text-brand-meta text-text-muted">
              How likely are you to recommend ETicketsGo to another organizer?
            </p>
          </div>
        </div>

        <div
          role="radiogroup"
          aria-labelledby="platform-feedback-title"
          // Two rows (0-5, 6-10): the card sits in the narrow side column, where 11 fit badly.
          className="mt-3 grid grid-cols-6 gap-1.5"
        >
          {SCORES.map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={score === n}
              onClick={() => setScore(n)}
              className={`h-9 rounded-md border text-brand-ui font-semibold tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                score === n
                  ? 'border-action-primary bg-action-primary text-action-primary-foreground'
                  : 'border-border bg-background-surface text-text-primary hover:border-action-primary'
              }`}
            >
              {n}
            </button>
          ))}
        </div>
        <div className="mt-1 flex justify-between text-brand-meta text-text-muted">
          <span>0 Not likely</span>
          <span>10 Very likely</span>
        </div>

        {score !== null ? (
          <div className="mt-3 space-y-3">
            <Textarea
              id="platform-feedback-comment"
              label="What is the main reason for your score? (optional)"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              rows={3}
              maxLength={2000}
            />
            {send.isError ? (
              <p className="text-brand-meta text-status-error" role="alert">
                That did not send. Please try again.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => send.mutate({ score, comment: comment.trim() || undefined })}
                loading={send.isPending}
              >
                Send
              </Button>
              <Button variant="ghost" onClick={dismiss} disabled={send.isPending}>
                Not now
              </Button>
            </div>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
