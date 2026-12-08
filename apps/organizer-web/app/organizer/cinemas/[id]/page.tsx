'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { MapPin, Pencil } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  ButtonLink,
  Card,
  Input,
  Select,
  Dialog,
  DataTable,
  Skeleton,
  ErrorState,
  PageHeader,
  useToast,
  errorMessage,
  type Column,
  type Screen,
  type ScreenBody,
  type CinemaBody,
  parseCoordinates,
  venueAddressLine,
} from '@eticketsgo/web-kit';
import { SeatingExplainer } from '@/components/seating-explainer';

const SCREEN_TYPES = ['2D', '3D', 'IMAX', '4DX', 'Dolby Atmos', 'Recliner'];

/**
 * Operational states, mirroring the backend enum exactly. There is no second screen-state
 * system: these strings are the ones the API accepts.
 */
type ScreenStatusValue = 'ACTIVE' | 'MAINTENANCE' | 'INACTIVE';

const STATUS_LABEL: Record<ScreenStatusValue, string> = {
  ACTIVE: 'In service',
  MAINTENANCE: 'Maintenance',
  INACTIVE: 'Out of use',
};

const STATUS_TONE: Record<ScreenStatusValue, 'success' | 'warning' | 'neutral'> = {
  ACTIVE: 'success',
  MAINTENANCE: 'warning',
  INACTIVE: 'neutral',
};

/** What each state actually does, stated in the confirmation so nobody has to guess. */
const STATUS_EFFECT: Record<ScreenStatusValue, string[]> = {
  ACTIVE: ['New shows can be scheduled on this screen again.'],
  MAINTENANCE: [
    'New shows cannot be scheduled on this screen.',
    'Shows already scheduled are NOT cancelled — they stay on sale and need your review.',
    'Nothing is refunded and no customer is notified by this change.',
  ],
  INACTIVE: [
    'The screen cannot be used for any new scheduling.',
    'Shows already scheduled are NOT cancelled.',
    'All past bookings and history are kept.',
  ],
};

interface ScreenDraft {
  name: string;
  screenType: string;
  capacity: string;
}

const emptyDraft: ScreenDraft = { name: '', screenType: '2D', capacity: '' };

