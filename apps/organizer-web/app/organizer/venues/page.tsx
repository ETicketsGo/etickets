'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useWorkspace } from '@/components/workspace-chrome';
import { Armchair, MapPin, Pencil, Plus, Users } from 'lucide-react';
import {
  api,
  Button,
  ButtonLink,
  Card,
  Dialog,
  IconTile,
  ImageFrame,
  Input,
  LocationFields,
  PageHeader,
  Skeleton,
  StatusPill,
  locationFrom,
  useToast,
  errorMessage,
  venueAddressLine,
  type VenueSpace,
  type LocationValue,
  type Venue,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';
import { homeLocation, venuePayload } from '@/components/venue-fields';
import { sameClock, zoneInWords } from '@eticketsgo/shared-types';
import {
  groupSpacesByVenue,
  spaceCapabilityLabel,
  spaceKindLabel,
  spaceHref,
  spaceLayouts,
} from '../venue-spaces';

/**
 * Venues and the rooms inside them, on one screen.
 *
 * ── WHY THESE WERE EVER TWO SCREENS ────────────────────────────────────────────────
 * A venue is where an event happens. A room is the thing that owns a seat map. They are
 * genuinely different objects, so they were given a section each — and the previous version
 * of this page ended with a card explaining, in prose, that seating plans live in the OTHER
 * section. A product that has to explain its own navigation has already lost the argument.
 *
 * ── AND WHY THE SPLIT WAS WORSE THAN IT LOOKED ─────────────────────────────────────
 * Creating a room does not require a venue: when none is given the API makes one, named
 * after the room. So an organizer who added "Room-1" got a venue called "Room-1" as well,
 * and then saw the same name in two different lists as two unrelated things. Nothing was
 * broken and nothing said what had happened.
 *
 * Nesting the rooms under their venue makes that visible in the only way that really works —
 * by showing it. The room form now offers the venue too, so the next one does not multiply.
 */
const EMPTY = { name: '', city: '', address: '', capacity: '' };

/**
 * One SPACE under its venue, and the layout inside it.
 *
 * The three levels the console exists to make legible - VENUE -> SPACE -> LAYOUT - are all on
 * screen here. Before this, a venue listed its CINEMAS, so an arena or an auditorium had no
 * way to appear at all.
 */
function SpaceRow({ space }: { space: VenueSpace }) {
  const layouts = spaceLayouts(space);
  return (
    <li
      data-testid="space-row"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md border border-border bg-background-canvas px-3 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-3">
        <IconTile
          icon={space.layout ? Armchair : Users}
          tone={space.layout ? 'teal' : 'blue'}
          size="sm"
        />
        <div className="min-w-0">
          <Link
            href={spaceHref(space)}
            className="break-words rounded-sm font-semibold text-text-primary underline-offset-2 [overflow-wrap:anywhere] hover:text-action-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {space.name}
          </Link>
          <p className="break-words text-brand-meta text-text-muted [overflow-wrap:anywhere]">
            {spaceKindLabel(space)}
            {space.status === 'INACTIVE' ? ' · Out of use' : ''}
          </p>
        </div>
      </div>
      {/*
        What it can SELL, not what it is. "No seating plan yet" tells an organizer why their
        space cannot offer a numbered seat, which a status badge never did.
      */}
      <span className="text-brand-meta font-medium text-text-secondary">
        {spaceCapabilityLabel(space)}
      </span>
      {/*
        THE LAYOUTS, LISTED.

        One space, several configurations - a basketball bowl and an end-stage concert are the
        same room set up two ways. Naming only one of them would describe half the building,
        and this is the page where an operator checks what their venue can actually do.
      */}
      {layouts.length > 1 && (
        <ul className="w-full space-y-1 pl-1">
          {layouts.map((l) => (
            <li
              key={l.id}
              data-testid="space-layout"
              className="flex items-center gap-2 text-brand-meta text-text-secondary"
            >
              <span aria-hidden className="h-1 w-1 shrink-0 rounded-full bg-text-muted" />
              <span className="font-medium text-text-primary">{l.name}</span>
              <span className="text-text-muted">
                {l.layoutKind === 'SECTIONED' ? 'blocks' : 'a grid'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export default function VenuesPage() {
  const { activeOrg } = useOrg();
  const { doesFilmBusiness } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();

  const venues = useQuery({
    queryKey: ['venues', activeOrg.id],
    queryFn: () => api.venues.list(activeOrg.id),
  });
  /*
    SPACES, not cinemas. A space is the bookable thing; being a cinema screen is one fact
    about it. Asked for the whole organization in one request rather than per venue, so a
    console with ten venues is not ten round trips deep before it can draw.
  */
  const rooms = useQuery({
    queryKey: ['venue-spaces', activeOrg.id],
    queryFn: () => api.venues.allSpaces(activeOrg.id),
  });

  // The rule, and the reasons for it, live in `venue-rooms.ts` where a test can reach them.
  const grouped = useMemo(
    () => groupSpacesByVenue(venues.data ?? [], rooms.data ?? []),
    [venues.data, rooms.data],
  );

  const [editing, setEditing] = useState<Venue | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(EMPTY);
  /*
    Where the venue is, kept apart from the rest of the form because the three fields depend
    on each other: the country decides which subdivisions exist and which clocks are plausible.
  */
  const [where, setWhere] = useState<LocationValue>({ country: 'India', region: '', timezone: '' });

  /* Why the last save was refused, said inside the dialog where the organizer is looking. */
  const [saveError, setSaveError] = useState<string | null>(null);
  const openCreate = () => {
    setForm(EMPTY);
    /*
      Opens on the organization's own country (or where its venues are), never on a bare
      browser guess - that guess is how Warangal venues were saved in the United States.
    */
    setWhere(homeLocation(activeOrg.registeredCountry, venues.data ?? []));
    setSaveError(null);
    setCreating(true);
  };
  const openEdit = (v: Venue) => {
    setForm({
      name: v.name,
      city: v.city,
      address: v.address ?? '',
      capacity: v.capacity != null ? String(v.capacity) : '',
    });
    setWhere(locationFrom(v));
    setSaveError(null);
    setEditing(v);
  };
  const close = () => {
    setCreating(false);
    setEditing(null);
  };

  /*
    Arriving from "Add venue" on the setup checklist opens the form.

    That link used to point at the onboarding page itself — the page the organizer was
    already on — so the button did nothing at all. Landing on a list and having to find the
    button again would be an improvement and still not what was asked for; this lands on the
    open form.
  */
  const params = useSearchParams();
  const wantsNew = params.get('new') === '1';
  useEffect(() => {
    if (wantsNew) openCreate();
    // Runs for the query parameter, not on every render: reopening the dialog after somebody
    // closed it would make it impossible to dismiss.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsNew]);
  /*
    "Edit venue" from a cinema's page lands here with the venue's form open: a cinema's
    location IS its venue's, and this is the one place it is edited.
  */
  const wantsEdit = params.get('edit');
  const editTarget = venues.data?.find((v) => v.id === wantsEdit);
  useEffect(() => {
    if (editTarget) openEdit(editTarget);
    // Once per arrival, for the same reason as `new=1` above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editTarget?.id]);

  /*
    Blank optional fields are sent as undefined, not ''. An empty address box means "I did
    not fill this in", and writing an empty string over an address somebody entered earlier
    would silently destroy it.
  */
  /*
    THE one venue payload, shared with event creation and onboarding. Each of those used to
    build its own and each omitted something different - address here, region and timezone
    there - so the same action produced a different venue depending on the door.
  */
  const payload = () =>
    venuePayload({
      name: form.name,
      city: form.city,
      address: form.address,
      capacity: form.capacity,
      where,
    });

  const save = useMutation({
    mutationFn: () =>
      editing
        ? api.venues.update(editing.id, payload())
        : api.venues.create({ organizationId: activeOrg.id, ...payload() }),
    onSuccess: (saved) => {
      // Only an edit says it; a newly added venue has no sessions to keep.
      const kept = (saved as { sessionsKeptLocalTime?: number }).sessionsKeptLocalTime ?? 0;
      toast.push(
        editing
          ? kept > 0
            ? `Venue updated. ${kept} session${kept === 1 ? '' : 's'} kept ${
                kept === 1 ? 'its' : 'their'
              } local start time in the new time zone.`
            : 'Venue updated.'
          : 'Venue added.',
        'success',
      );
      close();
      qc.invalidateQueries({ queryKey: ['venues', activeOrg.id] });
      qc.invalidateQueries({ queryKey: ['venue-spaces', activeOrg.id] });
    },
    onError: (e) => {
      setSaveError(errorMessage(e));
      toast.push(errorMessage(e), 'error');
    },
  });

  /*
    Said BEFORE saving: a new clock for a venue is not a label change. Sessions nobody has
    bought from keep their local start time; a venue with sales keeps its clock (the server
    refuses, and the reason shows here).
  */
  const clockChanging =
    !!editing?.timezone && !!where.timezone && !sameClock(editing.timezone, where.timezone);

  const valid = form.name.trim().length > 0 && form.city.trim().length > 0;
  const loading = venues.isLoading || rooms.isLoading;
  const failed = venues.isError || rooms.isError;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Venues & seating"
        description="Where your events happen, and the spaces inside them. A seating plan belongs to a space."
        action={
          <div className="flex gap-2">
            <ButtonLink href="/organizer/spaces/new" variant="outline">
              New space
            </ButtonLink>
            <Button onClick={openCreate}>New venue</Button>
          </div>
        }
      />

      {/*
        The way in for somebody setting up a cinema.

        Films left the sidebar for organizations that do no film business, which is most of them -
        an unexplained "Movies" section read as something they had failed to set up. The risk in
        hiding it was that a cinema operator on day one would have nowhere to begin, so the
        beginning lives here, where anybody setting up screens and seat maps already is. It
        disappears once they have a film, because by then the sidebar carries it.
      */}
      {!doesFilmBusiness && (
        <Card>
          <p className="text-brand-ui text-text-secondary">
            <span className="font-medium text-text-primary">Showing films?</span> Add a movie and
            your screens become showtimes, with seat maps and film listings.{' '}
            <Link
              href="/organizer/movies"
              className="font-medium text-action-primary underline-offset-2 hover:underline"
            >
              Set up films
            </Link>
          </p>
        </Card>
      )}

      {loading && <Skeleton className="h-40 w-full" />}

      {failed && !loading && (
        <Card>
          <p className="text-brand-ui text-text-secondary">
            We couldn’t load this. Please try again.
          </p>
          <Button
            variant="outline"
            className="mt-3"
            onClick={() => {
              venues.refetch();
              rooms.refetch();
            }}
          >
            Retry
          </Button>
        </Card>
      )}

      {!loading && !failed && grouped.venues.length === 0 && grouped.orphans.length === 0 && (
        <Card>
          <p className="text-brand-ui text-text-secondary">
            No venues yet. Add the hall, theatre or ground where your events take place — you pick
            one for every event you create. If you sell numbered seats, add a space inside it and
            draw the seating plan there.
          </p>
        </Card>
      )}

      {/*
        Two columns once each card still has room for a space's name AND its seating summary
        on one line. One column of 30 venues was a 7,500px scroll at 1440 with the right half
        of every card empty; the cards are independent, so nothing is lost by reading them
        across as well as down. Narrower than that, it stays one column.
      */}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 min-[85em]:grid-cols-2">
        {!loading &&
          !failed &&
          grouped.venues.map(({ venue, spaces: inside, seatedCount }) => {
            return (
              <Card key={venue.id} padding="sm">
                {/*
                  A stable hook for the end-to-end tests. They used to address table cells
                  and rows; this page has neither any more, and pinning them to the div
                  nesting instead would break on the next styling change.
                */}
                <div data-testid="venue-card" className="flex min-w-0 items-start gap-3 sm:gap-4">
                  {/*
                    The venue's picture. Venues carry no photo yet, so every one draws the
                    branded placeholder with its own name - artwork that says which venue it is,
                    never a stock photo standing in for the organizer's building. On a phone
                    the frame is a small square and the name is left to the heading beside it.
                  */}
                  <div className="w-16 shrink-0 sm:w-44">
                    <ImageFrame
                      alt=""
                      ratio="3:2"
                      category="venue"
                      placeholderLabel={venue.name}
                      rounded="md"
                      className="max-sm:aspect-square max-sm:[&_[data-placeholder]>span:last-child]:hidden"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                      <h3 className="min-w-0 break-words font-brand-display text-brand-title font-semibold text-text-primary [overflow-wrap:anywhere]">
                        {venue.name}
                      </h3>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="!h-8 shrink-0 !px-2.5 !text-brand-meta"
                        onClick={() => openEdit(venue)}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden />
                        Edit venue
                      </Button>
                    </div>
                    <p className="mt-0.5 flex min-w-0 items-start gap-1.5 text-brand-meta text-text-secondary">
                      <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden />
                      <span className="min-w-0 break-words">{venueAddressLine(venue)}</span>
                    </p>
                    {/*
                      Said on the venue, because "3 spaces" and "3 spaces, 1 of which can sell a
                      numbered seat" are different facts, and only the second one tells an
                      organizer whether they are ready to sell reserved seating here.
                    */}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <StatusPill tone={seatedCount > 0 ? 'primary' : 'neutral'} size="sm">
                        {inside.length === 0
                          ? 'No spaces'
                          : `${inside.length} space${inside.length === 1 ? '' : 's'}${
                              seatedCount > 0
                                ? `, ${seatedCount} with a seating plan`
                                : ', none with a seating plan yet'
                            }`}
                      </StatusPill>
                      {venue.capacity != null ? (
                        <StatusPill tone="neutral" size="sm" dot={false}>
                          Seats about {venue.capacity.toLocaleString()}
                        </StatusPill>
                      ) : null}
                    </div>
                  </div>
                </div>

                <div className="mt-4">
                  {inside.length > 0 ? (
                    <ul className="space-y-2">
                      {inside.map((space) => (
                        <SpaceRow key={space.id} space={space} />
                      ))}
                    </ul>
                  ) : (
                    /*
                      Said here rather than left blank. "No spaces" is not a fault - a lawn or a
                      stadium terrace sells fine without one - so this states the consequence
                      and lets the organizer decide, instead of reading as something undone.
                    */
                    <p className="text-brand-meta text-text-secondary">
                      No spaces here yet. Add a cinema screen, a hall, an arena or a standing floor.
                    </p>
                  )}
                  {/*
                    Carries the venue, so the space joins this one instead of quietly creating a
                    second venue with the same name.
                  */}
                  <ButtonLink
                    href={`/organizer/spaces/new?venueId=${venue.id}`}
                    variant="tinted"
                    size="sm"
                    icon={Plus}
                    className="mt-3 !h-8"
                  >
                    Add a space here
                  </ButtonLink>
                </div>
              </Card>
            );
          })}
      </div>

      {!loading && !failed && grouped.orphans.length > 0 && (
        <Card title="Spaces not linked to a venue">
          <p className="mb-3 text-brand-meta text-text-secondary">
            These work, and their events still sell. Linking them to a venue keeps the public
            listing’s address and city right.
          </p>
          <ul className="space-y-2">
            {grouped.orphans.map((space) => (
              <SpaceRow key={space.id} space={space} />
            ))}
          </ul>
        </Card>
      )}

      <Dialog
        open={creating || !!editing}
        onClose={close}
        title={editing ? 'Edit venue' : 'New venue'}
        footer={
          <>
            <Button variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>
              {editing ? 'Save changes' : 'Add venue'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input
            id="venueName"
            label="Name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <Input
            id="venueCity"
            label="City"
            value={form.city}
            onChange={(e) => setForm({ ...form, city: e.target.value })}
          />
          <LocationFields
            idPrefix="venue"
            value={where}
            onChange={setWhere}
            countryHint="Sets the currency you sell in and the tax rules that apply."
          />
          {clockChanging && editing ? (
            <p
              data-testid="venue-clock-change"
              className="rounded-md border border-border bg-background-subtle p-3 text-brand-meta text-text-secondary"
            >
              You are moving this venue from {zoneInWords(editing.timezone)} to{' '}
              {zoneInWords(where.timezone)}. Sessions here that have not sold keep their local start
              time. If any session here has tickets sold, the time zone cannot be changed.
            </p>
          ) : null}
          {/*
            "Street address", not "Address".

            Labelled "Address", this box invites the whole address - and the city, state and
            country are asked separately just above it, so a listing came out reading
            "Worli, Mumbai, MH, Mumbai, India". The page that prints it now tolerates the
            repeat, because venues already entered cannot be relabelled; this stops new ones
            being typed that way.
          */}
          <Input
            id="venueAddress"
            label="Street address (optional)"
            hint="Just the street and area. The city, state and country are set above."
            value={form.address}
            onChange={(e) => setForm({ ...form, address: e.target.value })}
          />
          <Input
            id="venueCapacity"
            label="Capacity (optional)"
            type="number"
            hint="Roughly how many people fit. Used for reporting, not for limiting sales."
            value={form.capacity}
            onChange={(e) => setForm({ ...form, capacity: e.target.value })}
          />
          {saveError ? (
            <p
              ref={(el) => el?.scrollIntoView({ block: 'nearest' })}
              role="alert"
              data-testid="venue-save-error"
              className="rounded-md border border-status-error/40 bg-status-error/10 p-3 text-brand-ui text-text-primary"
            >
              {saveError}
            </p>
          ) : null}
        </div>
      </Dialog>
    </div>
  );
}
