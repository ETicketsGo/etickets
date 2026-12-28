'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Pencil } from 'lucide-react';
import {
  api,
  ButtonLink,
  Card,
  Skeleton,
  SkeletonCard,
  ErrorState,
  useToast,
  errorMessage,
  type EventCancelResult,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';
import { SellabilityPanel } from '@/components/sellability-panel';
import { PendingImageUploads } from '@/components/image-upload-status';
import { ReadMore } from '@/components/events/read-more';
import {
  QuickLinks,
  SalesSection,
  SessionsSection,
  TicketsSection,
} from '@/components/events/overview-sections';
import { TicketPricesSection } from '@/components/events/ticket-prices-section';
import { ManageTiles, OverviewLead } from '@/components/events/overview-lead';
import { CancelEventDialog } from '@/components/events/cancel-event-dialog';
import { PauseEventDialog } from '@/components/events/pause-event-dialog';
import {
  NO_WHY,
  sendChangeWhy,
  useExitOptions,
  type ChangeWhy,
} from '@/components/events/change-reason-fields';
import { DeleteEventDialog, deleteOutcomeMessage } from '@/components/events/delete-event-dialog';
import { CancelEventResultDialog } from '@/components/events/cancel-event-result-dialog';
import { timeAtVenue } from '@/components/events/event-list-model';
import { useEventSaleState } from '@/components/events/event-header';
import { ReviewStatusCard } from '@/components/events/review-status-card';
import {
  hasSessionToday,
  nextStepOf,
  saleStateOf,
  setupOf,
} from '@/components/events/event-lifecycle';

/*
  ── THE ORDER OF THIS PAGE ─────────────────────────────────────────────────────────
  1. Where the event stands - stage, sales, setup, each in its own words - and the ONE thing
     to do next, with every other action in a labelled "More" menu.
  2. The four places an organizer goes from here, each with its live fact.
  3. What stops a sale, when anything does (the "See what to fix" target).
  4. The figures: tickets, sales, sessions. Then what the event IS, which the organizer wrote
     and rarely needs to reread.
*/
export default function EventOverview() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();
  const { orgSentenceName, can } = useOrg();
  const {
    data: event,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ['event', id],
    queryFn: () => api.events.get(id),
  });
  // The configuration check, for the setup checklist and what to fix.
  const sellability = useQuery({
    queryKey: ['event-sellability', id],
    queryFn: () => api.events.sellability(id),
    staleTime: 0,
    retry: false,
  });

  /*
    Whether it is selling: the server's unified answer over every upcoming show (the event and
    show status, each ticket type's window and places, and checkout's sale-eligibility rule).
    The same answer the Overview and the event list show, so the three cannot disagree.
    Owners and managers only; anybody else sees "Sale check unavailable", never a guess.
  */
  const orgId = event?.organizationId;
  const saleQ = useEventSaleState(id, orgId);
  const saleAnswer = saleQ.data?.events.find((e) => e.eventId === id);

  const owningOrg = orgSentenceName(event?.organizationId);

  // What changed, in a sentence: "Resume succeeded." told nobody whether tickets were on sale.
  const onSuccess = (sentence: string) => () => {
    toast.push(sentence, 'success');
    qc.invalidateQueries({ queryKey: ['event', id] });
    qc.invalidateQueries({ queryKey: ['event-sellability', id] });
    qc.invalidateQueries({ queryKey: ['organizer-event-sale-states'] });
  };
  const onError = (e: unknown) => toast.push(errorMessage(e), 'error');

  const submit = useMutation({
    mutationFn: () => api.events.submit(id),
    // An organization trusted to publish without review goes straight on sale.
    onSuccess: (ev) =>
      onSuccess(
        ev?.status === 'PUBLISHED'
          ? 'Published. Tickets are on sale.'
          : 'Sent for review. Tickets go on sale once it is approved.',
      )(),
    onError,
  });
  const [confirmPause, setConfirmPause] = useState(false);
  // With the optional Why? switched off, Pause works as it always did: one click, no dialog.
  const exitOptions = useExitOptions();
  const pause = useMutation({
    mutationFn: (why: ChangeWhy) => api.events.pause(id).then((r) => ({ r, why })),
    onSuccess: ({ why }) => {
      setConfirmPause(false);
      onSuccess('Sales paused. Nobody can buy until you resume.')();
      void sendChangeWhy(event?.organizationId, id, 'PAUSE', why);
    },
    onError: (e) => {
      setConfirmPause(false);
      onError(e);
    },
  });
  const resume = useMutation({
    mutationFn: () => api.events.resume(id),
    onSuccess: (result) => {
      // "Resume succeeded" for an event that is now in the review queue would read as live.
      if (result.sentForReview) {
        toast.push(
          'Sent for review because you changed details the platform team checks while it was paused. It goes back on sale once they approve.',
          'info',
        );
        qc.invalidateQueries({ queryKey: ['event', id] });
      } else {
        onSuccess('Sales resumed. Tickets are on sale again.')();
      }
    },
    onError,
  });
  const router = useRouter();
  const [confirmCancel, setConfirmCancel] = useState(false);
  // What the cancellation did, kept open as a summary with the cash list, not a passing toast.
  const [cancelResult, setCancelResult] = useState<EventCancelResult | null>(null);
  const cancel = useMutation({
    mutationFn: ({ reason }: { reason: string; why: ChangeWhy }) => api.events.cancel(id, reason),
    onSuccess: (r, { why }) => {
      void sendChangeWhy(event?.organizationId, id, 'CANCEL', why);
      setConfirmCancel(false);
      setCancelResult(r);
      qc.invalidateQueries({ queryKey: ['event', id] });
      qc.invalidateQueries({ queryKey: ['event-sellability', id] });
      qc.invalidateQueries({ queryKey: ['organizer-event-sale-states'] });
      qc.invalidateQueries({ queryKey: ['events'] });
      qc.invalidateQueries({ queryKey: ['cash-returns'] });
    },
    onError,
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remove = useMutation({
    mutationFn: ({ reason }: { reason: string; why: ChangeWhy }) => api.events.remove(id, reason),
    onSuccess: (result, { why }) => {
      void sendChangeWhy(event?.organizationId, id, 'DELETE', why);
      toast.push(deleteOutcomeMessage(result), 'success');
      qc.invalidateQueries({ queryKey: ['events'] });
      router.push('/organizer/events');
    },
    onError: (e) => {
      setConfirmDelete(false);
      onError(e);
    },
  });

  const state = useMemo(() => {
    if (!event) return null;
    const now = Date.now();
    const check = sellability.data;
    const sale = saleStateOf({ answer: saleAnswer, failed: saleQ.isError });
    const issues = check ? [...check.blockers, ...check.warnings] : [];
    const setup = setupOf({
      eventId: event.id,
      description: event.description,
      hasImage: !!event.imagePath,
      issues,
    });
    const ownBlockers = (check?.blockers ?? []).filter((b) => b.owner !== 'PLATFORM').length;
    const next = nextStepOf({
      eventId: event.id,
      status: event.status,
      pausedByAdmin: event.pausedByAdmin,
      needsReviewOnResume: event.needsReviewOnResume,
      sessionToday: hasSessionToday(event.sessions, event.venue, now),
      sale,
      ownBlockers,
    });
    return { sale, setup, next, hasIssues: issues.length > 0 };
  }, [event, sellability.data, saleAnswer, saleQ.isError]);

  if (isError)
    return (
      <ErrorState message="We couldn't load this. Please try again." onRetry={() => refetch()} />
    );
  if (isLoading || !event || !state) return <OverviewSkeleton />;

  return (
    <div className="min-w-0 space-y-6">
      {/*
        Editing the event was only in the "More" menu, behind the next step. It is the thing an
        organizer most often comes back to do, so it has its own button at the top.
      */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-brand-title font-semibold text-text-primary">Overview</h2>
        <ButtonLink href={`/organizer/events/${id}/edit`} icon={Pencil}>
          Edit event
        </ButtonLink>
      </div>

      {/*
        Archived: what the organizer sees if they open the event's link after deleting it. It is
        not in their list any more; this says why the page still exists and what it means.
      */}
      {event.status === 'ARCHIVED' ? (
        <div
          role="status"
          className="rounded-lg border border-status-warning/40 bg-status-warning/10 p-4 text-brand-control"
        >
          <p className="font-medium text-text-primary">This event is archived</p>
          <p className="mt-1 text-text-secondary">
            You deleted it
            {event.archivedAt ? ` on ${timeAtVenue(event.archivedAt, event.venue)}` : ''}. Buyers
            cannot find it or buy tickets, and it is not in your event list. ETicketsGo keeps its
            record. To list it again, duplicate it as a new draft, or contact support.
          </p>
        </div>
      ) : null}

      <OverviewLead
        event={event}
        sale={state.sale}
        setup={state.setup}
        next={state.next}
        onSubmit={() => submit.mutate()}
        onResume={() => resume.mutate()}
        onPause={() => (exitOptions.data?.enabled ? setConfirmPause(true) : pause.mutate(NO_WHY))}
        onDelete={() => setConfirmDelete(true)}
        onCancel={can.ownerActions ? () => setConfirmCancel(true) : undefined}
        busy={{ submit: submit.isPending, resume: resume.isPending, pause: pause.isPending }}
      />

      {/* Images picked in the wizard that are not on the event yet, on the device that has them. */}
      <PendingImageUploads
        eventId={id}
        onUploaded={() => qc.invalidateQueries({ queryKey: ['event', id] })}
      />

      <ManageTiles event={event} />

      <div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          {/* In review and what is being reviewed, changes that will need review, or the decision. */}
          <ReviewStatusCard
            eventId={id}
            status={event.status}
            when={(iso) => timeAtVenue(iso, event.venue)}
          />
          {/*
            Only when there is something to say. With nothing wrong the panel used to say
            "Ready to sell" - for drafts too - which the stage and sales line above now answer
            correctly.
          */}
          {state.hasIssues ? (
            <section id="readiness" aria-label="What stops a sale" className="scroll-mt-24">
              <SellabilityPanel eventId={id} />
            </section>
          ) : null}

          <TicketPricesSection event={event} />
          <TicketsSection event={event} />
          <SalesSection event={event} />
          <SessionsSection event={event} />
        </div>

        <div className="min-w-0 space-y-6">
          <Card title="About this event">
            {event.description ? (
              <ReadMore text={event.description} />
            ) : (
              <p className="text-brand-control text-text-muted">
                No description yet. Buyers read this on the event page.{' '}
                <Link
                  href={`/organizer/events/${id}/edit`}
                  className="font-medium text-action-primary hover:underline"
                >
                  Add one
                </Link>
              </p>
            )}
            <dl className="mt-5 grid grid-cols-1 gap-y-3 border-t border-border pt-4 text-brand-control">
              {[
                ['Category', event.typeLabel ? `Other: ${event.typeLabel}` : event.category],
                [
                  'Venue',
                  [event.venue.name, event.venue.address, event.venue.city]
                    .filter(Boolean)
                    .join(', '),
                ],
                ['Age limit', event.ageLimit ? `${event.ageLimit}+` : 'No age limit'],
                [
                  'Artists',
                  event.artists?.length ? event.artists.map((a) => a.name).join(', ') : 'None',
                ],
                [
                  'Fee handling',
                  event.isFree
                    ? 'Free event'
                    : event.feeMode.charAt(0) +
                      event.feeMode.slice(1).toLowerCase().replaceAll('_', ' '),
                ],
                [
                  'Published',
                  event.publishedAt ? timeAtVenue(event.publishedAt, event.venue) : 'Not yet',
                ],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-brand-meta text-text-muted">{label}</dt>
                  <dd className="break-words text-text-primary [overflow-wrap:anywhere]">
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
          </Card>
          <QuickLinks eventId={id} />
        </div>
      </div>

      <PauseEventDialog
        open={confirmPause}
        title={event.title}
        busy={pause.isPending}
        onClose={() => setConfirmPause(false)}
        onConfirm={(why) => pause.mutate(why)}
      />
      <CancelEventDialog
        open={confirmCancel}
        eventId={id}
        title={event.title}
        busy={cancel.isPending}
        onClose={() => setConfirmCancel(false)}
        onConfirm={(reason, why) => cancel.mutate({ reason, why })}
      />
      <CancelEventResultDialog
        result={cancelResult}
        eventId={id}
        organizationId={event.organizationId}
        onClose={() => setCancelResult(null)}
      />

      {/*
        The EVENT's own organization, not the switcher's: an organizer reaches this page by link
        as well as by browsing, so naming the active organization could state something false
        about what is being deleted.
      */}
      <DeleteEventDialog
        open={confirmDelete}
        title={event.title}
        removal={event.removal}
        owningOrg={owningOrg}
        busy={remove.isPending}
        onClose={() => setConfirmDelete(false)}
        onConfirm={(reason, why) => remove.mutate({ reason, why })}
      />
    </div>
  );
}

/**
 * The event page while it loads, in its own shape: the lead card, a row of manage tiles, then
 * the main column and the side column. The single grey block it had was 256px tall and the
 * page is several times that, so everything below jumped when the data arrived.
 */
function OverviewSkeleton() {
  return (
    <div className="min-w-0 space-y-6" role="status" aria-busy="true" aria-label="Loading event">
      <div className="space-y-4 rounded-lg border border-border bg-background-surface p-5">
        <div className="flex gap-2">
          <Skeleton className="h-6 w-24 rounded-full" />
          <Skeleton className="h-6 w-32 rounded-full" />
        </div>
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-10 w-40" />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <SkeletonCard key={i} variant="stat" label="Loading" />
        ))}
      </div>
      <div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Skeleton className="h-48 w-full rounded-lg" />
          <Skeleton className="h-56 w-full rounded-lg" />
        </div>
        <Skeleton className="h-64 w-full rounded-lg" />
      </div>
    </div>
  );
}
