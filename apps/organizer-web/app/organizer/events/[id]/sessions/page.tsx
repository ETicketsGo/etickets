'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import Link from 'next/link';
import { venueInputZone, wallClockToInstant, zoneLabel } from '@/lib/zoned-time';
import {
  api,
  Button,
  Card,
  DataTable,
  Select,
  StatusBadge,
  useToast,
  errorMessage,
  timeAtVenue,
  type Column,
  type EventSession,
  DateTimeField,
  isComplete,
} from '@eticketsgo/web-kit';
import {
  ChangeSeatingDialog,
  GENERAL_ADMISSION,
  SeatingHelp,
  roomOptionLabel,
} from '@/components/events/change-seating-dialog';
import { roomsAtVenue, sessionSeating } from '@/components/events/seating-model';
import {
  CancelSessionDialog,
  EditSessionTimeDialog,
  sessionEditable,
} from '@/components/events/session-dialogs';
import { sessionTimeEditability } from '@/lib/event-editability';

export default function SessionsTab() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();
  const {
    data: event,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ['event', id],
    queryFn: () => api.events.get(id),
  });

  /*
    The rooms this event can be seated in.

    Asked of the server rather than assembled here from venues and screens, because the rule
    for which rooms qualify — this organization's, with a published seat map — is the same
    rule the create and change calls enforce, and two copies of it drift.
  */
  const rooms = useQuery({
    queryKey: ['seating-rooms', event?.organizationId],
    queryFn: () => api.events.seatingRooms(event!.organizationId),
    enabled: !!event?.organizationId,
  });
  /*
    Options are LAYOUTS, not spaces. `seating-rooms` returns one row per layout, so a space with
    a basketball bowl and an end-stage concert appears twice - and keyed by the space's id, the
    two options had the same value and either one sent only the space, leaving the server to
    guess which configuration was meant. Keying by `layoutId` makes the choice the organizer's.
  */
  // Only the spaces of this event's venue. See `roomsAtVenue`.
  const venueRooms = roomsAtVenue(rooms.data, event?.venue?.id);
  const roomByLayout = (layoutId: string) => venueRooms?.find((r) => r.layoutId === layoutId);
  const seatingFor = (layoutId: string) => {
    const room = roomByLayout(layoutId);
    return room ? { screenId: room.id, seatMapId: room.layoutId } : null;
  };

  const [form, setForm] = useState({ startsAt: '', endsAt: '', layoutId: GENERAL_ADMISSION });
  // Show times are typed and shown in the venue's zone, never the browser's. See lib/zoned-time.ts.
  const inputZone = venueInputZone(event?.venue);
  const venueTz = inputZone.known ? inputZone.zone : undefined;
  const timeZoneNote = inputZone.known
    ? `Venue time: ${zoneLabel(inputZone.zone)}`
    : `Your time zone (${inputZone.zone}) - set the venue's time zone to be sure`;

  /*
    A new general-admission date goes in the same standing space as the event's other
    general-admission dates, when they all share one - so the lawn's capacity caps it too. A
    different space is chosen on the Seating page.
  */
  const gaSpaces = new Set(
    (event?.sessions ?? []).filter((s) => !s.screenId).map((s) => s.standingSpaceId ?? ''),
  );
  const sharedStanding = gaSpaces.size === 1 ? [...gaSpaces][0] : '';

  const add = useMutation({
    mutationFn: () =>
      api.events.addSession(id, {
        startsAt: wallClockToInstant(form.startsAt, inputZone.zone).toISOString(),
        endsAt: wallClockToInstant(form.endsAt, inputZone.zone).toISOString(),
        // Omitted entirely when general admission — sending an empty string would be a room
        // id that does not exist, and the request would be refused rather than understood.
        ...(seatingFor(form.layoutId) ??
          (sharedStanding ? { standingSpaceId: sharedStanding } : {})),
      }),
    onSuccess: (session) => {
      toast.push(
        session.screenId
          ? "Session added. Ticket types were created from the space's seat categories."
          : 'Session added.',
        'success',
      );
      setForm({ startsAt: '', endsAt: '', layoutId: GENERAL_ADMISSION });
      qc.invalidateQueries({ queryKey: ['event', id] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  // ── Changing an existing session's seating ──────────────────────────────────────
  const [editing, setEditing] = useState<EventSession | null>(null);
  // ── Changing a date's time, or cancelling it ────────────────────────────────────
  const [retiming, setRetiming] = useState<EventSession | null>(null);
  const [cancelling, setCancelling] = useState<EventSession | null>(null);
  // The same rule the Seating view states in full, said in two words here.
  const lockReason = (s: EventSession): string | null => {
    const seating = sessionSeating({ session: s, space: null, layout: null, now: Date.now() });
    if (seating.change.allowed) return null;
    const { sold, held } = seating.counts;
    if (sold > 0) return `${sold} sold`;
    if (held > 0) return `${held} held`;
    return s.status === 'CANCELLED' ? 'cancelled' : 'ended';
  };
  const columns: Column<EventSession>[] = [
    { key: 'start', header: 'Starts', render: (s) => timeAtVenue(s.startsAt, venueTz ?? null) },
    { key: 'end', header: 'Ends', render: (s) => timeAtVenue(s.endsAt, venueTz ?? null) },
    {
      key: 'seating',
      header: 'Seating',
      /*
        Named, not just flagged. "Reserved seating" alone tells the organizer something they
        could already infer; which room it is in is the fact they came to the schedule for,
        and the one that catches a session booked into the wrong auditorium.
      */
      render: (s) => (
        <div className="space-y-0.5">
          {s.screenId ? (
            <>
              <span className="text-text-primary">Reserved seating</span>
              {s.screen ? (
                <span className="block text-brand-meta text-text-muted">
                  {s.screen.venue?.name ?? s.screen.cinema?.name} - {s.screen.name}
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-text-muted">General admission</span>
          )}
          {/*
            Offered only where the server would allow it. Past the first sale or hold the
            button would only fail, so the reason - and the way to the Seating view, which
            explains the layout version it is locked to - takes its place.
          */}
          {lockReason(s) ? (
            <Link
              href={`/organizer/events/${id}/seating`}
              className="block rounded text-brand-meta text-text-muted underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              Locked: {lockReason(s)}
            </Link>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditing(s);
              }}
              className="block rounded text-brand-meta text-action-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              Change
            </button>
          )}
        </div>
      ),
    },
    { key: 'status', header: 'Status', render: (s) => <StatusBadge status={s.status} /> },
    { key: 'tickets', header: 'Ticket types', render: (s) => s.ticketTypes?.length ?? 0 },
    {
      key: 'actions',
      header: 'Changes',
      /*
        Change time: a date still to come that nobody has bought for or is buying for; the
        server refuses the rest, because a buyer chose that time. Cancel: any date still to
        come - with buyers it refunds them and tells them, through the show cancellation.

        Where Change time is not offered, the reason takes its place. It used to vanish with
        no word, so the same page showed it on one row and not the next and nobody could say
        why. The button still needs BOTH existing rules (`sessionEditable` and no seating
        lock), and the words come from the same counts.
      */
      render: (s) => {
        const now = Date.now();
        const { sold, held } = sessionSeating({
          session: s,
          space: null,
          layout: null,
          now,
        }).counts;
        const time = sessionTimeEditability(
          { status: s.status, startsAt: s.startsAt, endsAt: s.endsAt, sold, held },
          now,
          Boolean(event?.isFree),
        );
        const canCancel = sessionEditable(s, now);
        const canRetime = canCancel && !lockReason(s) && time.kind === 'editable';
        return (
          <div className="flex max-w-[16rem] flex-col items-start gap-1">
            {canRetime ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setRetiming(s);
                }}
                className="whitespace-nowrap rounded text-brand-meta text-action-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                Change time
              </button>
            ) : (
              <p className="text-brand-meta text-text-muted" data-testid="session-time-lock">
                {time.kind === 'locked' ? time.note : 'This time cannot change right now.'}
              </p>
            )}
            {canCancel ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setCancelling(s);
                }}
                className="whitespace-nowrap rounded text-brand-meta text-status-error underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                {/*
                  Refund wording only where money was taken. A free event's session is cancelled
                  and its attendees told; nothing is refunded because nothing was paid.
                */}
                {lockReason(s) && !event?.isFree ? 'Cancel and refund' : 'Cancel session'}
              </button>
            ) : null}
          </div>
        );
      },
    },
  ];

  /*
    Complete values only: "T22:00" (an end time with no date) is not empty, used to pass here,
    and the button then failed with "Invalid time value". Same-format strings compare as text.
  */
  const complete = isComplete(form.startsAt) && isComplete(form.endsAt);
  const endBeforeStart = complete && form.endsAt <= form.startsAt;
  const valid = complete && !endBeforeStart;

  return (
    // `min-w-0` on the grid and its items: without it a grid item is as wide as its widest
    // content, and the table pushed the whole page sideways on a phone.
    <div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-3 [&>*]:min-w-0">
      <div className="min-w-0 space-y-3 lg:col-span-2">
        {/*
          The rule for the whole page, said once, so a row without "Change time" reads as that
          rule applied rather than a missing button. Dates are not tied to the event's status:
          the server lets them change while it is on sale.
        */}
        <p className="text-brand-meta text-text-secondary">
          You can add a date at any time, even while the event is on sale. A date&apos;s time can
          change only until someone books it. After that, cancel the date and add a new one, so
          buyers are told.
        </p>
        <DataTable
          columns={columns}
          rows={event?.sessions}
          loading={isLoading}
          rowKey={(s) => s.id}
          error={isError ? "We couldn't load this. Please try again." : undefined}
          onRetry={() => refetch()}
        />
      </div>
      <Card title="Add session">
        <div className="space-y-3">
          <DateTimeField
            id="s"
            label="Starts at"
            value={form.startsAt}
            onChange={(v) => setForm({ ...form, startsAt: v })}
            timeZoneLabel={timeZoneNote}
          />
          <DateTimeField
            id="e"
            label="Ends at"
            value={form.endsAt}
            relativeTo={form.startsAt}
            min={form.startsAt}
            onChange={(v) => setForm({ ...form, endsAt: v })}
            error={endBeforeStart ? 'End must be after start.' : undefined}
            timeZoneLabel={timeZoneNote}
          />

          <div>
            <Select
              id="room"
              label="Seating"
              value={form.layoutId}
              disabled={rooms.isLoading}
              onChange={(e) => setForm({ ...form, layoutId: e.target.value })}
            >
              <option value={GENERAL_ADMISSION}>General admission - no seat map</option>
              {(venueRooms ?? []).map((r) => (
                <option key={r.layoutId} value={r.layoutId}>
                  {roomOptionLabel(r)}
                </option>
              ))}
            </Select>
            <SeatingHelp
              rooms={venueRooms}
              chosen={roomByLayout(form.layoutId)}
              failed={rooms.isError}
            />
          </div>

          <Button
            className="w-full"
            loading={add.isPending}
            disabled={!valid}
            onClick={() => add.mutate()}
          >
            Add session
          </Button>
        </div>
      </Card>

      <ChangeSeatingDialog
        eventId={id}
        session={editing}
        rooms={venueRooms}
        roomsFailed={rooms.isError}
        roomsLoading={rooms.isLoading}
        whenLabel={editing ? timeAtVenue(editing.startsAt, venueTz ?? null) : ''}
        onClose={() => setEditing(null)}
      />
      <EditSessionTimeDialog
        eventId={id}
        session={retiming}
        zone={inputZone.zone}
        zoneNote={timeZoneNote}
        onClose={() => setRetiming(null)}
      />
      <CancelSessionDialog
        eventId={id}
        session={cancelling}
        whenLabel={cancelling ? timeAtVenue(cancelling.startsAt, venueTz ?? null) : ''}
        free={Boolean(event?.isFree)}
        sold={
          cancelling
            ? sessionSeating({ session: cancelling, space: null, layout: null, now: Date.now() })
                .counts.sold
            : 0
        }
        onClose={() => setCancelling(null)}
      />
    </div>
  );
}
