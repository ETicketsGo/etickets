'use client';

import Link from 'next/link';
import { useId } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  BrandStatusPill,
  ErrorState,
  brandButtonClasses,
  errorMessage,
  useToast,
  type BrandStatus,
} from '@eticketsgo/web-kit';
import type {
  ApplicationItem,
  ApplicationItemState,
  OrganizerApplicationStage,
} from '@eticketsgo/shared-types';
import { AlertTriangle, ArrowRight, CheckCircle2, Circle, Clock, MinusCircle } from 'lucide-react';

/**
 * The organizer's application checklist: the one place that says what approval needs, what
 * paid tickets need, where each item stands, and lets them submit.
 *
 * Everything here is read from GET /organizations/:id/application. The browser decides nothing:
 * the same rules refuse a submit on the server (409 APPLICATION_INCOMPLETE), so the button and
 * the API cannot disagree.
 */

const RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-focus focus-visible:ring-offset-2 focus-visible:ring-offset-brand-surface';

const STAGE_TONE: Record<OrganizerApplicationStage, BrandStatus> = {
  SETUP_INCOMPLETE: 'caution',
  READY_TO_SUBMIT: 'info',
  UNDER_REVIEW: 'info',
  ACTION_REQUIRED: 'critical',
  APPROVED: 'positive',
  REJECTED: 'critical',
  SUSPENDED: 'critical',
};

const STATE_WORDS: Record<ApplicationItemState, string> = {
  DONE: 'Done',
  MISSING: 'To do',
  PENDING_VERIFICATION: 'Being checked',
  NEEDS_CORRECTION: 'Needs a change',
  NOT_NEEDED: 'Not needed yet',
};

const STATE_TONE: Record<ApplicationItemState, BrandStatus> = {
  DONE: 'positive',
  MISSING: 'caution',
  PENDING_VERIFICATION: 'info',
  NEEDS_CORRECTION: 'critical',
  NOT_NEEDED: 'neutral',
};

function StateIcon({ state }: { state: ApplicationItemState }) {
  const cls = 'mt-0.5 h-5 w-5 shrink-0';
  switch (state) {
    case 'DONE':
      return <CheckCircle2 className={`${cls} text-brand-positive`} aria-hidden />;
    case 'PENDING_VERIFICATION':
      return <Clock className={`${cls} text-brand-info`} aria-hidden />;
    case 'NEEDS_CORRECTION':
      return <AlertTriangle className={`${cls} text-brand-critical`} aria-hidden />;
    case 'NOT_NEEDED':
      return <MinusCircle className={`${cls} text-brand-ink-3`} aria-hidden />;
    default:
      return <Circle className={`${cls} text-brand-ink-3`} aria-hidden />;
  }
}

function ItemRow({ item }: { item: ApplicationItem }) {
  const open = item.state === 'MISSING' || item.state === 'NEEDS_CORRECTION';
  return (
    <li
      data-testid={`application-item-${item.key}`}
      data-state={item.state}
      className="flex flex-col gap-3 border-t border-brand-line py-4 first:border-t-0 sm:flex-row sm:items-start sm:gap-4"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <StateIcon state={item.state} />
        <div className="flex min-w-0 flex-col gap-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-brand-ui font-semibold text-brand-ink">
            <span>{item.title}</span>
            <BrandStatusPill status={STATE_TONE[item.state]}>
              {STATE_WORDS[item.state]}
            </BrandStatusPill>
          </p>
          {item.note && (
            <p className="rounded-brand-control bg-brand-critical-tint px-3 py-2 text-brand-meta text-brand-ink">
              <span className="font-semibold">What to change: </span>
              {item.note}
            </p>
          )}
          <p className="text-brand-meta text-brand-ink-2">{item.instruction}</p>
          {item.summary && (
            <p className="break-words text-brand-meta text-brand-ink-3">On file: {item.summary}</p>
          )}
        </div>
      </div>
      <Link
        href={item.fixPath}
        className={
          open
            ? `self-start ${brandButtonClasses('secondary', 'sm')}`
            : `self-start text-brand-meta font-semibold text-brand-ink underline-offset-4 hover:underline ${RING}`
        }
      >
        {item.actionLabel}
        {open && <ArrowRight className="h-4 w-4" aria-hidden />}
      </Link>
    </li>
  );
}

function Group({ title, hint, items }: { title: string; hint: string; items: ApplicationItem[] }) {
  const id = useId();
  if (items.length === 0) return null;
  return (
    <section aria-labelledby={id} className="border-t border-brand-line pt-2 first:border-t-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 pt-3">
        <h3 id={id} className="text-brand-ui font-semibold text-brand-ink">
          {title}
        </h3>
        <p className="text-brand-meta text-brand-ink-2">{hint}</p>
      </div>
      <ul>
        {items.map((i) => (
          <ItemRow key={i.key} item={i} />
        ))}
      </ul>
    </section>
  );
}

