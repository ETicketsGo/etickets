import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { Role, SessionStatus, marketFor, regionZone, venueZone } from '@eticketsgo/shared-types';
import { DEFAULT_CINEMA_TIMEZONE } from '@eticketsgo/validation';
import type {
  CreateCinemaInput,
  CreateScreenInput,
  UpdateCinemaInput,
  UpdateScreenInput,
} from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { AuditService } from '../audit/audit.service';
import { requireSpaceOrganizationId } from '../spaces/space-owner';

const ORGANIZER_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];

/** The three fields that make up a cinema's legal type. Only the platform team sets them. */
const LEGAL_TYPE_FIELDS = ['localBodyType', 'cinemaFormat', 'climateType'] as const;

/**
 * Refuse an organizer's attempt to set the cinema's legal type.
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * Local body, format and cooling pick the row of a state rate order a cinema is priced under:
 * an Andhra Pradesh multiplex in a Municipal Corporation may charge Rs 150 for a regular seat,
 * one in a Gram Panchayat less. No organizer screen offered these fields, but this API took them
 * from any organizer, so an exhibitor could choose its own price limit with one request. They
 * are now set by the platform team (`PATCH /admin/cinemas/:id/legal-type`, audited) and refused
 * here, out loud: dropping them in silence would tell the caller it had worked.
 */
function refuseLegalType(input: Partial<Record<(typeof LEGAL_TYPE_FIELDS)[number], unknown>>) {
  const sent = LEGAL_TYPE_FIELDS.filter((f) => input[f] !== undefined);
  if (sent.length === 0) return;
  throw new AppException(
    ErrorCodes.FORBIDDEN,
    "A cinema's legal type (local body, format and cooling) decides its price limit, so only " +
      "ETicketsGo can set it. Ask ETicketsGo to change it from the cinema's launch readiness page.",
    HttpStatus.FORBIDDEN,
    { reason: 'LEGAL_TYPE_SET_BY_PLATFORM', fields: sent },
  );
}