export default function CinemaDetailPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();

  const cinemaQ = useQuery({ queryKey: ['cinema', id], queryFn: () => api.cinemas.get(id) });
  const screensQ = useQuery({
    queryKey: ['cinema', id, 'screens'],
    queryFn: () => api.cinemas.screens(id),
  });

  const [form, setForm] = useState({
    name: '',
    brand: '',
    city: '',
    timezone: '',
    address: '',
    latitude: '',
    longitude: '',
  });
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  /* What was pasted, kept as typed so a partial paste is not silently rewritten mid-keystroke. */
  const [geoPaste, setGeoPaste] = useState('');

  useEffect(() => {
    const c = cinemaQ.data;
    if (c)
      setForm({
        name: c.name,
        brand: c.brand ?? '',
        city: c.city,
        timezone: c.timezone ?? '',
        address: c.address ?? '',
        latitude: c.latitude != null ? String(c.latitude) : '',
        longitude: c.longitude != null ? String(c.longitude) : '',
      });
  }, [cinemaQ.data]);

  const setField = (key: keyof typeof form, value: string) =>
    setForm((f) => ({ ...f, [key]: value }));

  /*
    -- WHERE THE CINEMA IS COMES FROM ITS VENUE ----------------------------------------------
    This card used to ask for the cinema's own city, street address and map pin, while the
    venue it sits in had its own city and address too: two forms for one building, free to
    disagree, and the cinema's copy was the one nobody else edited. A cinema in a venue now
    shows the venue's location and links to the venue to change it; the server refuses a
    different city or address sent here. Only a cinema never linked to a venue (an old row)
    still edits its own.
  */
  const linkedVenue = cinemaQ.data?.venueId ? (cinemaQ.data.venue ?? null) : null;
  const ownLocation = !cinemaQ.data?.venueId;

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (form.name.trim().length < 2) e.name = 'Name must be at least 2 characters.';
    if (ownLocation && !form.city.trim()) e.city = 'City is required.';
    return e;
  };

  const save = useMutation({
    mutationFn: () => {
      const body: Partial<CinemaBody> = ownLocation
        ? {
            name: form.name.trim(),
            brand: form.brand.trim() || undefined,
            city: form.city.trim(),
            timezone: form.timezone.trim() || undefined,
            address: form.address.trim() || undefined,
            latitude: form.latitude ? Number(form.latitude) : undefined,
            longitude: form.longitude ? Number(form.longitude) : undefined,
          }
        : // Only what this card still edits. The location is the venue's.
          { name: form.name.trim(), brand: form.brand.trim() || undefined };
      return api.cinemas.update(id, body);
    },
    onSuccess: () => {
      toast.push('Cinema updated.', 'success');
      qc.invalidateQueries({ queryKey: ['cinema', id] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const submit = () => {
    const errs = validate();
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) return;
    save.mutate();
  };

  // Screen dialog state (add + edit share one dialog).
  const [screenOpen, setScreenOpen] = useState(false);
  const [editingScreen, setEditingScreen] = useState<Screen | null>(null);
  const [draft, setDraft] = useState<ScreenDraft>(emptyDraft);
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<Screen | null>(null);

  const openAdd = () => {
    setEditingScreen(null);
    setDraft(emptyDraft);
    setDraftErrors({});
    setScreenOpen(true);
  };
  const openEdit = (s: Screen) => {
    setEditingScreen(s);
    setDraft({ name: s.name, screenType: s.screenType, capacity: String(s.capacity) });
    setDraftErrors({});
    setScreenOpen(true);
  };

  const validateDraft = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (draft.name.trim().length < 1) e.name = 'Name is required.';
    const cap = Number(draft.capacity);
    if (!draft.capacity || !Number.isFinite(cap) || cap < 1)
      e.capacity = 'Capacity must be at least 1.';
    return e;
  };

  const saveScreen = useMutation({
    mutationFn: () => {
      const body: ScreenBody = {
        name: draft.name.trim(),
        screenType: draft.screenType,
        capacity: Number(draft.capacity),
      };
      return editingScreen
        ? api.cinemas.updateScreen(editingScreen.id, body)
        : api.cinemas.addScreen(id, body);
    },
    onSuccess: () => {
      toast.push(editingScreen ? 'Screen updated.' : 'Screen added.', 'success');
      qc.invalidateQueries({ queryKey: ['cinema', id, 'screens'] });
      qc.invalidateQueries({ queryKey: ['cinema', id] });
      setScreenOpen(false);
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const submitScreen = () => {
    const errs = validateDraft();
    setDraftErrors(errs);
    if (Object.keys(errs).length > 0) return;
    saveScreen.mutate();
  };

  /**
   * Take a screen in or out of service.
   *
   * Deliberately its own mutation rather than folded into the edit form: the edit form is
   * about what a screen IS (name, type, capacity), and this is about whether it can be
   * used. Mixing them would let a rename quietly change operational state.
   */
  const [statusTarget, setStatusTarget] = useState<Screen | null>(null);
  const [nextStatus, setNextStatus] = useState<ScreenStatusValue>('MAINTENANCE');
  const [statusReason, setStatusReason] = useState('');

  const changeStatus = useMutation({
    mutationFn: () =>
      api.cinemas.updateScreen(statusTarget!.id, {
        name: statusTarget!.name,
        screenType: statusTarget!.screenType,
        capacity: statusTarget!.capacity,
        status: nextStatus,
        statusReason: statusReason.trim() || undefined,
      }),
    onSuccess: () => {
      toast.push(
        `${statusTarget?.name} is now ${STATUS_LABEL[nextStatus].toLowerCase()}.`,
        'success',
      );
      setStatusTarget(null);
      setStatusReason('');
      qc.invalidateQueries({ queryKey: ['cinema', id, 'screens'] });
    },
    onError: (e) => {
      toast.push(errorMessage(e), 'error');
      // A timeout does not mean the write did not land; re-read rather than guess.
      qc.invalidateQueries({ queryKey: ['cinema', id, 'screens'] });
    },
  });

  const removeScreen = useMutation({
    mutationFn: (screenId: string) => api.cinemas.removeScreen(screenId),
    onSuccess: () => {
      toast.push('Screen removed.', 'success');
      qc.invalidateQueries({ queryKey: ['cinema', id, 'screens'] });
      qc.invalidateQueries({ queryKey: ['cinema', id] });
      setRemoving(null);
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const screenColumns: Column<Screen>[] = [
    {
      key: 'name',
      header: 'Name',
      // The screen's own page: its layouts, its kind and where it is.
      render: (s) => (
        <Link
          href={`/organizer/spaces/${s.id}`}
          className="font-medium text-action-primary underline-offset-2 hover:underline"
        >
          {s.name}
        </Link>
      ),
    },
    { key: 'type', header: 'Type', render: (s) => s.screenType },
    {
      key: 'capacity',
      header: 'Seats',
      /*
        The seats the layout actually sells, once there is one. Before that, the number typed
        when the screen was added, labelled as the plan it is.
      */
      render: (s) =>
        s.bookableSeats != null ? (
          <span className="tabular-nums">{s.bookableSeats}</span>
        ) : (
          <span className="text-text-muted">
            <span className="tabular-nums">{s.capacity}</span> planned
          </span>
        ),
    },
    {
      key: 'status',
      header: 'Status',
      // Text, not a coloured dot: an operator scanning a list of screens must be able to
      // read the state without relying on hue.
      render: (s) => {
        const value = (s.status ?? 'ACTIVE') as ScreenStatusValue;
        const future = s.futureShowsRequiringAttention ?? 0;
        return (
          <span className="flex flex-col gap-0.5">
            <Badge tone={STATUS_TONE[value]}>{STATUS_LABEL[value]}</Badge>
            {value !== 'ACTIVE' && future > 0 ? (
              <span className="text-brand-meta text-text-muted">
                {future} future show{future === 1 ? '' : 's'} need review
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      key: 'actions',
      header: '',
      render: (s) => (
        <div className="flex justify-end gap-2">
          <ButtonLink
            variant="ghost"
            size="sm"
            href={`/organizer/cinemas/${id}/screens/${s.id}/seatmap`}
          >
            Seat map
          </ButtonLink>
          {/* The designer draws a room; this manages the versions the screen has had. */}
          <ButtonLink variant="ghost" size="sm" href={`/organizer/spaces/${s.id}`}>
            Layouts
          </ButtonLink>
          <Button variant="ghost" size="sm" onClick={() => openEdit(s)}>
            Edit
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setStatusTarget(s);
              setNextStatus((s.status ?? 'ACTIVE') === 'ACTIVE' ? 'MAINTENANCE' : 'ACTIVE');
              setStatusReason('');
            }}
            aria-label={`Change status for ${s.name}`}
          >
            Change status
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-status-error"
            onClick={() => setRemoving(s)}
          >
            Remove
          </Button>
        </div>
      ),
    },
  ];

  if (cinemaQ.isError)
    return (
      <ErrorState
        message="We couldn't load this. Please try again."
        onRetry={() => cinemaQ.refetch()}
      />
    );
  if (cinemaQ.isLoading || !cinemaQ.data) return <Skeleton className="h-64 w-full" />;

  const cinema = cinemaQ.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title={cinema.name}
        breadcrumbs={[
          { label: 'Venues & seating', href: '/organizer/venues' },
          { label: cinema.name },
        ]}
      />

      {/*
        The operator's entry points into this cinema, in the order a day is actually run:
        plan the week, work tonight, review what was done. Plain links rather than a new
        navigation pattern — the shell's sidebar is organisation-level, and a cinema is not.
      */}
      <nav aria-label="Cinema operations" className="flex flex-wrap gap-2">
        <ButtonLink href={`/organizer/cinemas/${cinema.id}/onboarding`} variant="secondary">
          Setup
        </ButtonLink>
        <ButtonLink href={`/organizer/cinemas/${cinema.id}/readiness`} variant="secondary">
          Launch readiness
        </ButtonLink>
        <ButtonLink href={`/organizer/cinemas/${cinema.id}/schedule`} variant="secondary">
          Schedule
        </ButtonLink>
        <ButtonLink href={`/organizer/cinemas/${cinema.id}/live`} variant="secondary">
          Live operations
        </ButtonLink>
        <ButtonLink href={`/organizer/cinemas/${cinema.id}/reports`} variant="secondary">
          Override history
        </ButtonLink>
      </nav>

      <Card title="Details">
        <div className="space-y-4">
          <Input
            id="name"
            label="Name"
            value={form.name}
            onChange={(e) => setField('name', e.target.value)}
            error={fieldErrors.name}
          />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/*
              "What is brand?" — asked, fairly, of a box with a one-word label.

              It is the chain a room belongs to: PVR, INOX, Cinepolis. A single independent
              hall has none, which is why it is optional and why the hint says so rather than
              leaving somebody guessing whether they are supposed to invent one.
            */}
            <Input
              id="brand"
              label="Brand (optional)"
              placeholder="e.g. PVR, INOX"
              hint="The chain this venue belongs to, if any. Leave blank for an independent one."
              value={form.brand}
              onChange={(e) => setField('brand', e.target.value)}
            />
            {ownLocation ? (
              <Input
                id="city"
                label="City"
                value={form.city}
                onChange={(e) => setField('city', e.target.value)}
                error={fieldErrors.city}
              />
            ) : null}
          </div>
          {linkedVenue ? (
            <div
              data-testid="cinema-location"
              className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border bg-background-canvas p-3"
            >
              <div className="flex min-w-0 items-start gap-2">
                <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-text-muted" aria-hidden />
                <div className="min-w-0">
                  <p className="text-brand-ui font-medium text-text-primary">
                    Location from {linkedVenue.name ?? 'its venue'}
                  </p>
                  <p className="break-words text-brand-meta text-text-secondary [overflow-wrap:anywhere]">
                    {linkedVenue.city
                      ? venueAddressLine({
                          city: linkedVenue.city,
                          address: linkedVenue.address ?? null,
                          region: linkedVenue.region,
                          country: linkedVenue.country,
                        })
                      : cinema.city}
                  </p>
                  <p className="mt-1 text-brand-meta text-text-muted">
                    The address, city and time zone are the venue&apos;s. Change them on the venue
                    and this cinema follows.
                  </p>
                </div>
              </div>
              <ButtonLink
                href={`/organizer/venues?edit=${cinema.venueId}`}
                variant="outline"
                size="sm"
                icon={Pencil}
              >
                Edit venue
              </ButtonLink>
            </div>
          ) : null}
          {ownLocation ? (
            <Input
              id="address"
              label="Street address"
              hint="Just the street and area. The city is set above."
              value={form.address}
              onChange={(e) => setField('address', e.target.value)}
            />
          ) : null}
          {/*
            ── COORDINATES, WITHOUT ASKING ANYONE TO KNOW THEM ─────────────────────────
            Two empty boxes labelled Latitude and Longitude. Nobody has those to hand, and
            somebody who goes to find them arrives with a string like "17.3850° N, 78.4867° E"
            — which is not what either box wants, and which fails silently as an unparsed
            number rather than telling them.

            Three things fix it without a maps API key and without sending a venue's address
            to a third party on every keystroke:

              · Paste anything. A Google Maps URL, a "lat, lng" pair, a degrees-and-direction
                string — all get parsed into the two fields.
              · A link that opens a map search for the address already typed above, so
                "find it" is one click rather than a separate task.
              · The pair shown back as a link, so what was entered can be checked on a map
                instead of trusted.

            Coordinates stay OPTIONAL. They order search results by distance; nothing about
            selling a ticket depends on them.
          */}
          {ownLocation ? (
            <div className="space-y-3 rounded-md border border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-brand-meta font-medium text-text-secondary">
                  Map location (optional)
                </p>
                <a
                  href={`https://www.google.com/maps/search/${encodeURIComponent(
                    [form.name, form.address, form.city].filter(Boolean).join(', '),
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-brand-meta font-medium text-action-primary underline underline-offset-2"
                >
                  Find this venue on a map
                </a>
              </div>
              <Input
                id="geo-paste"
                label="Paste a location"
                placeholder="17.3850, 78.4867 — or paste a Google Maps link"
                hint="Anything with coordinates in it. We pull the two numbers out."
                value={geoPaste}
                onChange={(e) => {
                  const raw = e.target.value;
                  setGeoPaste(raw);
                  const found = parseCoordinates(raw);
                  if (!found) return;
                  setField('latitude', String(found.latitude));
                  setField('longitude', String(found.longitude));
                }}
              />
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Input
                  id="latitude"
                  label="Latitude"
                  inputMode="decimal"
                  value={form.latitude}
                  onChange={(e) => setField('latitude', e.target.value)}
                />
                <Input
                  id="longitude"
                  label="Longitude"
                  inputMode="decimal"
                  value={form.longitude}
                  onChange={(e) => setField('longitude', e.target.value)}
                />
              </div>
              {form.latitude && form.longitude && (
                <a
                  href={`https://www.google.com/maps?q=${encodeURIComponent(
                    `${form.latitude},${form.longitude}`,
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block text-brand-meta font-medium text-action-primary underline underline-offset-2"
                >
                  Check this pin on a map
                </a>
              )}
            </div>
          ) : null}
          <Button loading={save.isPending} onClick={submit}>
            Save changes
          </Button>
        </div>
      </Card>

      {/*
        The five seating words, once, where the screens (this cinema's spaces) are listed: each
        screen below gets a layout, and the layout is what a session sells from.
      */}
      <SeatingExplainer current="space" />

      <Card
        title="Screens"
        action={
          <Button size="sm" onClick={openAdd}>
            Add screen
          </Button>
        }
      >
        <DataTable
          columns={screenColumns}
          rows={screensQ.data}
          loading={screensQ.isLoading}
          error={screensQ.isError ? "We couldn't load screens. Please try again." : undefined}
          onRetry={() => screensQ.refetch()}
          rowKey={(s) => s.id}
          empty={
            <div className="p-8 text-center text-text-muted">
              No screens yet. Add a screen, then give it a layout from a template.
            </div>
          }
        />
      </Card>

      <Dialog
        open={screenOpen}
        onClose={() => setScreenOpen(false)}
        title={editingScreen ? 'Edit screen' : 'Add screen'}
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => setScreenOpen(false)}
              disabled={saveScreen.isPending}
            >
              Cancel
            </Button>
            <Button loading={saveScreen.isPending} onClick={submitScreen}>
              {editingScreen ? 'Save screen' : 'Add screen'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Input
            id="screenName"
            label="Name"
            autoFocus
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            error={draftErrors.name}
          />
          <Select
            id="screenType"
            label="Screen type"
            value={draft.screenType}
            onChange={(e) => setDraft({ ...draft, screenType: e.target.value })}
          >
            {SCREEN_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select>
          <Input
            id="screenCapacity"
            label="Capacity"
            type="number"
            min={1}
            value={draft.capacity}
            onChange={(e) => setDraft({ ...draft, capacity: e.target.value })}
            error={draftErrors.capacity}
          />
        </div>
      </Dialog>

      <Dialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title="Remove screen?"
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => setRemoving(null)}
              disabled={removeScreen.isPending}
            >
              Cancel
            </Button>
            <Button
              loading={removeScreen.isPending}
              onClick={() => removing && removeScreen.mutate(removing.id)}
            >
              Remove
            </Button>
          </>
        }
      >
        This permanently removes the screen {removing ? `"${removing.name}"` : ''} from{' '}
        {cinema.name}. This cannot be undone.
      </Dialog>

      {/*
        Taking a screen out of service is high-impact but NOT destructive, and the dialog
        says so explicitly. The single most important sentence here is that existing shows
        are not cancelled — an operator who assumes otherwise will not go and deal with them.
      */}
      <Dialog
        open={!!statusTarget}
        onClose={() => setStatusTarget(null)}
        title={statusTarget ? `Change status for ${statusTarget.name}` : 'Change status'}
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => setStatusTarget(null)}
              disabled={changeStatus.isPending}
            >
              Cancel
            </Button>
            <Button
              loading={changeStatus.isPending}
              disabled={changeStatus.isPending}
              onClick={() => changeStatus.mutate()}
            >
              {`Set ${STATUS_LABEL[nextStatus]}`}
            </Button>
          </>
        }
      >
        {statusTarget ? (
          <div className="space-y-4">
            <div>
              <label htmlFor="screen-status" className="mb-1 block text-brand-ui font-medium">
                New status
              </label>
              <Select
                id="screen-status"
                value={nextStatus}
                onChange={(e) => setNextStatus(e.target.value as ScreenStatusValue)}
              >
                <option value="ACTIVE">{STATUS_LABEL.ACTIVE}</option>
                <option value="MAINTENANCE">{STATUS_LABEL.MAINTENANCE}</option>
                <option value="INACTIVE">{STATUS_LABEL.INACTIVE}</option>
              </Select>
            </div>

            {(statusTarget.futureShowsRequiringAttention ?? 0) > 0 && nextStatus !== 'ACTIVE' ? (
              <p className="rounded-md bg-status-warning/10 p-3 text-brand-ui" role="alert">
                <strong>
                  {statusTarget.name} has {statusTarget.futureShowsRequiringAttention} future show
                  {statusTarget.futureShowsRequiringAttention === 1 ? '' : 's'}.
                </strong>{' '}
                Changing it to {STATUS_LABEL[nextStatus].toLowerCase()} blocks new scheduling but
                will not cancel them. Review each one and cancel or move it yourself.
              </p>
            ) : null}

            <ul className="list-disc space-y-1 pl-5 text-brand-ui text-text-secondary">
              {STATUS_EFFECT[nextStatus].map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>

            <div>
              <label
                htmlFor="screen-status-reason"
                className="mb-1 block text-brand-ui font-medium"
              >
                Reason (optional)
              </label>
              <Input
                id="screen-status-reason"
                value={statusReason}
                onChange={(e) => setStatusReason(e.target.value)}
                placeholder="e.g. projector replacement"
              />
              <p className="mt-1 text-brand-meta text-text-muted">Recorded in the audit trail.</p>
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