export function ApplicationChecklist({ organizationId }: { organizationId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const headingId = useId();
  const q = useQuery({
    queryKey: ['organizer', 'application', organizationId],
    queryFn: () => api.organizations.application(organizationId),
  });
  const submit = useMutation({
    mutationFn: () => api.organizations.submitApplication(organizationId),
    onSuccess: (app) => {
      qc.setQueryData(['organizer', 'application', organizationId], app);
      toast.push('Sent for approval. We will email you when it is decided.', 'success');
    },
    onError: (e) => {
      toast.push(errorMessage(e), 'error');
      // The server's answer is the truth: refresh so the list shows what it refused on.
      qc.invalidateQueries({ queryKey: ['organizer', 'application', organizationId] });
    },
  });

  if (q.isError) {
    return (
      <ErrorState
        message="We couldn't load your checklist. Please try again."
        onRetry={q.refetch}
      />
    );
  }
  if (q.isLoading || !q.data) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading your checklist"
        className="h-72 rounded-brand-card bg-brand-sunken motion-safe:animate-pulse"
      />
    );
  }

  const app = q.data;
  const approval = app.items.filter((i) => i.requirement === 'APPROVAL');
  const paid = app.items.filter((i) => i.requirement === 'PAID_SALES');
  // Payout setup sits with the recommended items until a paid ticket makes it required.
  const recommended = app.items.filter((i) => i.requirement === 'RECOMMENDED');
  const general = app.corrections.filter((c) => c.key === 'other');
  const showSubmit =
    app.stage === 'SETUP_INCOMPLETE' ||
    app.stage === 'READY_TO_SUBMIT' ||
    app.stage === 'ACTION_REQUIRED';
  const left = app.missingForApproval.length;

  return (
    <section
      aria-labelledby={headingId}
      data-testid="application-checklist"
      data-stage={app.stage}
      className="min-w-0 rounded-brand-card border border-brand-line bg-brand-surface"
    >
      <div className="flex flex-col gap-3 px-4 pb-4 pt-4 md:px-6">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 id={headingId} className="text-brand-body font-semibold text-brand-ink">
            {app.stage === 'APPROVED' ? 'Your organizer details' : 'Your approval checklist'}
          </h2>
          <BrandStatusPill status={STAGE_TONE[app.stage]}>
            <span data-testid="application-stage">{app.stageLabel}</span>
          </BrandStatusPill>
        </div>
        <p className="text-brand-ui text-brand-ink-2">{app.stageDetail}</p>
        <div className="flex items-center gap-3">
          <div
            role="progressbar"
            aria-valuenow={app.progress.percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`Checklist: ${app.progress.done} of ${app.progress.total} required items done`}
            className="h-1.5 w-full overflow-hidden rounded-full bg-brand-sunken"
          >
            <div
              className="h-full rounded-full bg-brand-ink transition-[width] duration-500 motion-reduce:transition-none"
              style={{ width: `${app.progress.percent}%` }}
            />
          </div>
          <p className="shrink-0 text-brand-meta tabular-nums text-brand-ink-2">
            {app.progress.percent}% ({app.progress.done} of {app.progress.total})
          </p>
        </div>
        {general.length > 0 && app.stage === 'ACTION_REQUIRED' && (
          <div className="rounded-brand-control bg-brand-critical-tint px-3 py-2 text-brand-meta text-brand-ink">
            <p className="font-semibold">A note from our review team</p>
            {general.map((c, i) => (
              <p key={i}>{c.note}</p>
            ))}
          </div>
        )}
      </div>

      <div className="border-t border-brand-line px-4 md:px-6">
        <Group title="Needed for approval" hint="Required before you can submit" items={approval} />
        <Group title="Needed for paid tickets" hint="Free events do not need this" items={paid} />
        <Group title="Recommended" hint="Never blocks you" items={recommended} />
      </div>

      {showSubmit && (
        <div className="flex flex-col gap-2 border-t border-brand-line px-4 py-4 sm:flex-row sm:items-center sm:justify-between md:px-6">
          <p className="text-brand-meta text-brand-ink-2" data-testid="submit-hint">
            {app.canSubmit
              ? 'Everything approval needs is here. You can change details after you submit.'
              : `Finish ${left} required item${left === 1 ? '' : 's'} above to submit.`}
          </p>
          <button
            type="button"
            data-testid="submit-application"
            disabled={!app.canSubmit || submit.isPending}
            onClick={() => submit.mutate()}
            className={`${brandButtonClasses('primary', 'md')} disabled:cursor-not-allowed disabled:opacity-50`}
          >
            {submit.isPending
              ? 'Sending...'
              : app.stage === 'ACTION_REQUIRED'
                ? 'Send back for review'
                : 'Submit for approval'}
          </button>
        </div>
      )}
      {app.stage === 'UNDER_REVIEW' && app.submittedForReviewAt && (
        <p className="border-t border-brand-line px-4 py-4 text-brand-meta text-brand-ink-2 md:px-6">
          Submitted on {new Date(app.submittedForReviewAt).toLocaleDateString()}. You can still
          update your details; we review what is on file.
        </p>
      )}
    </section>
  );
}