@Injectable()
export class CinemasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    // Optional so existing specs constructing this service with two arguments keep working.
    @Optional() private readonly audit?: AuditService,
  ) {}

  private async loadOwnedCinema(user: RequestUser, id: string, roles = ORGANIZER_ROLES) {
    const cinema = await this.prisma.cinema.findUnique({ where: { id } });
    if (!cinema)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Cinema not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, cinema.organizationId, roles);
    return cinema;
  }

  private async loadOwnedScreen(user: RequestUser, id: string, roles = ORGANIZER_ROLES) {
    const screen = await this.prisma.screen.findUnique({
      where: { id },
      include: {
        venue: { select: { organizationId: true } },
        cinema: { select: { organizationId: true } },
      },
    });
    if (!screen)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Screen not found.', HttpStatus.NOT_FOUND);
    /*
      The VENUE owns the space now; the cinema is consulted only for a row an older instance
      wrote. A space with neither owner cannot be authorized, and `requireSpaceOrganizationId`
      throws rather than handing back something that would pass a membership check.
    */
    await this.access.assertMember(user, requireSpaceOrganizationId(screen), roles);
    return screen;
  }

  async create(user: RequestUser, organizationId: string, input: CreateCinemaInput) {
    await this.access.assertMember(user, organizationId, ORGANIZER_ROLES);
    refuseLegalType(input);
    let parentVenue: {
      timezone: string | null;
      country: string | null;
      region: string | null;
    } | null = null;
    if (input.venueId) {
      const venue = await this.prisma.venue.findUnique({ where: { id: input.venueId } });
      parentVenue = venue;
      if (!venue || venue.organizationId !== organizationId) {
        throw new AppException(
          ErrorCodes.NOT_FOUND,
          'Venue not found for this organization.',
          HttpStatus.NOT_FOUND,
        );
      }
    }
    /*
      A cinema with no venue gets one of its own, made from its own details.

      This is not bookkeeping. `ensureMovieEvent` needs a venue to hang the movie Event on,
      and when the cinema has none it falls back to ANY venue in the organization — or
      refuses with "No venue is available for this organization." if there are none.

      That refusal is what a brand-new theater actually hits. Found by running the
      onboarding path end to end on a fresh organization: cinema created, screen created,
      layout published, film published, and then scheduling the first show fails naming a
      concept the operator has never seen, cannot create (there is no venue endpoint in this
      API), and which no readiness check mentions. The onboarding checklist went green over
      a cinema that could not sell a ticket.

      Creating the venue here also stops the fallback being load-bearing. Borrowing another
      city's venue record is worse than the error: a Bengaluru show would be filed against a
      Mumbai venue and the public listing would say so.

      Cinemas created before this, and callers passing an explicit `venueId`, are untouched.
    */
    /*
      THE SPACE'S CLOCK COMES FROM WHERE IT IS - never a silent India default.

      The schema used to default every space to Asia/Kolkata when no zone was sent, so a Boise
      or Sydney space created without one ran on Indian time (and the organizer console never
      sent one). Now: the zone given; else the venue's own zone, or its country's only zone, or
      the zone its state keeps; else, for a country with several zones and no state to settle
      it, a clear refusal - guessing between Eastern and
      Pacific is how a 19:00 show sells as 16:00. A space with no country at all keeps the old
      default; it cannot be priced anyway (currency fails closed until a country is set).
    */
    const where = parentVenue ?? {
      timezone: null,
      country: input.country ?? null,
      region: input.region ?? null,
    };
    // The state settles it where the country does not: Idaho keeps Boise time, Ontario Toronto's.
    const timezone =
      input.timezone ??
      venueZone(where.timezone, where.country) ??
      regionZone(where.country, where.region);
    if (!timezone && marketFor(where.country)) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `${marketFor(where.country)!.name} has more than one time zone. Choose the venue's time zone.`,
        HttpStatus.BAD_REQUEST,
        { reason: 'TIMEZONE_REQUIRED' },
      );
    }
    const resolvedTimezone = timezone ?? DEFAULT_CINEMA_TIMEZONE;

    const venueId =
      input.venueId ??
      (
        await this.prisma.venue.create({
          data: {
            organizationId,
            name: input.name,
            city: input.city,
            /*
              This Venue is the authoritative place record for every space created under the
              cinema. Copy only answers the operator actually supplied; optional values stay
              null rather than being replaced with the launch market.
            */
            country: input.country,
            region: input.region,
            timezone: resolvedTimezone,
            address: input.address,
          },
          select: { id: true },
        })
      ).id;

    return this.prisma.cinema.create({
      data: {
        organizationId,
        venueId,
        name: input.name,
        brand: input.brand,
        city: input.city,
        address: input.address,
        latitude: input.latitude,
        longitude: input.longitude,
        /*
          Explicitly persisted, and this list is why.

          `create` enumerates its fields rather than spreading `input`, so a new field is
          silently dropped until somebody adds it here — which is exactly what happened: a
          Sydney cinema was created and stored as Asia/Kolkata, because the column default
          filled in for the value the caller actually supplied. It was invisible to every
          India fixture, where the default and the intended value are the same string.
        */
        timezone: resolvedTimezone,
        // Where the cinema is, for the rate order. Its legal type (local body, format, cooling)
        // is not taken from an organizer - see `refuseLegalType` - and an unclassified cinema
        // in a place that prices by it fails closed rather than selling at an unchecked price.
        country: input.country,
        region: input.region,
        district: input.district,
      },
      include: { screens: true },
    });
  }

  async update(user: RequestUser, id: string, patch: UpdateCinemaInput) {
    const cinema = await this.loadOwnedCinema(user, id);
    refuseLegalType(patch);

    /*
      A venue from ANOTHER organization is refused, exactly as `create` refuses one.

      `update` wrote the patch straight through, so a cinema could be re-pointed at any venue id
      its operator could name. The venue is what shows are filed against and what decides the
      country, region and currency they sell in — so this let one tenant hang its cinema, and
      every show scheduled in it, on another tenant's venue record. Answered as "not found"
      rather than "forbidden" so the check cannot be used to confirm a foreign venue id exists.
    */
    if (patch.venueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: patch.venueId },
        select: { organizationId: true },
      });
      if (!venue || venue.organizationId !== cinema.organizationId) {
        throw new AppException(
          ErrorCodes.NOT_FOUND,
          'Venue not found for this organization.',
          HttpStatus.NOT_FOUND,
        );
      }
    }

    /*
      -- A CINEMA IN A VENUE IS WHERE ITS VENUE IS -----------------------------------------------
      Its city, street address, country, state and clock come from the venue, and are edited
      there (the venue edit writes them through to this row). Two forms for one address is how a
      cinema came to say one city while its venue said another. A value that differs from the
      venue's is refused with where to change it; one that matches - what an older console still
      sends back unchanged on every save - is accepted and changes nothing.
    */
    const locationKeys = ['city', 'address', 'country', 'region', 'timezone'] as const;
    if (cinema.venueId && locationKeys.some((k) => patch[k] !== undefined)) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: patch.venueId ?? cinema.venueId },
        select: {
          name: true,
          city: true,
          address: true,
          country: true,
          region: true,
          timezone: true,
        },
      });
      if (venue) {
        const differs = (
          [
            ['city', venue.city],
            ['address', venue.address],
            ['country', venue.country],
            ['region', venue.region],
            ['timezone', venue.timezone],
          ] as const
        ).filter(([key, value]) => {
          const sent = patch[key];
          if (sent === undefined) return false;
          return (sent ?? '').trim() !== (value ?? '').trim() && !(key === 'timezone' && !value);
        });
        if (differs.length > 0) {
          throw new AppException(
            ErrorCodes.VALIDATION_FAILED,
            `This cinema's location comes from its venue, ${venue.name}. Change the ${differs
              .map(([k]) =>
                k === 'address' ? 'street address' : k === 'timezone' ? 'time zone' : k,
              )
              .join(', ')} on the venue under Venues & seating.`,
            HttpStatus.BAD_REQUEST,
            { reason: 'LOCATION_FROM_VENUE', fields: differs.map(([k]) => k) },
          );
        }
        // Matching values are not written: the venue owns them. A venue with no clock yet
        // leaves the cinema's own zone in charge, under the rule below.
        for (const key of locationKeys) {
          if (key === 'timezone' && !venue.timezone) continue;
          delete (patch as Record<string, unknown>)[key];
        }
      }
    }

    /*
      Changing the timezone of a cinema that already has shows is REFUSED.

      Show start times are stored as absolute instants, resolved through the venue's zone at
      the moment they were scheduled. Re-pointing the zone does not move them — it changes
      what those instants are ADVERTISED as. A 10:00 Hyderabad show becomes a 04:30 show if
      the cinema is re-declared as Europe/London, and every ticket already sold now names a
      time the customer will not turn up for.

      Silently reinterpreting them is the one outcome that must not happen, so this refuses
      rather than guessing. Correcting a genuinely wrong zone on a trading cinema is a data
      migration — the sessions have to be re-resolved deliberately — and that is a decision
      for a person, not a side effect of a form save.

      An empty cinema can be corrected freely, which is the case that actually matters during
      onboarding: an operator who picks the wrong zone before scheduling anything can fix it.
    */
    if (patch.timezone !== undefined && patch.timezone !== cinema.timezone) {
      const sessionCount = await this.prisma.eventSession.count({
        where: { screen: { cinemaId: id } },
      });
      if (sessionCount > 0) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `This cinema has ${sessionCount} scheduled show${
            sessionCount === 1 ? '' : 's'
          }. Changing its timezone would re-advertise every one of them at a different local time, including shows that are already sold. Cancel or move them first, or contact support to migrate the schedule.`,
          HttpStatus.CONFLICT,
          { reason: 'TIMEZONE_LOCKED_BY_SHOWS', sessionCount },
        );
      }
    }

    return this.prisma.cinema.update({
      where: { id },
      data: patch,
      include: { screens: true },
    });
  }

  async listForOrg(user: RequestUser, organizationId: string) {
    await this.access.assertMember(user, organizationId);
    return this.prisma.cinema.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      include: { screens: true },
    });
  }

  async getForOrg(user: RequestUser, id: string) {
    await this.loadOwnedCinema(user, id, undefined);
    const cinema = await this.prisma.cinema.findUnique({
      where: { id },
      include: {
        screens: true,
        /*
          The venue's country, because it decides what this room prices in.

          Without it the seat-map editor had nothing to go on and labelled every base-price
          box "₹" — for a cinema anywhere in the world. Only the label was wrong, which is
          precisely why nobody would catch it: the number goes on to be used consistently as
          whatever the venue's currency really is.
        */
        venue: { select: { country: true, region: true } },
      },
    });
    if (!cinema) return cinema;
    /*
      Where the cinema is, read from its VENUE - the one place it is edited. The page says
      "Location from <venue>" and links there rather than offering a second address form.
    */
    const venue = cinema.venueId
      ? await this.prisma.venue.findUnique({
          where: { id: cinema.venueId },
          select: {
            id: true,
            name: true,
            city: true,
            address: true,
            country: true,
            region: true,
            timezone: true,
          },
        })
      : null;
    return {
      ...cinema,
      ...(venue
        ? {
            city: venue.city,
            address: venue.address,
            venue: { ...cinema.venue, ...venue },
          }
        : {}),
    };
  }

  // ─── Screens ───

  /**
   * A cinema's screens, each with the number of future shows on it.
   *
   * The count is included so the operator can be warned BEFORE taking a screen out of
   * service — "Screen 2 has 14 future shows" is the difference between an informed decision
   * and a surprise. Returning it only from the update response would mean showing the
   * consequence after the fact.
   *
   * One grouped query for the whole cinema rather than one per screen.
   */
  async listScreens(user: RequestUser, cinemaId: string) {
    await this.loadOwnedCinema(user, cinemaId, undefined);
    const screens = await this.prisma.screen.findMany({
      where: { cinemaId },
      orderBy: { createdAt: 'asc' },
    });
    if (screens.length === 0) return [];

    const counts = await this.prisma.eventSession.groupBy({
      by: ['screenId'],
      where: {
        screenId: { in: screens.map((s) => s.id) },
        startsAt: { gt: new Date() },
        status: { not: SessionStatus.CANCELLED },
        // An archived event's dates are not upcoming shows.
        event: { status: { not: 'ARCHIVED' } },
      },
      _count: { _all: true },
    });
    const byScreen = new Map(counts.map((c) => [c.screenId, c._count._all]));

    /*
      Whether each screen can actually host a show.

      A screen with no published seat layout cannot take a movie booking — scheduling one is
      refused. Until now nothing said so until the refusal, so the Schedule dialog listed
      every screen identically and the operator picked one by name and hoped. Reported from
      QA as not being able to tell the screens apart.

      One grouped query for the cinema, like the show counts above, rather than one per
      screen.
    */
    /*
      And how many seats that layout actually sells.

      `Screen.capacity` is the number typed when the screen was added. Generating a seat map
      never changed it, so a screen added as "50" and given a 153-seat map still said
      "Capacity 50" - two numbers for one room, and the wrong one in the list. The bookable
      count comes from the published layout itself (aisle positions excluded, as everywhere
      else), newest first if a screen somehow has more than one.
    */
    const published = await this.prisma.seatMap.findMany({
      where: { screenId: { in: screens.map((s) => s.id) }, status: 'PUBLISHED' },
      orderBy: { createdAt: 'desc' },
      select: {
        screenId: true,
        // Bookable at a new session: not an aisle, and not a house seat (held back at every session).
        _count: { select: { seats: { where: { kind: { notIn: ['GAP', 'HOUSE'] } } } } },
      },
    });
    const bookable = new Map<string, number>();
    for (const m of published) {
      if (m.screenId && !bookable.has(m.screenId)) bookable.set(m.screenId, m._count.seats);
    }

    return screens.map((s) => ({
      ...s,
      futureShowsRequiringAttention: byScreen.get(s.id) ?? 0,
      hasSeatMap: bookable.has(s.id),
      bookableSeats: bookable.get(s.id) ?? null,
    }));
  }

  async addScreen(user: RequestUser, cinemaId: string, input: CreateScreenInput) {
    const cinema = await this.loadOwnedCinema(user, cinemaId);
    return this.prisma.screen.create({
      data: {
        cinemaId,
        /*
          The space carries its own venue, and it is the cinema's.

          Without this line every space created after the migration would have a null venue
          while every migrated one had a value - so the invariant would hold for old rows and
          quietly fail for new ones, which is the worst of both. The backfill is not the
          contract; this is.
        */
        venueId: cinema.venueId,
        name: input.name,
        screenType: input.screenType,
        capacity: input.capacity,
        // A screen added to a cinema is a cinema screen, whatever the caller sent.
        kind: 'CINEMA_SCREEN',
      },
    });
  }

  /**
   * Update a screen, including its operational status.
   *
   * A status change deliberately does NOT touch shows already scheduled on the screen.
   * Cancelling a show somebody has paid for must be an explicit, audited, per-show act,
   * never a side effect of marking a room out of service. What the operator gets instead is
   * a COUNT of future shows that now need a decision — surfaced, not acted on.
   */
  async updateScreen(user: RequestUser, id: string, patch: UpdateScreenInput) {
    const screen = await this.loadOwnedScreen(user, id);
    const { statusReason, ...data } = patch;
    if (patch.kind !== undefined) await this.assertKindFits(screen, patch.kind);
    const updated = await this.prisma.screen.update({ where: { id }, data });

    if (patch.status && patch.status !== screen.status) {
      const futureShows = await this.prisma.eventSession.count({
        where: {
          screenId: id,
          startsAt: { gt: new Date() },
          status: { not: SessionStatus.CANCELLED },
          event: { status: { not: 'ARCHIVED' } },
        },
      });
      await this.audit?.record({
        actorUserId: user.id,
        organizationId: requireSpaceOrganizationId(screen),
        action: 'SCREEN_STATUS_CHANGED',
        entityType: 'Screen',
        entityId: id,
        metadata: {
          cinemaId: screen.cinemaId,
          from: screen.status,
          to: patch.status,
          reason: statusReason,
          futureShowsRequiringAttention: futureShows,
        },
      });
      return { ...updated, futureShowsRequiringAttention: futureShows };
    }
    return updated;
  }

  /**
   * A kind may change only to one the space can actually be.
   *
   * Being a cinema screen is a FACT about the row (it has a cinema), so the kind cannot say
   * otherwise in either direction: a cinema's screen stays a cinema screen, and a hall cannot
   * claim to be one without a cinema to show films from. And a space cannot become a standing
   * floor while it still sells numbered seats from a published layout - its sessions would be
   * seated in a space that says it has no seats.
   */
  private async assertKindFits(
    screen: { id: string; cinemaId: string | null },
    kind: NonNullable<UpdateScreenInput['kind']>,
  ) {
    const isCinemaScreen = !!screen.cinemaId;
    if (isCinemaScreen !== (kind === 'CINEMA_SCREEN')) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        isCinemaScreen
          ? 'This is a screen in a cinema, so it stays a cinema screen.'
          : 'Only a screen in a cinema can be a cinema screen. Add a new cinema screen to the venue instead.',
        HttpStatus.BAD_REQUEST,
        { reason: 'SPACE_KIND_MISMATCH' },
      );
    }
    if (kind === 'STANDING') {
      const published = await this.prisma.seatMap.count({
        where: { screenId: screen.id, status: 'PUBLISHED' },
      });
      if (published > 0) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This space has a published seat layout. Archive its layouts before you make it a standing space.',
          HttpStatus.CONFLICT,
          { reason: 'SPACE_HAS_SEATS' },
        );
      }
    }
  }

  /**
   * Delete a space - only one that nothing was ever sold or scheduled in.
   *
   * -- WHY THIS REFUSES ------------------------------------------------------------------
   * This was an unconditional delete, and the cascade behind it is the whole inventory:
   * deleting a Screen deletes its SeatMaps, which delete their Seats, which delete every
   * ShowSeat sold from them - and every session on the screen silently lost its space
   * (`screenId` is SET NULL). A space with sessions, past or future, is history that tickets
   * point at. It can be taken out of use (status INACTIVE), which stops new scheduling and
   * leaves every sold seat exactly where it is.
   */
  async removeScreen(user: RequestUser, id: string) {
    await this.loadOwnedScreen(user, id);
    // A standing space's sessions name it through `standingSpaceId`; they count the same way.
    const sessions = await this.prisma.eventSession.count({
      where: { OR: [{ screenId: id }, { standingSpaceId: id }] },
    });
    if (sessions > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `This space has ${sessions} session${sessions === 1 ? '' : 's'}, so it cannot be deleted. Take it out of use instead: nothing new can be scheduled in it, and tickets already sold stay valid.`,
        HttpStatus.CONFLICT,
        { reason: 'SPACE_HAS_SESSIONS', sessions },
      );
    }
    await this.prisma.screen.delete({ where: { id } });
    return { success: true };
  }
}
