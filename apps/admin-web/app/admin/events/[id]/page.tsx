'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import {
  api,
  apiAssetUrl,
  Button,
  Card,
  Textarea,
  Input,
  Skeleton,
  PageHeader,
  Dialog,
  ErrorState,
  useToast,
  errorMessage,
  timeAtVenue,
  money,
  termsList,
  SetupPill,
  StatusPill,
} from '@eticketsgo/web-kit';
import { StatusBadge } from '@/components/status-badge';
import { PlatformFeeCard } from '@/components/platform-fee-card';
import { EventHistory, useEventHistory } from '@/components/event-history';
import { EventChangesPanel } from '@/components/event-changes-panel';
import { TestEventTools } from '@/components/test-event-tools';
import { confirmReady } from '@/lib/test-event-tools';
import { TEST_EVENT_REASON_MIN } from '@eticketsgo/shared-types';
import { isStaleRevision, showChangesPanel } from '@/lib/review-changes';
import { bookingAvailability } from '@/lib/booking-availability';
import { feeModeWords, statusWords } from '@/lib/words';
import { taxCategoryLabel } from '@eticketsgo/shared-types';

export default function AdminEventDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [archiveReason, setArchiveReason] = useState('');
  // Staff confirm a delete or archive by typing the event's exact name (the API checks it too).
  const [typedTitle, setTypedTitle] = useState('');
  /*
    Rejecting and pausing each ask why first. A rejection's note is what the organizer is sent as
    the reason, and an empty one told them "no" and nothing to fix. A pause stopped a live event
    selling with one click, no confirmation and no record of why (walked on QA, 2026-10-15).
  */
  const [rejecting, setRejecting] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [pauseReason, setPauseReason] = useState('');

  const remove = useMutation({
    mutationFn: () => api.events.remove(id, archiveReason, typedTitle.trim()),
    onSuccess: (r) => {
      if (r?.outcome === 'ARCHIVED') {
        // Still here, archived: the page shows who archived it, when and why.
        toast.push('Archived. Hidden from buyers and from the organizer, kept here.', 'success');
        setConfirmDelete(false);
        setArchiveReason('');
        setTypedTitle('');
        invalidate();
        qc.invalidateQueries({ queryKey: ['admin', 'event-history', id] });
        return;
      }
      toast.push('Event deleted.', 'success');
      // Nothing left on this page to look at.
      window.location.href = '/admin/events';
    },
    onError: (e) => {
      setConfirmDelete(false);
      toast.push(errorMessage(e), 'error');
    },
  });

  const {
    data: event,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['event', id],
    queryFn: () => api.events.get(id),
    retry: (count, e) => !isNotFound(e) && count < 2,
  });

  /*
    The events list and the dashboard's counts show this status too. Refreshing only the detail
    left an approved event sitting "under review" on the list the reviewer goes back to.
  */
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['event', id] });
    qc.invalidateQueries({ queryKey: ['admin', 'event-changes', id] });
    qc.invalidateQueries({ queryKey: ['admin', 'events'] });
    qc.invalidateQueries({ queryKey: ['admin', 'dashboard'] });
  };
  const onErr = (e: unknown) => toast.push(errorMessage(e), 'error');

  /*
    What changed since the event was last approved, and the revision on screen. Every decision
    names that revision, so the API refuses it if the organizer changed the event in the
    meantime, and the reviewer is shown the latest version instead of approving one they never saw.
  */
  const changesQ = useQuery({
    queryKey: ['admin', 'event-changes', id],
    queryFn: () => api.admin.eventChanges(id),
    retry: false,
  });
  const forChanges =
    changesQ.data?.kind === 'CHANGES' || changesQ.data?.kind === 'RESUME_WITH_CHANGES';

  const review = useMutation({
    mutationFn: (decision: 'APPROVE' | 'REJECT') =>
      api.admin.reviewEvent(id, decision, note || undefined, changesQ.data?.revision),
    onSuccess: (_r, decision) => {
      toast.push(
        decision === 'APPROVE'
          ? forChanges
            ? 'Changes approved. The event is on sale with them now, and the organizer has been told.'
            : 'Approved. It is on sale now, and the organizer has been told.'
          : forChanges
            ? 'Changes rejected. The event stays off sale and is back with the organizer as a draft, with your reason.'
            : 'Rejected. It is back with the organizer as a draft, with your reason.',
        'success',
      );
      setRejecting(false);
      invalidate();
    },
    onError: (e) => {
      if (isStaleRevision(e)) {
        toast.push(
          'The organizer changed this event while you were reviewing it. The latest changes are shown now. Review them before you decide.',
          'error',
        );
        invalidate();
        return;
      }
      onErr(e);
    },
  });
  const setStatus = useMutation({
    mutationFn: ({ status, reason }: { status: string; reason?: string }) =>
      api.admin.setEventStatus(id, status, reason),
    onSuccess: (_r, { status }) => {
      // Say what changed for buyers, not that "a status" did.
      toast.push(
        status === 'PAUSED'
          ? 'Paused. Tickets stop selling now and the organizer has been told why.'
          : status === 'PUBLISHED'
            ? 'Back on sale. Buyers can book again.'
            : status === 'CANCELLED'
              ? 'Cancelled. Nothing more can be sold. Existing bookings were not refunded.'
              : `Now ${statusWords(status).toLowerCase()}.`,
        'success',
      );
      setConfirmCancel(false);
      setPausing(false);
      setPauseReason('');
      invalidate();
    },
    onError: onErr,
  });
  /*
    Who is selling it. The page named the venue and never the organizer, so a reviewer could not
    see who they were approving, or get from the event to the seller to check them.
  */
  const orgQ = useQuery({
    queryKey: ['org', event?.organizationId],
    queryFn: () => api.organizations.get(event!.organizationId),
    enabled: Boolean(event?.organizationId),
  });

  /*
    Stock per tier and whether a buyer could buy right now (the organizer's own sellability
    check, which is where "payments not ready" is answered). Counts only: EVENT_REVIEW is not a
    finance capability.
  */
  const overview = useQuery({
    queryKey: ['admin', 'event-overview', id],
    queryFn: () => api.admin.eventOverview(id),
    retry: false,
  });

  /*
    A deleted event has no row to load, and the page used to stop at "couldn't load this". Its
    history is still in the audit log, so an admin who follows an old link (or a notice) sees
    what happened to it rather than a dead end.
  */
  if (isError && isNotFound(error)) return <DeletedEvent eventId={id} />;
  if (isError)
    return (
      <ErrorState message="We couldn't load this. Please try again." onRetry={() => refetch()} />
    );
  if (isLoading || !event) return <Skeleton className="h-64 w-full" />;
  const archived = event.status === 'ARCHIVED';
  // What "Delete" does here: archive anything a reviewer has seen, delete only a fresh draft.
  const archives = event.removal !== 'DELETE';

  // The show time at the venue, with its zone said, like every other screen. Where the venue
  // has no known zone the reader's own is used and called theirs, not passed off as the venue's.
  const showTime = (iso: string) => timeAtVenue(iso, event.venue);

  return (
    <div className="space-y-6">
      <PageHeader
        title={event.title}
        breadcrumbs={[{ label: 'Events', href: '/admin/events' }, { label: event.title }]}
      />

      {/*
        One column on a phone, pinned to minmax(0, 1fr). A grid with no columns given makes one
        "auto" column as wide as its widest card's content, and the ticket table (420 px, in its
        own scroller) made every card on the page 496 px wide on a 390 px phone.
      */}
      {archived && (
        <div
          role="status"
          className="rounded-lg border border-status-warning/40 bg-status-warning/10 p-4 text-brand-ui"
        >
          <p className="font-medium text-text-primary">
            Archived{event.archivedAt ? ` on ${timeAtVenue(event.archivedAt, event.venue)}` : ''}
          </p>
          <p className="mt-1 text-text-secondary">
            Hidden from buyers and from the organizer&apos;s event list. Nothing can be sold. The
            record and its history stay here.
          </p>
          {event.archiveReason && (
            <p className="mt-1 break-words text-text-secondary [overflow-wrap:anywhere]">
              Reason: {event.archiveReason}
            </p>
          )}
        </div>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-3">
        {showChangesPanel(changesQ.data) && (
          <EventChangesPanel
            state={changesQ.data!}
            images={(event.images ?? []).map((i) => ({ id: i.id, path: i.path }))}
            venue={event.venue}
          />
        )}
        <Card title="Details" className="lg:col-span-2">
          {/*
            The images are content too, and the cover is what buyers see first — so all of them
            are in front of the reviewer, cover first and labelled.
          */}
          {(event.images?.length ?? 0) > 0 && (
            <ul className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {event.images!.map((image, index) => (
                <li key={image.id} className="relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={apiAssetUrl(image.path) ?? undefined}
                    alt={`Image ${index + 1} of ${event.images!.length} for ${event.title}`}
                    className="aspect-video w-full rounded-md border border-border object-cover"
                  />
                  {index === 0 && (
                    <span className="absolute left-2 top-2 rounded bg-black/75 px-1.5 py-0.5 text-brand-label font-medium text-white">
                      Cover
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <dl className="grid grid-cols-2 gap-x-3 gap-y-3 break-words text-brand-ui">
            <dt className="text-text-muted">Status</dt>
            <dd>
              <StatusBadge status={event.status} />
            </dd>
            <dt className="text-text-muted">Category</dt>
            <dd className="text-text-primary">{event.category}</dd>
            <dt className="text-text-muted">Organizer</dt>
            <dd className="text-text-primary">
              {orgQ.data ? (
                <Link
                  href={`/admin/organizers/${event.organizationId}`}
                  className="text-action-primary underline-offset-4 hover:underline"
                >
                  {orgQ.data.name}
                </Link>
              ) : (
                '...'
              )}
              {orgQ.data && orgQ.data.status !== 'APPROVED' && (
                <span className="ml-2 text-brand-meta text-status-warning">
                  {statusWords(orgQ.data.status)}
                </span>
              )}
            </dd>
            <dt className="text-text-muted">Venue</dt>
            <dd className="text-text-primary">
              {event.venue.name}, {event.venue.city}
            </dd>
            {/*
              What the event is for tax. Shown to the reviewer because the GST rate a buyer pays
              follows from it, and an organizer who changes it on a live event sends it back here.
            */}
            <dt className="text-text-muted">Tax classification</dt>
            <dd className="text-text-primary">{taxCategoryLabel(event.taxCategory)}</dd>
            <dt className="text-text-muted">Fee handling</dt>
            <dd className="text-text-primary">
              {event.isFree ? 'Free event, no fees' : feeModeWords(event.feeMode)}
            </dd>
            <dt className="text-text-muted">Refunds</dt>
            <dd className="text-text-primary">
              {event.refundsEnabled === false
                ? 'No refunds'
                : event.refundCutoffHours !== undefined
                  ? `Until ${event.refundCutoffHours} hours before the show`
                  : 'Allowed'}
            </dd>
            <dt className="text-text-muted">Age limit</dt>
            <dd className="text-text-primary">
              {event.ageLimit ? `${event.ageLimit}+` : 'No age limit'}
            </dd>
          </dl>
          {event.description && (
            <p className="mt-4 break-words text-brand-ui text-text-secondary">
              {event.description}
            </p>
          )}
          {/*
            What a buyer will be told before paying, shown to the reviewer who approves it. The
            age limit, the terms and the line-up are reviewed details: an organizer who changes
            one on a live event sends it back here.
          */}
          {event.artists?.length ? (
            <div className="mt-4 text-brand-ui">
              <p className="font-semibold text-text-primary">Artists</p>
              <ul className="mt-1 space-y-1 text-text-secondary">
                {event.artists.map((a, i) => (
                  <li key={i}>
                    <span className="text-text-primary">{a.name}</span>
                    {a.role ? ` - ${a.role}` : ''}
                    {a.bio ? (
                      <span className="block text-brand-meta text-text-muted">{a.bio}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {termsList(event.termsAndConditions).length ? (
            <div className="mt-4 text-brand-ui">
              <p className="font-semibold text-text-primary">Terms and conditions</p>
              <ol className="mt-1 list-decimal space-y-1 pl-5 text-text-secondary">
                {termsList(event.termsAndConditions).map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ol>
            </div>
          ) : null}
        </Card>

        <Card title="Moderation">
          {event.status === 'UNDER_REVIEW' && (
            <div className="space-y-3">
              <Textarea
                id="note"
                label={rejecting ? 'Why are you rejecting it?' : 'Note to the organizer (optional)'}
                hint={
                  rejecting
                    ? 'Sent to the organizer. Say what they need to change before they submit again.'
                    : 'Sent to the organizer with the decision.'
                }
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              {rejecting ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="danger"
                    loading={review.isPending}
                    disabled={review.isPending || note.trim().length === 0}
                    onClick={() => review.mutate('REJECT')}
                  >
                    {forChanges ? 'Reject changes and send reason' : 'Reject and send reason'}
                  </Button>
                  <Button variant="outline" onClick={() => setRejecting(false)}>
                    Back
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button
                    loading={review.isPending && review.variables === 'APPROVE'}
                    disabled={review.isPending}
                    onClick={() => review.mutate('APPROVE')}
                  >
                    {forChanges ? 'Approve changes' : 'Approve'}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={review.isPending}
                    onClick={() => setRejecting(true)}
                  >
                    {forChanges ? 'Reject changes' : 'Reject'}
                  </Button>
                </div>
              )}
              <p className="text-brand-meta text-text-muted">
                {forChanges
                  ? 'Approving puts the event back on sale with these changes at once. Rejecting keeps it off sale and returns it to the organizer as a draft.'
                  : 'Approving puts it on sale at once.'}
              </p>
            </div>
          )}
          <div className="mt-4 space-y-2">
            {event.status === 'PUBLISHED' && (
              <>
                <p className="text-brand-ui text-text-secondary">On sale.</p>
                <Button
                  variant="outline"
                  className="w-full"
                  disabled={setStatus.isPending}
                  onClick={() => setPausing(true)}
                >
                  Pause sales
                </Button>
              </>
            )}
            {event.status === 'PAUSED' && (
              <>
                <p className="text-brand-ui text-text-secondary">
                  {event.pausedByAdmin
                    ? 'Paused by the platform team. The organizer cannot resume it.'
                    : 'Paused by the organizer.'}
                </p>
                {/* What the organizer was told, so whoever answers their reply sees the same words. */}
                {event.pausedByAdmin && event.pausedByAdminReason ? (
                  <p className="break-words text-brand-ui text-text-primary">
                    Reason sent to the organizer: {event.pausedByAdminReason}
                  </p>
                ) : null}
                {event.pausedByAdmin ? (
                  <p className="text-brand-meta text-text-muted">
                    Putting it back on sale tells the organizer by email and in their console.
                  </p>
                ) : null}
                <Button
                  variant="outline"
                  className="w-full"
                  loading={setStatus.isPending && setStatus.variables?.status === 'PUBLISHED'}
                  disabled={setStatus.isPending}
                  onClick={() => setStatus.mutate({ status: 'PUBLISHED' })}
                >
                  Put back on sale
                </Button>
              </>
            )}
          </div>
        </Card>

        <Card title="Tickets and sales" className="lg:col-span-2">
          {overview.isLoading ? (
            <Skeleton className="h-32 w-full" />
          ) : overview.isError || !overview.data ? (
            <p className="text-brand-ui text-status-error">
              We could not load the ticket stock. {errorMessage(overview.error)}
            </p>
          ) : (
            <div className="space-y-4 text-brand-ui">
              <p className="text-text-secondary">
                <strong className="tabular-nums text-text-primary">
                  {overview.data.totals.sold.toLocaleString('en-IN')}
                </strong>{' '}
                of {overview.data.totals.total.toLocaleString('en-IN')} tickets sold,{' '}
                {overview.data.totals.available.toLocaleString('en-IN')} available
                {overview.data.totals.held > 0
                  ? `, ${overview.data.totals.held} held in open checkouts`
                  : ''}
                . {overview.data.totals.confirmedBookings} confirmed booking
                {overview.data.totals.confirmedBookings === 1 ? '' : 's'}.
              </p>
              {overview.data.sessions.length === 0 && (
                <p className="text-status-warning">No sessions: nobody can buy a ticket.</p>
              )}
              {overview.data.sessions.map((s) => (
                <div key={s.id} className="rounded-md border border-border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-medium text-text-primary">{showTime(s.startsAt)}</p>
                    <div className="flex items-center gap-2">
                      {s.status !== 'SCHEDULED' && <StatusBadge status={s.status} />}
                      <span className="text-brand-meta text-text-muted">
                        {s.totals.sold} of {s.totals.total} sold
                      </span>
                    </div>
                  </div>
                  {s.ticketTypes.length === 0 ? (
                    <p className="mt-1 text-text-muted">No ticket types</p>
                  ) : (
                    <div className="mt-2 overflow-x-auto">
                      <table className="w-full min-w-[420px] text-left">
                        <thead className="text-brand-meta text-text-muted">
                          <tr>
                            <th className="py-1 pr-3 font-medium">Tier</th>
                            <th className="py-1 pr-3 font-medium">Price</th>
                            <th className="py-1 pr-3 text-right font-medium">Sold</th>
                            <th className="py-1 pr-3 text-right font-medium">Available</th>
                            <th className="py-1 text-right font-medium">Capacity</th>
                          </tr>
                        </thead>
                        <tbody className="tabular-nums text-text-secondary">
                          {s.ticketTypes.map((t) => (
                            <tr key={t.id} className="border-t border-border">
                              <td className="py-1 pr-3 text-text-primary">
                                {t.name}
                                {t.status !== 'ACTIVE' && (
                                  <span className="ml-1 text-brand-meta text-text-muted">
                                    ({statusWords(t.status).toLowerCase()})
                                  </span>
                                )}
                                {t.salesEndAt && (
                                  <span className="block text-brand-meta text-text-muted">
                                    Sales end {showTime(t.salesEndAt)}
                                  </span>
                                )}
                              </td>
                              <td className="py-1 pr-3">
                                {t.priceMinor === 0 ? 'Free' : money(t.priceMinor, t.currency)}
                              </td>
                              <td className="py-1 pr-3 text-right">{t.sold}</td>
                              <td className="py-1 pr-3 text-right">
                                {t.available}
                                {t.held > 0 && (
                                  <span className="block text-brand-meta text-text-muted">
                                    {t.held} held
                                  </span>
                                )}
                              </td>
                              <td className="py-1 text-right">{t.total}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ))}
              <p className="text-brand-meta text-text-muted">
                Prices are the organizer&apos;s list prices, before the platform fee, payment
                processing and tax.
              </p>
            </div>
          )}
        </Card>

        {/*
          Two questions, answered apart. "Can buyers book?" follows the event's status and shows;
          the setup check is the organizer's configuration check and never looks at status. The
          old "Ready to sell" card printed the setup answer alone, so a cancelled, paused, ended,
          rejected or under-review event read "A buyer can complete a purchase."
        */}
        <Card title="Can buyers book?">
          {overview.data ? (
            <div className="space-y-4 text-brand-ui">
              {(() => {
                const a = bookingAvailability({
                  status: event.status,
                  lastDecision: changesQ.data?.lastDecision?.decision ?? null,
                  reviewKind: changesQ.data?.kind ?? null,
                  pausedByAdmin: event.pausedByAdmin,
                  sessions: overview.data.sessions,
                  setupComplete: overview.data.sellability.sellable,
                });
                return (
                  <div>
                    <StatusPill tone={a.tone}>
                      {a.open ? 'Bookable now' : 'Not bookable'}
                    </StatusPill>
                    <p className="mt-2 font-medium text-text-primary">{a.headline}</p>
                    {a.detail && <p className="mt-1 text-text-secondary">{a.detail}</p>}
                  </div>
                );
              })()}
              <div className="border-t border-border pt-3">
                <p className="font-semibold text-text-primary">Setup check</p>
                <p className="mt-1 text-brand-meta text-text-muted">
                  Whether shows, tickets, payments and tax are in place. It does not say whether the
                  event is on sale.
                </p>
                <div className="mt-2">
                  <SetupPill missing={overview.data.sellability.blockers.length} />
                </div>
                <div className="mt-2 space-y-2">
                  {[
                    ...overview.data.sellability.blockers,
                    ...overview.data.sellability.warnings,
                  ].map((b, i) => (
                    <div key={i} className="break-words rounded-md border border-border p-2">
                      <p className="text-text-primary">
                        {b.code === 'PAYMENTS_NOT_READY' ? 'Payments: ' : ''}
                        {b.message}
                      </p>
                      <p className="text-brand-meta text-text-muted">
                        {b.owner === 'PLATFORM' ? 'Ours to fix: ' : 'The organizer fixes it: '}
                        {b.fix}
                        {b.affectedSessions > 1 ? ` (${b.affectedSessions} shows)` : ''}
                      </p>
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-brand-meta text-text-muted">
                  The same check the organizer sees. Checked{' '}
                  {new Date(overview.data.sellability.checkedAt).toLocaleTimeString('en-GB', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                  .
                </p>
              </div>
            </div>
          ) : overview.isError ? (
            <p className="text-brand-ui text-status-error">
              We could not load this. {errorMessage(overview.error)}
            </p>
          ) : (
            <Skeleton className="h-20 w-full" />
          )}
        </Card>

        <PlatformFeeCard scope="EVENT" targetId={event.id} className="lg:col-span-3" />

        {/*
          Cancelling and deleting are not review decisions. They sit in their own section, away
          from Approve and Reject, so a reviewer's thumb does not land on them, and each one
          asks again before it acts.
        */}
        <Card title="Danger zone" className="border-status-error/40 lg:col-span-3">
          <p className="mb-3 text-brand-ui text-text-secondary">
            These actions change what buyers can do and cannot be undone from here. Each one asks
            you to confirm.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            {['PUBLISHED', 'PAUSED', 'UNDER_REVIEW'].includes(event.status) && (
              <Button variant="danger" className="sm:w-auto" onClick={() => setConfirmCancel(true)}>
                Cancel event
              </Button>
            )}
            {/*
              Delete, which the console had no way to do at all - an admin could cancel an
              event and nothing more, so a duplicate or a test event stayed on the books
              forever. The API refuses one that has ANY booking against it, including an
              expired hold, and says so; this surfaces that refusal rather than hiding the
              button, because "why can I not delete this" is the question worth answering.
            */}
            {!archived && (
              <Button variant="danger" className="sm:w-auto" onClick={() => setConfirmDelete(true)}>
                {archives ? 'Archive event' : 'Delete event'}
              </Button>
            )}
          </div>
        </Card>

        {/* Super admin only (renders nothing for anyone else): test events, archive, delete. */}
        <TestEventTools eventId={event.id} />
      </div>

      <EventHistory eventId={event.id} />

      <Dialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        title="Cancel this event?"
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmCancel(false)}>
              Keep event
            </Button>
            <Button
              variant="danger"
              loading={setStatus.isPending}
              onClick={() => setStatus.mutate({ status: 'CANCELLED' })}
            >
              Cancel event
            </Button>
          </>
        }
      >
        <p className="text-brand-ui text-text-secondary">
          Nothing more can be sold and the event cannot be put back on sale. Bookings already made
          are not refunded by this: refund them from Refunds, or ask the organizer to.
        </p>
      </Dialog>

      <Dialog
        open={pausing}
        onClose={() => setPausing(false)}
        title={`Pause sales for ${event.title}?`}
        footer={
          <>
            <Button variant="outline" onClick={() => setPausing(false)}>
              Keep selling
            </Button>
            <Button
              loading={setStatus.isPending}
              disabled={!pauseReason.trim()}
              onClick={() => setStatus.mutate({ status: 'PAUSED', reason: pauseReason.trim() })}
            >
              Pause sales
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-brand-ui text-text-secondary">
            Tickets stop selling the moment you confirm. Tickets already sold stay valid. The
            organizer is told by email and in their console, with your reason, and cannot resume it
            themselves.
          </p>
          <Textarea
            label="Why are you pausing it?"
            rows={3}
            maxLength={500}
            value={pauseReason}
            hint="Sent to the organizer as you write it, and recorded in the audit log with your name."
            onChange={(e) => setPauseReason(e.target.value)}
          />
        </div>
      </Dialog>

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={archives ? `Archive ${event.title}?` : `Delete ${event.title}?`}
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={remove.isPending}
              disabled={
                !confirmReady(typedTitle, event.title, archiveReason, TEST_EVENT_REASON_MIN)
              }
              onClick={() => remove.mutate()}
            >
              {archives ? 'Archive event' : 'Delete permanently'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {archives ? (
            <p className="text-brand-ui text-text-secondary">
              This event has been reviewed, so it is archived rather than removed: nothing can be
              sold, buyers and the organizer no longer see it, and its record and history stay here.
              It is refused if anybody has booked against it - cancel it instead.
            </p>
          ) : (
            <p className="text-brand-ui text-text-secondary">
              This draft was never sent for review, so it is removed with its sessions and ticket
              types. It is refused if anybody has ever booked against it - even a cancelled booking
              or an expired hold - because those records outlive the event.
            </p>
          )}
          <Input
            label="Type the event name to confirm"
            value={typedTitle}
            autoComplete="off"
            hint={event.title}
            onChange={(e) => setTypedTitle(e.target.value)}
          />
          <Textarea
            label={archives ? 'Why are you archiving it?' : 'Why are you deleting it?'}
            rows={3}
            maxLength={500}
            value={archiveReason}
            hint={`At least ${TEST_EVENT_REASON_MIN} characters. Recorded in the audit log with your name.`}
            onChange={(e) => setArchiveReason(e.target.value)}
          />
        </div>
      </Dialog>
    </div>
  );
}

/** The API's "not found", as the other detail pages read it. */
const isNotFound = (e: unknown) => (e as { code?: string } | null)?.code === 'NOT_FOUND';

/**
 * An event that no longer exists: deleted before deletes became archives, or a draft deleted
 * outright. What is left is its history, which is what an admin following a link came for.
 */
function DeletedEvent({ eventId }: { eventId: string }) {
  const history = useEventHistory(eventId);
  const title = history.data?.title ?? 'Deleted event';
  return (
    <div className="space-y-6">
      <PageHeader
        title={title}
        breadcrumbs={[{ label: 'Events', href: '/admin/events' }, { label: title }]}
      />
      <div role="status" className="rounded-lg border border-border p-4 text-brand-ui">
        <p className="font-medium text-text-primary">This event was deleted</p>
        <p className="mt-1 text-text-secondary">
          Its record is gone. What happened to it is still in the audit log, below.
        </p>
      </div>
      <EventHistory eventId={eventId} />
    </div>
  );
}
