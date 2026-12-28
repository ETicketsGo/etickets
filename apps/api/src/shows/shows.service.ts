import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { feeBackFacts, processingCostPreview } from '../events/event-cancel-impact';
import {
  PROVIDER_COST_PAYMENT_SELECT,
  ProcessingFeePreviewService,
} from '../payments/processing-fee/processing-fee-preview.service';
import { resolveProviderCosts } from '../payments/processing-fee/provider-cost';
import { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import {
  BookingStatus,
  EventStatus,
  type FeeMode,
  ExperienceType,
  NotificationType,
  Role,
  SessionStatus,
  currencyForCountry,
} from '@eticketsgo/shared-types';
import type {
  BulkScheduleShowsInput,
  CopyScheduleInput,
  GenerateSeatMapInput,
  RescheduleShowInput,
  RetimeSessionInput,
  ScheduleShowInput,
  UpdateShowPricingInput,
} from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { SaleEligibilityService } from '../pricing/cinema-policy/sale-eligibility.service';
import { BUYER_SALE_NOT_OPEN } from '../pricing/cinema-policy/sale-eligibility';
import { CinemaPricingPolicyService } from '../pricing/cinema-policy/cinema-pricing-policy.service';
import { AdvertisedPriceService, cardQuoteInputs } from '../pricing/advertised-price.service';
import { ticketTaxCategory } from '../bookings/sale-tax-place';
import type { PriceDisplayMode } from '../pricing/price-display';
import {
  ceilingFrom,
  priceOutsideBand,
  type RegulatoryClass,
} from '../pricing/cinema-policy/class-ceilings';
import { OrgAccessService } from '../tenancy/org-access.service';
import { NotificationService } from '../notifications/notification.service';
import { EventLifecycleNoticeService } from '../notifications/producers/event-lifecycle-notices.service';
import { TransactionalEventPublisher } from '../common/domain-events/transactional-event-publisher';
import { showCancelledEvent } from '../common/domain-events/catalogue/show-events';
import { AppException, ErrorCodes } from '../common/errors';
import { GRID_LAYOUT_MAX_SEATS, checkGridLayoutLimit } from '../spaces/grid-layout-limit';
import { slugify } from '../movies/movies.service';
import { requireCommerceCurrency } from '../common/commerce-currency';
import type { RequestUser } from '../common/decorators';
import {
  DEFAULT_TURNAROUND_MINUTES,
  datesInRange,
  decideSchedule,
  expandSchedule,
  type ScheduleDecision,
  type ShowWindow,
} from './show-scheduling';
import { AuditService } from '../audit/audit.service';
import { InventoryService } from '../inventory/inventory.service';
import { AddOnInventoryService } from '../commerce/addon-inventory.service';
import { expirePendingBooking } from '../inventory/expire-pending-booking';
import { IN_PART_SOLD_UNIT } from '../inventory/whole-rows';
import { resolveEffectiveLayout, type LayoutStatus } from './seat-layout-versioning';
import {
  evaluateOperation,
  type ShowCommitments,
  type ShowOperation,
  type ShowState,
} from './show-operations';
import {
  SHOW_ZONE_SCREEN_SELECT,
  requireSpaceOrganizationId,
  showTimezone,
  spaceOrganizationId,
  spaceTimezone,
  spaceVenueName,
} from '../spaces/space-owner';
import { isPublicOrganizer } from '../organizations/public-organizer';
import { RESTRICTED_VIEW_REASON } from './seat-overrides';
import { asArrangement, asLandmarks } from './seat-layout-document';
import {
  UNDECIDED_DECISION,
  cancellationColumns,
  organizerDecision,
  type CancellationDecision,
} from '../refunds/cancellation-responsibility';

const ORGANIZER_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];

/**
 * Widest schedule window one request may ask for, in local days.
 *
 * A week view needs seven. The ceiling keeps the single grouped seat-count query cheap and
 * stops the endpoint becoming a way to pull an entire season in one call.
 */
export const MAX_SCHEDULE_RANGE_DAYS = 14;

/**
 * Turn a wall-clock date and time in a named zone into an absolute instant.
 *
 * A theater publishes "10:30", not an offset, and that must stay 10:30 locally whatever the
 * server's zone and whichever side of a DST change the date falls on. Naive
 * `new Date(`${date}T${time}`)` uses the SERVER's zone, so a container in UTC would
 * schedule every Indian show 5h30m late.
 *
 * ── WHY TWO PASSES ────────────────────────────────────────────────────────────────
 * The offset has to be measured AT THE ANSWER, and the answer is what we are solving for.
 * A single pass measures it at the wall-clock read as if it were UTC, which is a different
 * instant — and on a DST-transition day the two can sit on opposite sides of the change.
 *
 * Sydney, 2026-10-04, the morning clocks go forward: the first pass measured +11 (the zone
 * had already switched at 02:00 local) and produced 13:30Z, which reads back as 23:30 on
 * OCTOBER 3 — an hour early, on the wrong local day. 00:30 is before the 02:00 jump, so the
 * correct offset is +10. India never observes DST, so nothing in the launch market showed
 * it; the Sydney fixture exists precisely because an India-only fixture cannot.
 *
 * So: estimate, then re-measure the offset at the estimate and correct. One correction is
 * enough for every real zone — offsets change by at most a couple of hours and the second
 * measurement is taken within that distance of the answer. A third pass is run only as a
 * cheap guard, and it converges or we keep the closest candidate.
 *
 * ── THE HOUR THAT DOES NOT EXIST ──────────────────────────────────────────────────
 * On a spring-forward day 02:30 is skipped entirely. No instant reads back as 02:30, so
 * this returns the instant the clock jumps TO — 03:00 local, the same convention as
 * scheduling software people already use. It never throws: refusing to schedule would be a
 * worse answer than the next real minute.
 */
export function zonedWallClockToInstant(date: string, time: string, timeZone: string): Date {
  const naive = new Date(`${date}T${time}:00Z`).getTime();

  /** What `instant` reads as in the zone, expressed as a UTC-epoch of those wall fields. */
  const wallAt = (instant: number): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(instant));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
    return Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') === 24 ? 0 : get('hour'),
      get('minute'),
      get('second'),
    );
  };

  /*
    Two candidates, then decide between them.

    The offset has to be measured AT THE ANSWER, and the answer is what we are solving for.
    Measuring once at the naive instant is right on an ordinary day and wrong on a
    transition day, where the two sit on opposite sides of the change.
  */
  // Candidate 1: offset measured at the naive instant.
  const first = naive - (wallAt(naive) - naive);
  // Candidate 2: offset re-measured AT candidate 1, which is within an offset's distance of
  // the answer. On an ordinary day the two agree and this costs one extra Intl format.
  const secondCandidate = naive - (wallAt(first) - first);

  const firstIsReal = wallAt(first) === naive;
  const secondIsReal = wallAt(secondCandidate) === naive;

  if (firstIsReal && secondIsReal) {
    // AMBIGUOUS — a fall-back day, where this wall-clock time happens twice. Both instants
    // are defensible; take the EARLIER, which is the first time the clock reads it.
    return new Date(Math.min(first, secondCandidate));
  }
  if (firstIsReal) return new Date(first);
  if (secondIsReal) return new Date(secondCandidate);

  /*
    NEITHER is real — a spring-forward gap, where this wall-clock time never happens. There
    is no correct answer, only a least-bad one: take the LATER candidate, which is the
    instant the clock jumps to. 02:30 on a day that skips 02:00-03:00 becomes 03:30.

    Deliberately not an error. An operator picking a time from a dropdown has no way to know
    it will be skipped, and refusing to save is a worse answer than the next real minute.
  */
  return new Date(Math.max(first, secondCandidate));
}

/**
 * The wall-clock time an instant reads as in a given zone, as HH:mm.
 *
 * The inverse of zonedWallClockToInstant, and the reason copying a day is DST-safe: the
 * source show's LOCAL time is recovered and re-resolved against the target date, so a
 * 10:30 show stays 10:30 even if the two dates sit on opposite sides of a clock change.
 * Adding 24h to the UTC instant — the obvious implementation — silently shifts every show
 * by an hour across a transition.
 */
export function instantToZonedWallClock(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(instant);
}

/** The next calendar date LABEL. Label arithmetic, so DST cannot add or drop a day. */
function nextDateLabel(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return new Date(d.getTime() + 24 * 60 * 60_000).toISOString().slice(0, 10);
}

/** Flattens scheduling rejections into a stable, client-readable shape. */
function describeRejections(decision: ScheduleDecision) {
  return decision.rejected.map(({ show, rejection }) => {
    const base = { startsAt: show.startsAt, endsAt: show.endsAt, reason: rejection.reason };
    switch (rejection.reason) {
      case 'OVERLAPS_EXISTING_SHOW':
        return { ...base, detail: rejection.conflictsWith, gapMinutes: rejection.gapMinutes };
      case 'OVERLAPS_PROPOSED_SHOW':
        return { ...base, detail: rejection.conflictsWith, gapMinutes: rejection.gapMinutes };
      case 'DUPLICATE_IN_REQUEST':
        return { ...base, detail: rejection.duplicateOf };
      default:
        return base;
    }
  });
}

/** Shapes one session row for the organizer, shared by both listing endpoints. */
function toShowRow(
  s: {
    id: string;
    startsAt: Date;
    endsAt: Date;
    status: string;
    screenId: string | null;
    screen: {
      id: string;
      name: string;
      venue?: { id: string; name: string } | null;
      cinema?: { id: string; name: string } | null;
    } | null;
    eventId: string;
    event: { movieId: string | null; movie: { title: string } | null };
    ticketTypes?: { salesStartAt: Date | null; salesEndAt: Date | null }[];
  },
  sold: Map<string, number>,
  totals: Map<string, number>,
): ShowRowView {
  const types = s.ticketTypes ?? [];
  // A single unbounded type makes that edge unbounded: if anything is on sale with no
  // start, the show is already open.
  const anyOpenEnded = types.some((t) => t.salesStartAt === null);
  const anyNeverCloses = types.some((t) => t.salesEndAt === null);
  const starts = types.map((t) => t.salesStartAt).filter((d): d is Date => d !== null);
  const ends = types.map((t) => t.salesEndAt).filter((d): d is Date => d !== null);
  return {
    sessionId: s.id,
    eventId: s.eventId,
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    screenId: s.screen?.id ?? null,
    screenName: s.screen?.name ?? null,
    cinemaId: s.screen?.cinema?.id ?? null,
    // The place this show is at, which is the venue.
    cinemaName: s.screen ? spaceVenueName(s.screen) : null,
    movieId: s.event.movieId,
    movieTitle: s.event.movie?.title ?? null,
    status: s.status,
    salesStartAt:
      anyOpenEnded || starts.length === 0
        ? null
        : new Date(Math.min(...starts.map((d) => d.getTime()))),
    salesEndAt:
      anyNeverCloses || ends.length === 0
        ? null
        : new Date(Math.max(...ends.map((d) => d.getTime()))),
    seatsSold: sold.get(s.id) ?? 0,
    seatsTotal: totals.get(s.id) ?? 0,
  };
}

/** The GET/POST seat-map response shape (categories + sections→rows→seats). */
export interface SeatMapView {
  id: string;
  screenId: string;
  name: string | null;
  /**
   * Version identity. A layout is no longer "the" seat map for a screen — it is one version
   * among several, and a caller that cannot tell which one it is holding will eventually
   * render last month's room.
   */
  version: number;
  status: LayoutStatus;
  effectiveFrom: Date | null;
  publishedAt: Date | null;
  clonedFromId: string | null;
  categories: { id: string; name: string; colorHex: string | null; basePriceMinor: number }[];
  sections: {
    id: string;
    name: string;
    rows: {
      id: string;
      label: string;
      seats: {
        id: string;
        label: string;
        colIndex: number;
        seatCategoryId: string;
        kind: string;
      }[];
    }[];
  }[];
}

export interface ShowRowView {
  sessionId: string;
  startsAt: Date;
  endsAt: Date;
  /**
   * Added for the organizer schedule. Without these a day view cannot group shows by
   * screen or render sales state, and would have to infer both — which is how a paused
   * show ends up looking bookable to the person who paused it.
   */
  /**
   * The cinema listing (event) the show belongs to: one per film per venue. Lets the console
   * ask the unified sale state of a film's listings in one request instead of one per show.
   */
  eventId: string;
  screenId: string | null;
  screenName: string | null;
  cinemaId: string | null;
  cinemaName: string | null;
  movieId: string | null;
  movieTitle: string | null;
  status: string;
  /**
   * The show's effective booking window, derived from its ticket types.
   *
   * The window is stored per TicketType, but an operator asks about the SHOW: "can anyone
   * buy a seat for this yet". So the earliest open and the latest close across its types
   * are reported, and a type with no bound makes that side unbounded — if anything is
   * already on sale, the show is on sale.
   *
   * Null on both sides means always open, which is what an unconfigured show does today.
   */
  salesStartAt: Date | null;
  salesEndAt: Date | null;
  seatsSold: number;
  seatsTotal: number;
}

/**
 * What to call the thing the audience faces, when a venue has not said.
 *
 * A fallback rather than a default column value: most venues call it exactly this, and the
 * ones that do not ("PITCH", "RING", "ALTAR") set `focalLabel` and this is never consulted.
 */
const DEFAULT_FOCAL_LABEL: Record<string, string> = {
  SCREEN: 'SCREEN',
  STAGE_END: 'STAGE',
  STAGE_THRUST: 'STAGE',
  STAGE_CENTRE: 'STAGE',
  FIELD: 'FIELD',
};

/**
 * The seats a show can actually sell.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * `Seat.kind` distinguishes a real seat from a GAP — an aisle, a pillar, a walkway — and
 * scheduling ignored it completely. Every seat in the layout became an AVAILABLE ShowSeat
 * and counted towards the ticket type's quantity, so a five-gap balcony advertised fifty
 * seats when it had forty-two, and a customer could buy seat A5 and turn up to a corridor.
 * That was reproduced end to end before this was written: the booking succeeded.
 *
 * WHEELCHAIR and COMPANION stay in. They are real seats that somebody sits in; they are
 * merely seats a customer needs to be able to IDENTIFY, which is a rendering concern and
 * handled by returning `kind` to the client.
 */
function sellableSeats<T extends { kind: string }>(seats: T[]): T[] {
  return seats.filter((seat) => seat.kind !== 'GAP');
}

/**
 * The category most of a block's seats are in - the colour the venue map paints the block.
 * Ties go to the category seen first, so the answer is stable between reads.
 */
export function dominantCategoryId(counts: Map<string, number> | undefined): string | null {
  let best: string | null = null;
  let most = 0;
  for (const [id, n] of counts ?? []) {
    if (n > most) {
      best = id;
      most = n;
    }
  }
  return best;
}

/**
 * A session's copy of one layout seat, as it goes on sale.
 *
 * A HOUSE seat is drawn in the layout by the organizer (the box the venue keeps, the seats the
 * desk holds back) and starts every session BLOCKED as a house override - exactly the state an
 * operator would put it in by hand straight after scheduling. Booking holds only AVAILABLE
 * seats, so it needs no change to respect this, and the seat is released per session through
 * the same override path as any other house seat.
 */
function initialShowSeat(sessionId: string, seat: { id: string; kind: string }) {
  if (seat.kind === 'HOUSE') {
    return {
      eventSessionId: sessionId,
      seatId: seat.id,
      status: 'BLOCKED',
      overrideKind: 'HOUSE' as const,
      overrideReason: 'House seat in the seat layout.',
      overrideAt: new Date(),
    };
  }
  /*
    A restricted-view seat (a pillar, the side of a stage) is not sold unless the organizer
    opens it for the event, from the event's seating availability. Buyers of an opened one are
    warned on the seat map before they pay.
  */
  if (seat.kind === 'RESTRICTED_VIEW') {
    return {
      eventSessionId: sessionId,
      seatId: seat.id,
      status: 'BLOCKED',
      overrideKind: 'CLOSED' as const,
      overrideReason: RESTRICTED_VIEW_REASON,
      overrideAt: new Date(),
    };
  }
  return { eventSessionId: sessionId, seatId: seat.id, status: 'AVAILABLE' };
}

/** Show seats per INSERT. The layout editor writes seats in the same size of batch. */
const SHOW_SEAT_INSERT_CHUNK = 2000;

/**
 * A session's seats, written in batches.
 *
 * One statement for a whole stadium (13,776 seats on QA) had the database process killed for
 * memory twice on 2026-12-10 (signal 9 in the Postgres log, at the moment a stadium date was
 * created), and every request in flight - logins included - failed with it. Batches keep each
 * statement small; they run in the caller's transaction, so the date is still all or nothing.
 */
async function createShowSeats(
  tx: Prisma.TransactionClient,
  data: ReturnType<typeof initialShowSeat>[],
): Promise<void> {
  for (let i = 0; i < data.length; i += SHOW_SEAT_INSERT_CHUNK) {
    await tx.showSeat.createMany({ data: data.slice(i, i + SHOW_SEAT_INSERT_CHUNK) });
  }
}

/**
 * The configuration a layout belongs to: the root of its `clonedFromId` chain within one space.
 * Bounded by the map count, and cycle-safe: lineage is a tree, but a corrupt row must not hang
 * a request.
 */
function lineageRoot(
  byId: Map<string, { id: string; clonedFromId: string | null }>,
  id: string,
): string {
  let current = byId.get(id);
  const seen = new Set<string>();
  while (current?.clonedFromId && byId.has(current.clonedFromId) && !seen.has(current.id)) {
    seen.add(current.id);
    current = byId.get(current.clonedFromId);
  }
  return current?.id ?? id;
}

/** What a show operation reads from its event: ownership, plus a cancelled event's decision. */
const SESSION_EVENT_SELECT = {
  organizationId: true,
  movieId: true,
  status: true,
  cancellationResponsibility: true,
  cancellationCostBearer: true,
  cancellationReason: true,
  cancelledByUserId: true,
} as const;

@Injectable()
export class ShowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    // Optional so existing specs that construct this service with two arguments keep
    // working; both fall back to safe defaults.
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly config?: ConfigService,
    /*
      Optional for the same reason `audit` is: dozens of scheduling specs construct this
      service directly with two arguments. A reschedule still works without it -- it simply
      tells nobody, which is exactly what it did before this existed -- and the integration
      tests that matter boot the real module and get the real one.
    */
    @Optional() private readonly notifications?: NotificationService,
    /*
      Optional like the rest: the scheduling suites construct this service directly. Without
      it a cancellation still cancels and the fan-out sweep still finds the untold customers
      from the data -- the event only makes the first of them hear within seconds rather than
      within a minute.
    */
    @Optional() private readonly events?: TransactionalEventPublisher,
    /*
      Releasing the holds of bookings still waiting to pay when a show is cancelled — the same
      strategies the booking sweep releases with. Optional, and last, for the positional test
      harnesses above; a cancellation that finds such bookings asserts they are present
      rather than silently leaving the bookings payable.
    */
    @Optional() private readonly inventory?: InventoryService,
    @Optional() private readonly addOnInventory?: AddOnInventoryService,
    /*
      Whether a buyer can complete a purchase for a show, asked of the rules checkout refuses
      one by. Optional and last, for the positional harnesses; absent, the public summary says
      nothing about it and the storefront behaves as it did before.
    */
    @Optional() private readonly saleEligibility?: SaleEligibilityService,
    /*
      The regulated price limit per seat class, so a price that checkout would refuse is refused
      when it is SET, with the limit named. Optional and last, like the rest: absent, prices are
      stored as before and checkout still refuses an out-of-band sale on its own.
    */
    @Optional() private readonly cinemaPolicies?: CinemaPricingPolicyService,
    /*
      Telling the platform team when an organizer cancels or moves a date of an event they have
      seen. Optional and last, like the rest: absent, nothing is sent, as before.
    */
    @Optional() private readonly lifecycleNotices?: EventLifecycleNoticeService,
    /*
      The provider's fee on each paid booking for the cancel preview, asked of the provider when
      not recorded. Optional and last, like the rest: absent, unrecorded fees are estimated.
    */
    @Optional() private readonly feePreview?: ProcessingFeePreviewService,
    /*
      The all-in price of each seat price for a US show (issue #785). Optional and last, like
      the rest: absent, the seat map shows ticket prices as it always did.
    */
    @Optional() private readonly advertised?: AdvertisedPriceService,
  ) {}

  /**
   * How the seat map shows prices for this show, and - where its market shows them all-in (the
   * US, issue #785) - every face price on the map with its one-ticket all-in price: the face
   * price plus every mandatory fee, from the same calculator the checkout uses. Keyed by the
   * face price because every price the map draws (a category, a block's from/to, a zone) is one
   * of the session's ticket prices. Two ticket types at one face price but taxed differently
   * would quote differently; the map then shows the higher, so it never shows less than the
   * checkout charges. A price whose all-in figure cannot be worked out is left out of the
   * table, and the map shows no number for it (FAIL CLOSED, docs/compliance/US-ALL-IN-PRICING.md).
   */
  private async seatMapPriceDisplay(
    session: {
      ticketTypes: { priceMinor: number; currency: string; taxCategory?: string | null }[];
      event?: {
        id: string;
        organizationId: string;
        feeMode: string;
        taxCategory?: string | null;
        organization?: {
          registeredCountry?: string | null;
          registeredRegion: string | null;
        } | null;
        venue: { country: string | null; region: string | null } | null;
      } | null;
    },
    extraPrices: number[],
  ): Promise<{
    priceDisplayMode: PriceDisplayMode;
    allInPriceMinorByPrice: Record<string, number> | null;
  }> {
    const currency = session.ticketTypes[0]?.currency ?? null;
    // Where the checkout prices this show (`saleTaxPlace`): the venue, else the organizer's
    // registered address.
    const where = session.event ? cardQuoteInputs(session.event, null).place : null;
    const mode = this.advertised ? this.advertised.modeFor(currency, where?.country) : 'itemised';
    if (mode !== 'all_in' || !this.advertised || !session.event || !currency) {
      return { priceDisplayMode: mode, allInPriceMinorByPrice: null };
    }
    const event = session.event;
    // Every (face price, tax category) the map can draw. A price with no ticket type of its own
    // (a category's base price) is taxed as the event is.
    const categoriesByPrice = new Map<number, Set<string | null>>();
    const add = (price: number, category: string | null) =>
      categoriesByPrice.set(price, (categoriesByPrice.get(price) ?? new Set()).add(category));
    for (const t of session.ticketTypes) add(t.priceMinor, ticketTaxCategory(t, event));
    for (const price of extraPrices) {
      if (!session.ticketTypes.some((t) => t.priceMinor === price)) {
        add(price, ticketTaxCategory(null, event));
      }
    }
    const table: Record<string, number> = {};
    for (const [price, categories] of categoriesByPrice) {
      const quotes = await Promise.all(
        [...categories].map((taxCategory) => {
          // The checkout's own place, seller and facts, for a ticket of this tax category.
          const q = cardQuoteInputs(event, { taxCategory });
          return this.advertised!.allInForTicket(
            price,
            event.feeMode as FeeMode,
            currency,
            q.place,
            q.seller,
            q.facts,
          );
        }),
      );
      // Any figure missing: leave the price out so the map shows no number rather than guess.
      if (quotes.every((q): q is number => q !== null)) table[String(price)] = Math.max(...quotes);
    }
    return { priceDisplayMode: mode, allInPriceMinorByPrice: table };
  }

  /** Minimum gap between two shows on one screen. See SHOW_TURNAROUND_MINUTES. */
  private get turnaroundMinutes(): number {
    const configured = this.config?.get<number>('SHOW_TURNAROUND_MINUTES');
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= 0
      ? configured
      : DEFAULT_TURNAROUND_MINUTES;
  }

  /**
   * A screen must be in service before anything new is scheduled or reopened on it.
   *
   * Applies only to NEW commitments. Shows already on a screen that goes into maintenance
   * are deliberately left alone — see updateScreen — because cancelling something people
   * have paid for must never be a side effect of a status change.
   */
  /**
   * A show goes on sale the moment it is scheduled, so the organization must be approved.
   *
   * The film's event is created PUBLISHED (`ensureMovieEvent`) and every session on it is
   * bookable at once. Membership was the only check, so an organization the platform had not
   * approved — or had suspended — could sell tickets straight away, skipping the review an
   * ordinary event goes through. APPROVED is the active state; there is no ACTIVE.
   */
  private async assertOrganizationApproved(organizationId: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { status: true },
    });
    if (org?.status !== 'APPROVED') {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'Your organization has not been approved yet, so its shows cannot go on sale.',
        HttpStatus.FORBIDDEN,
        { organizationStatus: org?.status ?? null },
      );
    }
  }

  private assertScreenUsable(screen: { status: string; name: string }) {
    if (screen.status === 'ACTIVE') return;
    throw new AppException(
      ErrorCodes.CONFLICT,
      screen.status === 'MAINTENANCE'
        ? `${screen.name} is under maintenance and cannot take new shows.`
        : `${screen.name} is not in service.`,
      HttpStatus.CONFLICT,
    );
  }

  /** Loads a screen and authorizes the caller via its cinema's organization. */
  private async loadOwnedScreen(user: RequestUser, screenId: string, roles = ORGANIZER_ROLES) {
    const screen = await this.prisma.screen.findUnique({
      where: { id: screenId },
      include: { cinema: true, venue: true },
    });
    if (!screen)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Screen not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, requireSpaceOrganizationId(screen), roles);
    return screen;
  }

  // ─── Seat maps ───

  async generateSeatMap(
    user: RequestUser,
    screenId: string,
    input: GenerateSeatMapInput,
  ): Promise<SeatMapView> {
    await this.loadOwnedScreen(user, screenId);

    // Still one-shot: this creates the screen's FIRST layout. Changing an existing one goes
    // through clone → edit draft → publish, so a published layout is never mutated under a
    // show that has already sold seats from it.
    const existing = await this.prisma.seatMap.findFirst({ where: { screenId } });
    if (existing) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This screen already has a seat layout. Clone the current version to change it — published layouts are frozen because sold tickets point at their seats.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      The same size rule publishing applies. This endpoint makes a PUBLISHED grid in one call,
      so it skipped the check and could put 48,000 seats in one grid that every buyer's phone
      downloads at once.
    */
    const sellable = input.sections.reduce((sum, section) => {
      const gaps = new Set(
        (section.seatKinds ?? [])
          .filter((k) => k.kind === 'GAP' && section.rowLabels.includes(k.rowLabel))
          .flatMap((k) =>
            k.seats.filter((p) => p <= section.seatsPerRow).map((p) => `${k.rowLabel}|${p}`),
          ),
      );
      return sum + section.rowLabels.length * section.seatsPerRow - gaps.size;
    }, 0);
    const limit = checkGridLayoutLimit('GRID', sellable);
    if (!limit.ok) {
      throw new AppException(ErrorCodes.CONFLICT, limit.reason!, HttpStatus.CONFLICT, {
        reason: 'LAYOUT_TOO_BIG_FOR_GRID',
        seatCount: sellable,
        maxSeats: GRID_LAYOUT_MAX_SEATS,
      });
    }

    const createdAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const seatMap = await tx.seatMap.create({
        data: {
          screenId,
          name: input.name,
          version: 1,
          status: 'PUBLISHED',
          publishedAt: createdAt,
          // In effect immediately: a screen's first layout has nothing to supersede.
          effectiveFrom: createdAt,
        },
      });
      for (const [index, section] of input.sections.entries()) {
        const category = await tx.seatCategory.create({
          data: {
            seatMapId: seatMap.id,
            name: section.categoryName,
            colorHex: section.colorHex,
            basePriceMinor: section.basePriceMinor,
            sortOrder: index,
          },
        });
        const seatSection = await tx.seatSection.create({
          data: { seatMapId: seatMap.id, name: section.name, sortOrder: index },
        });
        /*
          Seats that are not ordinary seats, indexed by row and 1-based position.

          Built once per section rather than searched per seat: a 40-row section at 60 across
          is 2,400 seats, and scanning the override list for each of them turns layout
          generation into an O(seats x overrides) walk for no reason.
        */
        const kindByRow = new Map<string, Map<number, string>>();
        for (const override of section.seatKinds ?? []) {
          const forRow = kindByRow.get(override.rowLabel) ?? new Map<number, string>();
          for (const position of override.seats) forRow.set(position, override.kind);
          kindByRow.set(override.rowLabel, forRow);
        }

        for (const [rowIndex, rowLabel] of section.rowLabels.entries()) {
          const row = await tx.seatRow.create({
            data: { sectionId: seatSection.id, label: rowLabel, sortOrder: rowIndex },
          });
          const overrides = kindByRow.get(rowLabel);
          await tx.seat.createMany({
            data: Array.from({ length: section.seatsPerRow }, (_unused, i) => ({
              seatMapId: seatMap.id,
              rowId: row.id,
              seatCategoryId: category.id,
              label: String(i + 1),
              colIndex: i + 1,
              // A position named for a row that does not exist is simply never applied —
              // the generator does not invent seats to satisfy an override.
              kind: overrides?.get(i + 1) ?? 'SEAT',
            })),
          });
        }
      }
    });

    const view = await this.getSeatMap(user, screenId);
    // Just created: the map is guaranteed to exist.
    return view as SeatMapView;
  }

  async getSeatMap(user: RequestUser, screenId: string): Promise<SeatMapView | null> {
    await this.loadOwnedScreen(user, screenId, undefined);
    return this.buildSeatMapView(screenId);
  }

  /**
   * The layout a caller means when they say "this screen's seat map" without naming a
   * version: the newest published one, falling back to a draft if nothing is published yet.
   *
   * Existing callers asked for the screen's single map. Rather than making all of them
   * version-aware at once, this preserves that question and gives the best current answer.
   */
  private async currentSeatMapId(screenId: string): Promise<string | null> {
    const published = await this.prisma.seatMap.findFirst({
      where: { screenId, status: 'PUBLISHED' },
      orderBy: [{ version: 'desc' }],
      select: { id: true },
    });
    if (published) return published.id;
    const draft = await this.prisma.seatMap.findFirst({
      where: { screenId },
      orderBy: [{ version: 'desc' }],
      select: { id: true },
    });
    return draft?.id ?? null;
  }

  private async buildSeatMapView(screenId: string): Promise<SeatMapView | null> {
    const id = await this.currentSeatMapId(screenId);
    if (!id) return null;
    return this.buildSeatMapViewById(id);
  }

  private async buildSeatMapViewById(seatMapId: string): Promise<SeatMapView | null> {
    const seatMap = await this.prisma.seatMap.findUnique({
      where: { id: seatMapId },
      include: {
        categories: { orderBy: { sortOrder: 'asc' } },
        zones: { orderBy: { sortOrder: 'asc' } },
        sections: {
          orderBy: { sortOrder: 'asc' },
          include: {
            rows: {
              orderBy: { sortOrder: 'asc' },
              include: { seats: { orderBy: { colIndex: 'asc' } } },
            },
          },
        },
      },
    });
    if (!seatMap) return null;
    return {
      id: seatMap.id,
      screenId: seatMap.screenId,
      name: seatMap.name,
      version: seatMap.version,
      status: seatMap.status as LayoutStatus,
      effectiveFrom: seatMap.effectiveFrom,
      publishedAt: seatMap.publishedAt,
      clonedFromId: seatMap.clonedFromId,
      categories: seatMap.categories.map((c) => ({
        id: c.id,
        name: c.name,
        colorHex: c.colorHex,
        basePriceMinor: c.basePriceMinor,
      })),
      sections: seatMap.sections.map((s) => ({
        id: s.id,
        name: s.name,
        rows: s.rows.map((r) => ({
          id: r.id,
          label: r.label,
          seats: r.seats.map((seat) => ({
            id: seat.id,
            label: seat.label,
            colIndex: seat.colIndex,
            seatCategoryId: seat.seatCategoryId,
            kind: seat.kind,
          })),
        })),
      })),
    };
  }

  /**
   * The seat layout a show starting at `startsAt` must be built from, with its seats.
   *
   * Scheduling used to read `screen.seatMap` — the one and only map. Now a screen has a
   * history of versions, so the question has to include WHEN: a show tomorrow may legitimately
   * use a different room from a show tonight, and that is the entire point of versioning.
   *
   * Throws rather than falling back. If no version is in effect for that date, quietly using
   * the newest one would sell seats from a room that does not exist yet.
   */
  /**
   * The layout in effect for a room at a given instant.
   *
   * Public because seating a session is no longer something only movies do — an event in a
   * room needs exactly the same answer, resolved the same way. See `seatSession`.
   */
  /**
   * A named layout the caller asked for by id, checked to be this space's and sellable.
   *
   * Separate from `resolveLayoutForShow` because the questions are different: that one asks
   * "what is in force on this date", this one asks "may I use the one I picked". Both must
   * refuse rather than fall back - seating an event in the wrong configuration of the right
   * room produces a map that looks plausible and puts people in seats that do not exist.
   */
  async requireLayoutForSpace(screenId: string, seatMapId: string) {
    const layout = await this.prisma.seatMap.findUnique({
      where: { id: seatMapId },
      select: {
        id: true,
        screenId: true,
        name: true,
        version: true,
        status: true,
        effectiveFrom: true,
        publishedAt: true,
        createdAt: true,
      },
    });
    if (!layout || layout.screenId !== screenId) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'That layout does not belong to this space.',
        HttpStatus.NOT_FOUND,
      );
    }
    if (layout.status !== 'PUBLISHED') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'That layout is not published yet, so nothing could be sold from it.',
        HttpStatus.CONFLICT,
      );
    }

    // The same full shape `resolveLayoutForShow` returns, because `seatSession` consumes it
    // and the two paths must hand it identical material.
    return this.prisma.seatMap.findUniqueOrThrow({
      where: { id: layout.id },
      include: {
        categories: { orderBy: { sortOrder: 'asc' } },
        seats: true,
        zones: { orderBy: { sortOrder: 'asc' } },
      },
    });
  }

  /**
   * The layout a session in this space should use - chosen, kept, or resolved, never guessed.
   *
   * -- WHY THIS EXISTS ------------------------------------------------------------------
   * A space can hold several configurations at once (an arena's basketball bowl and its
   * end-stage concert). `resolveLayoutForShow` predates that: it picks the newest effective
   * version across EVERY map on the screen, so a session moved into the arena without a
   * choice silently landed in whichever configuration was published last.
   *
   * In order:
   *   1. `chosen` - the organizer named a layout. It must belong to this space and be
   *      published; anything else is refused.
   *   2. `keep` - the session already pins a layout in this same space. Re-seating the same
   *      space keeps it, rather than swapping Basketball for Concert behind their back.
   *   3. One configuration only - every cinema screen, every single-layout hall - resolves
   *      by date exactly as before, so version history keeps working unchanged.
   *   4. Several configurations and no choice - refused, naming them, so the organizer picks.
   *
   * A configuration is a LINEAGE, not a name. Cloning names a draft "<name> v<N>", so a
   * cinema's ordinary version history carries several names while being one layout; counting
   * names would demand a choice the operator never needed to make. Roots of the
   * `clonedFromId` chain are what tell two configurations apart.
   */
  async chooseLayoutForSession(
    screenId: string,
    startsAt: Date,
    chosen?: string | null,
    keep?: string | null,
  ) {
    if (chosen) return this.requireLayoutForSpace(screenId, chosen);

    const maps = await this.prisma.seatMap.findMany({
      where: { screenId },
      select: { id: true, name: true, status: true, clonedFromId: true },
    });

    if (keep) {
      const kept = maps.find((m) => m.id === keep && m.status === 'PUBLISHED');
      if (kept) return this.requireLayoutForSpace(screenId, kept.id);
    }

    const byId = new Map(maps.map((m) => [m.id, m]));
    const rootOf = (id: string) => lineageRoot(byId, id);
    const published = maps.filter((m) => m.status === 'PUBLISHED');
    const configurations = new Map<string, string>();
    for (const m of published) {
      const root = rootOf(m.id);
      if (!configurations.has(root)) configurations.set(root, byId.get(root)?.name ?? m.name);
    }

    if (configurations.size > 1) {
      const layouts = published.map((m) => ({ id: m.id, name: m.name }));
      throw new AppException(
        ErrorCodes.CONFLICT,
        `This space has more than one layout (${[...configurations.values()].join(', ')}). Choose which one this session uses.`,
        HttpStatus.CONFLICT,
        { reason: 'LAYOUT_CHOICE_REQUIRED', screenId, layouts },
      );
    }

    return this.resolveLayoutForShow(screenId, startsAt);
  }

  /**
   * The version of a session's OWN configuration in effect at `startsAt` - for a copy of it.
   *
   * Copying a Concert session must give a Concert session. Date resolution across the whole
   * space cannot promise that: it picks the newest version of ANY configuration, so the copy of
   * a Concert could land in Basketball. The version is still chosen by date, but only from
   * the pinned layout's own lineage, so a cinema's ordinary version history behaves as before.
   * No version of that configuration in effect means the copy is refused, never re-homed.
   */
  async resolveLayoutInConfiguration(screenId: string, startsAt: Date, pinnedId: string) {
    const maps = await this.prisma.seatMap.findMany({
      where: { screenId },
      select: {
        id: true,
        name: true,
        clonedFromId: true,
        version: true,
        status: true,
        effectiveFrom: true,
        publishedAt: true,
        createdAt: true,
      },
    });
    const byId = new Map(maps.map((m) => [m.id, m]));
    const pinned = byId.get(pinnedId);
    if (!pinned) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'That layout does not belong to this space.',
        HttpStatus.NOT_FOUND,
      );
    }
    const root = lineageRoot(byId, pinnedId);
    const lineage = maps.filter((m) => lineageRoot(byId, m.id) === root);
    const chosen = resolveEffectiveLayout(
      lineage.map((v) => ({ ...v, status: v.status as LayoutStatus })),
      startsAt,
    );
    if (!chosen) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `No published version of the layout "${pinned.name}" is in effect for that date.`,
        HttpStatus.CONFLICT,
        { reason: 'LAYOUT_NOT_IN_EFFECT', screenId, seatMapId: pinnedId },
      );
    }
    // Through the same validation every other path uses, and the same full shape.
    return this.requireLayoutForSpace(screenId, chosen.id);
  }

  async resolveLayoutForShow(screenId: string, startsAt: Date) {
    const versions = await this.prisma.seatMap.findMany({
      where: { screenId },
      select: {
        id: true,
        version: true,
        status: true,
        effectiveFrom: true,
        publishedAt: true,
        createdAt: true,
      },
    });

    if (versions.length === 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'The screen has no seat map; generate one before scheduling shows.',
        HttpStatus.CONFLICT,
      );
    }

    const chosen = resolveEffectiveLayout(
      versions.map((v) => ({ ...v, status: v.status as LayoutStatus })),
      startsAt,
    );
    if (!chosen) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'No published seat layout is in effect for that date. Publish a layout effective on or before it, or move the show.',
        HttpStatus.CONFLICT,
        { screenId },
      );
    }

    const full = await this.prisma.seatMap.findUniqueOrThrow({
      where: { id: chosen.id },
      include: {
        categories: { orderBy: { sortOrder: 'asc' } },
        seats: true,
        zones: { orderBy: { sortOrder: 'asc' } },
      },
    });
    return full;
  }

  // ─── Shows (movie sessions) ───

  /**
   * Turn a session into reserved seating: a ticket type per seat category, and a seat row
   * per sellable seat.
   *
   * ── WHY THIS IS ONE FUNCTION AND NOT TWO ───────────────────────────────────────────
   * Cinema showings and seated events need identical work, and the last time this logic
   * existed at two sites the fix for a real defect — the platform was selling AISLE
   * POSITIONS as seats, because gaps were being written as inventory — had to be applied
   * twice, and the second one was found by accident. `sellableSeats` appears here once.
   *
   * Quantities are counted from the layout rather than taken from the room's stated
   * capacity: a room described as holding fifty seats but drawn with five aisle gaps sells
   * forty-five, and the drawing is the one that admits people.
   */
  /**
   * The currency a session sells in: the one its VENUE is in.
   *
   * ── WHY THIS IS RESOLVED HERE AND NOT PASSED IN ───────────────────────────────
   * Both places that create a ticket type for a seated session wrote `currency: 'INR'`,
   * unconditionally. A cinema in Boise therefore had its seats priced in rupees, in the
   * database — and the checkout then dutifully rendered "$20.00" beside "1 × General ₹20",
   * because one screen read the booking's currency and another read the ticket type's.
   *
   * Threading a parameter through the three callers would fix today's bug and leave the next
   * caller free to pass the wrong thing. Resolved at the point the row is written, "currency
   * follows the venue" is a property of the write rather than a convention callers observe.
   *
   * An unknown or unsupported country fails closed. It is not evidence that the venue is in
   * India, and currency controls fees, tax and payment routing rather than only a symbol.
   */
  private async currencyForSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
  ): Promise<string> {
    const session = await tx.eventSession.findUnique({
      where: { id: sessionId },
      select: { event: { select: { venue: { select: { country: true } } } } },
    });
    return requireCommerceCurrency(session?.event?.venue?.country);
  }

  async seatSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
    seatMap: Awaited<ReturnType<ShowsService['resolveLayoutForShow']>>,
    pricing: { seatCategoryId: string; priceMinor: number }[] = [],
  ): Promise<void> {
    const priceByCategory = new Map(pricing.map((p) => [p.seatCategoryId, p.priceMinor]));
    const countByCategory = new Map<string, number>();
    for (const seat of sellableSeats(seatMap.seats)) {
      countByCategory.set(seat.seatCategoryId, (countByCategory.get(seat.seatCategoryId) ?? 0) + 1);
    }
    const currency = await this.currencyForSession(tx, sessionId);

    for (const category of seatMap.categories) {
      const quantityTotal = countByCategory.get(category.id) ?? 0;
      // A category used only by a GA zone gets its ticket from the zone below. Creating an
      // empty reserved ticket beside it would show buyers a permanently sold-out duplicate.
      if (quantityTotal === 0) continue;
      await tx.ticketType.create({
        data: {
          eventSessionId: sessionId,
          seatCategoryId: category.id,
          name: category.name,
          priceMinor: priceByCategory.get(category.id) ?? category.basePriceMinor,
          currency,
          quantityTotal,
          maxPerOrder: 10,
          status: 'ACTIVE',
          inventory: { create: { quantityTotal, quantitySold: 0, quantityHeld: 0 } },
        },
      });
    }

    for (const zone of seatMap.zones) {
      const category = seatMap.categories.find((candidate) => candidate.id === zone.categoryId);
      await tx.ticketType.create({
        data: {
          eventSessionId: sessionId,
          seatZoneId: zone.id,
          name: zone.name,
          priceMinor: category?.basePriceMinor ?? 0,
          currency,
          quantityTotal: zone.capacity,
          maxPerOrder: 10,
          status: 'ACTIVE',
          // Reporting mirror only. ShowZone below is the capacity authority used for holds.
          inventory: { create: { quantityTotal: zone.capacity, quantitySold: 0, quantityHeld: 0 } },
        },
      });
      await tx.showZone.create({
        data: { eventSessionId: sessionId, zoneId: zone.id, capacity: zone.capacity },
      });
    }

    // Gaps are not inventory: an aisle with a ShowSeat row is an aisle somebody can buy.
    await createShowSeats(
      tx,
      sellableSeats(seatMap.seats).map((seat) => initialShowSeat(sessionId, seat)),
    );
  }

  async scheduleShow(
    user: RequestUser,
    movieId: string,
    input: ScheduleShowInput,
  ): Promise<{ eventId: string; sessionId: string }> {
    const movie = await this.prisma.movie.findUnique({ where: { id: movieId } });
    if (!movie)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Movie not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, movie.organizationId, ORGANIZER_ROLES);
    await this.assertOrganizationApproved(movie.organizationId);

    const screen = await this.prisma.screen.findUnique({
      where: { id: input.screenId },
      include: { cinema: true, venue: true },
    });
    if (!screen)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Screen not found.', HttpStatus.NOT_FOUND);
    if (spaceOrganizationId(screen) !== movie.organizationId) {
      throw new AppException(
        ErrorCodes.TENANT_FORBIDDEN,
        'The screen does not belong to this movie’s organization.',
        HttpStatus.FORBIDDEN,
      );
    }
    this.assertScreenUsable(screen);
    // Resolved for THIS show's start time, not "the screen's map" — see resolveLayoutForShow.
    const seatMap = await this.resolveLayoutForShow(screen.id, input.startsAt);
    await this.assertPricesWithinBands(
      screen.cinemaId,
      new Date(),
      this.explicitPriceLines(screen, seatMap.categories, input.pricing ?? []),
    );

    return this.prisma.$transaction(async (tx) => {
      // Serialise scheduling for this screen. Two managers filling the same screen at the
      // same moment would otherwise both read "no conflict" and both insert — the classic
      // check-then-act race, and the one that matters most here because the result is two
      // films sold into one room. Locking the screen row is enough: conflicts are always
      // between sessions on the SAME screen, so nothing broader needs to serialise, and
      // scheduling is far too infrequent for the contention to matter.
      await tx.$queryRaw`SELECT id FROM "Screen" WHERE id = ${screen.id} FOR UPDATE`;

      const conflict = await this.findConflict(tx, screen.id, {
        startsAt: input.startsAt,
        endsAt: input.endsAt,
      });
      if (conflict) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `Screen is already booked from ${conflict.startsAt.toISOString()} to ${conflict.endsAt.toISOString()}. Cinema screens need ${this.turnaroundMinutes} minutes between shows.`,
          HttpStatus.CONFLICT,
        );
      }

      const event = await this.ensureMovieEvent(tx, movie, screen);

      const session = await tx.eventSession.create({
        data: {
          eventId: event.id,
          screenId: screen.id,
          // Pin the layout version. Recoverable from the seats, but recording it lets the
          // schedule say which room tomorrow's show uses before a seat has been touched.
          seatMapId: seatMap.id,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          status: SessionStatus.SCHEDULED,
        },
      });

      await this.seatSession(tx, session.id, seatMap, input.pricing ?? []);

      return { eventId: event.id, sessionId: session.id };
    });
  }

  /**
   * Sessions already on a screen that a proposed window would collide with.
   *
   * CANCELLED sessions are excluded: a cancelled show has released its slot and must not
   * block the replacement, which is the whole point of cancelling it.
   *
   * The window is widened by the turnaround on BOTH sides in the query, then narrowed by
   * `windowsConflict`. The wide query is only a cheap index-friendly prefilter; the precise
   * rule stays in one place rather than being half-expressed in SQL.
   */
  private async findConflict(
    tx: Prisma.TransactionClient,
    screenId: string,
    candidate: ShowWindow,
    ignoreSessionId?: string,
  ): Promise<{ id: string; startsAt: Date; endsAt: Date } | null> {
    const gapMs = this.turnaroundMinutes * 60_000;
    const rows = await tx.eventSession.findMany({
      where: {
        screenId,
        id: ignoreSessionId ? { not: ignoreSessionId } : undefined,
        status: { not: SessionStatus.CANCELLED },
        // An archived event's dates are put away: they hold no screen (never cancelled, which
        // would refund and notify; just not in anyone's way).
        event: { status: { not: 'ARCHIVED' } },
        startsAt: { lt: new Date(candidate.endsAt.getTime() + gapMs) },
        endsAt: { gt: new Date(candidate.startsAt.getTime() - gapMs) },
      },
      select: { id: true, startsAt: true, endsAt: true },
      orderBy: { startsAt: 'asc' },
    });
    const decision = decideSchedule({
      proposed: [{ index: 0, startsAt: candidate.startsAt, endsAt: candidate.endsAt }],
      existing: rows,
      turnaroundMinutes: this.turnaroundMinutes,
      // The caller has already validated the window; this call is only about collisions,
      // so `now` must not re-reject a slot for being in the past.
      now: new Date(candidate.startsAt.getTime() - 1),
    });
    const rejection = decision.rejected[0]?.rejection;
    if (rejection?.reason !== 'OVERLAPS_EXISTING_SHOW') return null;
    return rows.find((r) => r.id === rejection.conflictsWith) ?? null;
  }

  /**
   * Schedule a whole day, week or run in one request.
   *
   * Defaults to a dry run. An operator sees every decision — created, skipped, conflicted —
   * before anything is written, which is the only humane way to fill a screen: conflicts
   * come back as a list to fix in one pass rather than one failed request at a time.
   *
   * When it does write, it writes inside a SINGLE transaction with the screen row locked.
   * Either the whole accepted set lands or none of it does. A half-created schedule is the
   * worst outcome available: the operator cannot tell what exists without re-reading, and
   * re-submitting would duplicate whatever succeeded.
   */
  async bulkScheduleShows(
    user: RequestUser,
    movieId: string,
    input: BulkScheduleShowsInput,
    /**
     * Internal, not part of the request contract: a price for one wall-clock slot and one
     * category, consulted when the caller supplied no explicit `pricing` for that category.
     *
     * `copySchedule` uses it to carry the source day's real prices forward. The key is the
     * wall-clock time string this batch was expanded from, so a day whose matinee and evening
     * are priced differently copies as two different prices rather than one average of them.
     */
    priceForSlot?: (time: string, category: { id: string; name: string }) => number | undefined,
  ): Promise<{
    dryRun: boolean;
    turnaroundMinutes: number;
    proposed: number;
    /**
     * The zone the wall-clock times were interpreted in.
     *
     * Echoed because the request may omit it and the server then falls back to the cinema's
     * own zone — so without this the caller cannot render its own results correctly. A
     * client formatting a returned instant in the READER's zone shows a 14:30 show as 09:00,
     * which is the timezone mistake this product has already shipped more than once.
     */
    timezone: string;
    /** Every window the batch can place. Populated on a dry run too — that is its point. */
    creatable: { startsAt: Date; endsAt: Date }[];
    created: { sessionId: string; startsAt: Date; endsAt: Date }[];
    rejected: {
      startsAt: Date;
      endsAt: Date;
      reason: string;
      detail?: string | number;
      gapMinutes?: number;
    }[];
  }> {
    const movie = await this.prisma.movie.findUnique({ where: { id: movieId } });
    if (!movie)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Movie not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, movie.organizationId, ORGANIZER_ROLES);

    const screen = await this.prisma.screen.findUnique({
      where: { id: input.screenId },
      include: { cinema: true, venue: true },
    });
    if (!screen)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Screen not found.', HttpStatus.NOT_FOUND);
    if (spaceOrganizationId(screen) !== movie.organizationId) {
      throw new AppException(
        ErrorCodes.TENANT_FORBIDDEN,
        'The screen does not belong to this movie’s organization.',
        HttpStatus.FORBIDDEN,
      );
    }
    if (screen.cinema && screen.cinema.status !== 'ACTIVE') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This cinema is not active; reactivate it before scheduling shows.',
        HttpStatus.CONFLICT,
      );
    }
    this.assertScreenUsable(screen);

    /*
      The VENUE decides the wall clock, which is what "10:30" means to everyone involved.
      An explicit zone is still honoured. `spaceTimezone` falls back to the cinema only for a
      row written before the venue backfill, and refuses to invent one.
    */
    const timezone = input.timezone ?? spaceTimezone(screen);
    if (!timezone) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This space has no venue, so there is no timezone to schedule against.',
        HttpStatus.CONFLICT,
      );
    }

    const dates = input.dates?.length
      ? [...input.dates].sort()
      : datesInRange(input.from as string, input.to as string);
    const proposed = expandSchedule({
      dates,
      times: input.times,
      // Trailers and titles: a screen booked against the bare feature length runs late.
      runtimeMinutes: movie.runtimeMinutes + input.padMinutes,
      toInstant: (date, time) => zonedWallClockToInstant(date, time, timezone),
    });

    /*
      One layout for the whole batch, and it must genuinely be one.

      A range can straddle the date a new layout version takes effect, in which case the
      earlier shows belong in the old room and the later ones in the new. Quietly using one
      map for both would build half the batch against a room that is not there on the night.
      Rather than guess, the batch is refused with the boundary named, and the operator
      schedules the two sides separately — which is what they actually meant.
    */
    // Emptiness first: an expansion can legitimately produce nothing, and dereferencing
    // proposed[0] before checking turns that into a 500 instead of an empty dry run.
    const seatMap = await this.resolveLayoutForShow(screen.id, proposed[0]?.startsAt ?? new Date());
    if (proposed.length > 1) {
      const last = await this.resolveLayoutForShow(
        screen.id,
        proposed[proposed.length - 1].startsAt,
      );
      if (last.id !== seatMap.id) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `This range crosses a seat layout change (v${seatMap.version} → v${last.version}). Schedule the dates before and after the change separately, so each show is built against the room it will actually use.`,
          HttpStatus.CONFLICT,
          { fromVersion: seatMap.version, toVersion: last.version },
        );
      }
    }

    const existing = await this.prisma.eventSession.findMany({
      where: {
        screenId: screen.id,
        status: { not: SessionStatus.CANCELLED },
        // An archived event's dates hold no screen (see findConflict).
        event: { status: { not: 'ARCHIVED' } },
      },
      select: { id: true, startsAt: true, endsAt: true },
    });

    const decision = decideSchedule({
      proposed,
      existing,
      turnaroundMinutes: this.turnaroundMinutes,
      now: new Date(),
    });

    const rejected = describeRejections(decision);
    /*
      What the batch WOULD create, in both modes.

      A dry run used to report only `proposed` and `rejected`, so a caller wanting to say
      "this will create 24 shows" had to compute it as proposed minus rejected — the client
      re-deriving a decision the server had already made, and the first time the two
      disagreed the operator would believe the wrong one. The set is right here in the
      decision; sending it costs nothing and removes the arithmetic.

      No session ids, because nothing has been created. `created` stays as it was and is
      still the only field carrying ids.
    */
    const creatable = decision.creatable.map((c) => ({ startsAt: c.startsAt, endsAt: c.endsAt }));
    // Before the dry run returns: a preview that passes a price the save will refuse is a
    // preview of a different batch.
    await this.assertPricesWithinBands(
      screen.cinemaId,
      new Date(),
      this.explicitPriceLines(screen, seatMap.categories, input.pricing ?? []),
    );
    if (input.dryRun) {
      return {
        dryRun: true,
        turnaroundMinutes: this.turnaroundMinutes,
        timezone,
        proposed: proposed.length,
        creatable,
        created: [],
        rejected,
      };
    }

    // After the dry run, not before it: a preview writes nothing and sells nothing, and an
    // organization awaiting approval can still plan the schedule it will open with.
    await this.assertOrganizationApproved(movie.organizationId);

    const priceByCategory = new Map(
      (input.pricing ?? []).map((p) => [p.seatCategoryId, p.priceMinor]),
    );
    const countByCategory = new Map<string, number>();
    for (const seat of sellableSeats(seatMap.seats)) {
      countByCategory.set(seat.seatCategoryId, (countByCategory.get(seat.seatCategoryId) ?? 0) + 1);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Screen" WHERE id = ${screen.id} FOR UPDATE`;

      const event = await this.ensureMovieEvent(tx, movie, screen);
      const out: { sessionId: string; startsAt: Date; endsAt: Date }[] = [];

      for (const show of decision.creatable) {
        // Re-checked inside the lock. The decision above was computed from a read taken
        // before the lock was held, so another manager may have committed in between.
        const conflict = await this.findConflict(tx, screen.id, show);
        if (conflict) {
          rejected.push({
            startsAt: show.startsAt,
            endsAt: show.endsAt,
            reason: 'OVERLAPS_EXISTING_SHOW',
            detail: conflict.id,
          });
          continue;
        }

        const session = await tx.eventSession.create({
          data: {
            eventId: event.id,
            screenId: screen.id,
            seatMapId: seatMap.id,
            startsAt: show.startsAt,
            endsAt: show.endsAt,
            status: SessionStatus.SCHEDULED,
          },
        });
        const slot = instantToZonedWallClock(show.startsAt, timezone);
        const currency = await this.currencyForSession(tx, session.id);
        for (const category of seatMap.categories) {
          const quantityTotal = countByCategory.get(category.id) ?? 0;
          await tx.ticketType.create({
            data: {
              eventSessionId: session.id,
              seatCategoryId: category.id,
              name: category.name,
              priceMinor:
                priceByCategory.get(category.id) ??
                priceForSlot?.(slot, category) ??
                category.basePriceMinor,
              currency,
              quantityTotal,
              maxPerOrder: 10,
              status: 'ACTIVE',
              inventory: { create: { quantityTotal, quantitySold: 0, quantityHeld: 0 } },
            },
          });
        }
        // Gaps are not inventory — see `sellableSeats`.
        await createShowSeats(
          tx,
          sellableSeats(seatMap.seats).map((seat) => initialShowSeat(session.id, seat)),
        );
        out.push({ sessionId: session.id, startsAt: show.startsAt, endsAt: show.endsAt });
      }
      return out;
    });

    await this.audit?.record({
      actorUserId: user.id,
      organizationId: movie.organizationId,
      action: 'SHOW_BULK_SCHEDULED',
      entityType: 'Screen',
      entityId: screen.id,
      metadata: {
        movieId,
        proposed: proposed.length,
        created: created.length,
        rejected: rejected.length,
        timezone: input.timezone,
      },
    });

    return {
      dryRun: false,
      turnaroundMinutes: this.turnaroundMinutes,
      timezone,
      proposed: proposed.length,
      creatable,
      created,
      rejected,
    };
  }

  /**
   * The single Event row that carries a movie's sessions.
   *
   * Movies reuse the Event/EventSession model rather than introducing a parallel "Show"
   * concept: one Event per film, one EventSession per performance. Extracted so single and
   * bulk scheduling cannot drift into creating it two different ways.
   */
  private async ensureMovieEvent(
    tx: Prisma.TransactionClient,
    movie: { id: string; title: string; organizationId: string },
    screen: {
      venueId: string | null;
      cinema?: {
        id: string;
        venueId: string | null;
        name: string;
        city: string;
        address: string | null;
        country: string | null;
        region: string | null;
        timezone: string | null;
      } | null;
    },
  ) {
    /*
      A cinema with no venue gets one made from itself, rather than borrowing.

      This used to refuse — "No venue is available for this organization." — and a brand-new
      theater hit it on its very first show, after cinema, screen, layout and film were all
      done and green. Venue is an internal join between the movie domain and the events
      domain; there is no endpoint to create one and no readiness check that mentions it, so
      the operator was told to supply something they had never heard of and could not make.

      Borrowing another venue in the organization, which is what it did when one existed, is
      the quieter version of the same bug: a Bengaluru cinema's shows get filed under a
      Mumbai venue, and the public listing repeats it. Deriving from the cinema is the only
      answer that is right rather than merely available.

      `CinemasService.create` now links a venue at creation, so this is the repair path for
      cinemas that predate it. Both write the same thing.
    */
    /*
      The SPACE now carries its own venue, so the usual answer is simply to use it. The two
      fallbacks below are the repair path for rows written before that column existed, and
      they are kept until it becomes required.
    */
    let venueId = screen.venueId ?? screen.cinema?.venueId ?? null;
    if (!venueId) {
      const cinema = screen.cinema;
      if (!cinema) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This space has no venue, so its shows cannot be filed under one.',
          HttpStatus.CONFLICT,
        );
      }
      venueId = (
        await tx.venue.create({
          data: {
            organizationId: movie.organizationId,
            name: cinema.name,
            city: cinema.city,
            address: cinema.address,
            // This is a same-tenant legacy repair from the cinema's stored answers. Preserve
            // unknown as null; currency resolution below will then fail rather than inventing
            // a market.
            country: cinema.country,
            region: cinema.region,
            timezone: cinema.timezone,
          },
          select: { id: true },
        })
      ).id;
      await tx.cinema.update({ where: { id: cinema.id }, data: { venueId } });
    }

    /*
      ONE EVENT PER FILM PER VENUE - not one per film.

      This found the film's event by `movieId` alone. The first cinema to show a film fixed
      that event's venue, and every later show of the film - in any city - was filed under it.
      Found on QA, 2026-10-09: a ₹250 seat at a Hyderabad screen was sold as $250.00 and the
      buyer's page said "Boise", because the film had first been shown in Boise. Currency,
      tax, the city filter and the address on the ticket all follow the event's venue, so a
      showing has to live on an event AT its own venue.

      Existing events are reused for their own venue, so nothing already sold moves.
    */
    /*
      Serialised per (film, venue). Two operators scheduling the same film at the same venue at
      the same moment would otherwise both miss in `findFirst` and both create an event - two
      events for one place, splitting its showings. The lock is transaction-scoped, so it is
      released by the commit or rollback of the schedule that took it.
    */
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`movie-event:${movie.id}:${venueId}`}))`;
    const existing = await tx.event.findFirst({
      where: { movieId: movie.id, experienceType: ExperienceType.MOVIE, venueId },
    });
    if (existing) return existing;

    return tx.event.create({
      data: {
        organizationId: movie.organizationId,
        venueId,
        experienceType: ExperienceType.MOVIE,
        movieId: movie.id,
        title: movie.title,
        slug: slugify(movie.title),
        category: 'Movie',
        status: EventStatus.PUBLISHED,
        publishedAt: new Date(),
      },
    });
  }

  /**
   * Copy a screen's day onto another date and/or another screen.
   *
   * A convenience over the bulk engine, not a second scheduler. It reads the source day,
   * recovers each show's LOCAL start time, and hands those times to `bulkScheduleShows`
   * against the target — so overlap, turnaround, proposal-vs-proposal checking, the screen
   * row lock, transactional creation and the dry-run default all come from one place and
   * cannot drift.
   *
   * DST-safe by construction. The source times are recovered as wall-clock and re-resolved
   * against the target date in the venue's zone, so a 10:30 show stays 10:30 even when the
   * two dates sit either side of a clock change. Adding 24 hours to the UTC instant — the
   * obvious implementation — shifts every show by an hour across a transition.
   *
   * Only the schedule is copied. Bookings are never moved: these are new future sessions.
   */
  async copySchedule(user: RequestUser, movieId: string, input: CopyScheduleInput) {
    const targetScreenId = input.targetScreenId ?? input.sourceScreenId;

    const movie = await this.prisma.movie.findUnique({ where: { id: movieId } });
    if (!movie)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Movie not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, movie.organizationId, ORGANIZER_ROLES);

    // Authorize the SOURCE too. The target is validated by bulkScheduleShows, but reading
    // another tenant's schedule would leak their programming even if nothing were created.
    const source = await this.prisma.screen.findUnique({
      where: { id: input.sourceScreenId },
      include: { cinema: true },
    });
    if (!source)
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Source screen not found.',
        HttpStatus.NOT_FOUND,
      );
    if (spaceOrganizationId(source) !== movie.organizationId) {
      throw new AppException(
        ErrorCodes.TENANT_FORBIDDEN,
        'The source screen does not belong to this movie’s organization.',
        HttpStatus.FORBIDDEN,
      );
    }

    // The SOURCE cinema's zone decides what "that day" means, unless the caller names one.
    const timezone = input.timezone ?? spaceTimezone(source);
    if (!timezone) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This space has no venue, so there is no timezone to schedule against.',
        HttpStatus.CONFLICT,
      );
    }

    // The UTC window covering the source LOCAL day. Both edges are resolved through the
    // zone, so a 23- or 25-hour DST day is exactly covered rather than clipped or doubled.
    const dayStart = zonedWallClockToInstant(input.sourceDate, '00:00', timezone);
    const dayEnd = zonedWallClockToInstant(nextDateLabel(input.sourceDate), '00:00', timezone);

    const sourceSessions = await this.prisma.eventSession.findMany({
      where: {
        screenId: input.sourceScreenId,
        // A cancelled show is not part of the day's programme and must not be copied
        // forward; copying it would resurrect something the operator deliberately stopped.
        status: { not: SessionStatus.CANCELLED },
        startsAt: { gte: dayStart, lt: dayEnd },
        // Nor an archived event's shows: put away, not part of the programme.
        event: { movieId, status: { not: 'ARCHIVED' } },
      },
      select: {
        startsAt: true,
        ticketTypes: { select: { name: true, priceMinor: true, status: true } },
      },
      orderBy: { startsAt: 'asc' },
    });

    if (!sourceSessions.length) {
      return {
        dryRun: input.dryRun,
        sourceDate: input.sourceDate,
        targetDate: input.targetDate,
        targetScreenId,
        turnaroundMinutes: this.turnaroundMinutes,
        proposed: 0,
        created: [],
        rejected: [],
        times: [] as string[],
      };
    }

    const times = [
      ...new Set(sourceSessions.map((s) => instantToZonedWallClock(s.startsAt, timezone))),
    ].sort();

    /*
      Copy the day's PRICES, not just its times.

      Without this the copies were created at the layout's base price, so a day trading at
      ₹350 was reproduced at ₹200 and nothing said so. Observed live during the pilot
      rehearsal: a 43% price cut, applied silently, by an operation whose whole purpose is
      "do tomorrow what we did today".

      Keyed by wall-clock slot AND category, so a day whose matinee and evening are priced
      differently copies as two prices rather than one of them winning. Category is matched
      by NAME because the target screen is a different room with different category rows —
      the id is meaningless across layouts, the name is what the operator set.

      An explicit `pricing` argument still wins: asking for a price is a stronger statement
      than inheriting one.
    */
    const sourcePrices = new Map<string, Map<string, number>>();
    for (const s of sourceSessions) {
      const slot = instantToZonedWallClock(s.startsAt, timezone);
      if (!sourcePrices.has(slot)) sourcePrices.set(slot, new Map());
      for (const t of s.ticketTypes) {
        if (t.status === 'ACTIVE') sourcePrices.get(slot)?.set(t.name, t.priceMinor);
      }
    }

    const result = await this.bulkScheduleShows(
      user,
      movieId,
      {
        screenId: targetScreenId,
        dates: [input.targetDate],
        times,
        // The source sessions already include whatever padding was applied when they were
        // created; re-adding it would stretch each copied show a little further every time a
        // day was copied forward.
        padMinutes: 0,
        timezone: input.timezone,
        pricing: input.pricing,
        dryRun: input.dryRun,
      },
      /*
        The target zone may not be the source zone. bulkScheduleShows resolves the slot
        string in ITS OWN zone, which is exactly the string it was handed in `times` — so
        an 18:00 Chennai show copies to an 18:00 show in the target's room, and the price
        travels with the label rather than with an instant that would have drifted.
      */
      (slot, category) => sourcePrices.get(slot)?.get(category.name),
    );

    if (!input.dryRun) {
      await this.audit?.record({
        actorUserId: user.id,
        organizationId: movie.organizationId,
        action: 'SHOW_SCHEDULE_COPIED',
        entityType: 'Screen',
        entityId: targetScreenId,
        metadata: {
          movieId,
          sourceScreenId: input.sourceScreenId,
          sourceDate: input.sourceDate,
          targetDate: input.targetDate,
          timezone: input.timezone,
          times,
          created: result.created.length,
          rejected: result.rejected.length,
        },
      });
    }

    return {
      ...result,
      sourceDate: input.sourceDate,
      targetDate: input.targetDate,
      targetScreenId,
      /** The local times recovered from the source day, so a dry run is self-explaining. */
      times,
    };
  }

  // ─── Sales control and cancellation ───

  /**
   * Load a session, authorize the caller through its cinema, and count what is booked.
   *
   * Every sales operation needs the same three things, and they must be read together:
   * deciding on a stale commitment count is how an edit slips past a booking that arrived
   * a moment earlier.
   */
  private async loadOwnedSession(user: RequestUser, sessionId: string) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      include: { event: { select: SESSION_EVENT_SELECT }, screen: true },
    });
    if (!session)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Show not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, session.event.organizationId, ORGANIZER_ROLES);
    return session;
  }

  /**
   * What one show charges, per seat category.
   *
   * The organizer's view of pricing is per SHOW because that is where the price lives. A
   * seat category's `basePriceMinor` is only the default a new show is created from; this
   * returns it alongside so an operator can see when tonight differs from the house price.
   *
   * `soldCount` is reported per category because it is what makes a price immovable, and a
   * disabled field with no reason next to it is just a broken form.
   */
  /**
   * The regulated price band of each seat class at one cinema, asked of the resolver checkout
   * uses. Null when there is nothing to ask (no cinema, or no policy service wired).
   *
   * Memoised per class for the one request: a show has a handful of categories, and a run of
   * fifty shows asks the same four questions.
   */
  private async priceBands(cinemaId: string | null | undefined, currency: string, at: Date) {
    if (!this.cinemaPolicies || !cinemaId) return null;
    const cinema = await this.prisma.cinema.findUnique({
      where: { id: cinemaId },
      include: { venue: { select: { country: true, region: true, city: true } } },
    });
    if (!cinema) return null;
    const policies = this.cinemaPolicies;
    const memo = new Map<string, ReturnType<typeof policies.resolveForCinema>>();
    const resolve = (cls: string) => {
      if (!memo.has(cls)) memo.set(cls, policies.resolveForCinema(cinema, currency, [cls], at));
      return memo.get(cls)!;
    };
    // "Andhra Pradesh allows at most...": the state is who sets the limit.
    const place =
      cinema.region ?? cinema.venue?.region ?? cinema.city ?? cinema.venue?.city ?? 'This area';
    return { place, resolve };
  }

  /**
   * The prices a scheduling request names explicitly, as lines for `assertPricesWithinBands`.
   *
   * Only explicit prices: a category left to its house price is the layout's decision, and
   * refusing a whole run over it would block an operator who never typed a number.
   */
  private explicitPriceLines(
    screen: {
      cinema?: { country: string | null } | null;
      venue?: { country: string | null } | null;
    },
    categories: { id: string; name: string; regulatoryClass?: string | null }[],
    pricing: { seatCategoryId: string; priceMinor: number }[],
  ) {
    const currency =
      currencyForCountry(screen.venue?.country ?? screen.cinema?.country ?? null) ?? 'INR';
    const byId = new Map(categories.map((c) => [c.id, c]));
    return pricing
      .filter((p) => byId.has(p.seatCategoryId))
      .map((p) => {
        const c = byId.get(p.seatCategoryId)!;
        return {
          regulatoryClass: c.regulatoryClass,
          seatCategoryName: c.name,
          priceMinor: p.priceMinor,
          currency,
          seatCategoryId: c.id,
        };
      });
  }

  /**
   * Refuse prices that checkout would refuse, when they are SET.
   *
   * Found walking QA: a Recliner show in Vijayawada was repriced to Rs 300 under a Rs 250 limit
   * and the screen said "Prices updated". Checkout then refused every Recliner seat, the show's
   * pill still blamed an unrelated seat class, and the operator had no way to learn why from
   * any screen. The band and its test are checkout's own (`priceOutsideBand` calls
   * `checkTicketPrice`); this only moves the refusal to the moment someone can act on it.
   *
   * Only a price outside a STATED band is refused here. An unmapped class, or a class with no
   * rate, is the seat-class mapping's problem, reported on readiness and refused by checkout.
   */
  private async assertPricesWithinBands(
    cinemaId: string | null | undefined,
    at: Date,
    lines: {
      regulatoryClass: string | null | undefined;
      seatCategoryName: string;
      priceMinor: number;
      currency: string;
      ticketTypeId?: string;
      seatCategoryId?: string | null;
    }[],
  ): Promise<void> {
    const regulated = lines.filter((l) => l.regulatoryClass);
    if (regulated.length === 0) return;
    const byCurrency = new Map<string, Awaited<ReturnType<ShowsService['priceBands']>>>();
    const problems: { message: string; ticketTypeId?: string; seatCategoryId?: string | null }[] =
      [];
    for (const line of regulated) {
      if (!byCurrency.has(line.currency)) {
        byCurrency.set(line.currency, await this.priceBands(cinemaId, line.currency, at));
      }
      const bands = byCurrency.get(line.currency);
      if (!bands) continue;
      const message = priceOutsideBand(await bands.resolve(line.regulatoryClass as string), {
        regulatoryClass: line.regulatoryClass as string,
        seatCategoryName: line.seatCategoryName,
        priceMinor: line.priceMinor,
        currency: line.currency,
        place: bands.place,
      });
      if (message) {
        problems.push({
          message,
          ticketTypeId: line.ticketTypeId,
          seatCategoryId: line.seatCategoryId,
        });
      }
    }
    if (problems.length > 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        problems.map((p) => p.message).join(' '),
        HttpStatus.BAD_REQUEST,
        { reason: 'PRICE_OUTSIDE_REGULATED_BAND', problems },
      );
    }
  }

  async getShowPricing(user: RequestUser, sessionId: string) {
    const session = await this.loadOwnedSession(user, sessionId);
    const ticketTypes = await this.prisma.ticketType.findMany({
      where: { eventSessionId: sessionId },
      include: { inventory: true, seatCategory: true },
      orderBy: [{ seatCategory: { sortOrder: 'asc' } }, { name: 'asc' }],
    });
    const movie = session.event.movieId
      ? await this.prisma.movie.findUnique({
          where: { id: session.event.movieId },
          select: { title: true },
        })
      : null;

    /*
      The regulated limit beside each category, so the operator sees "up to Rs 250" BEFORE
      typing Rs 300 rather than learning it from a refusal. Read from the same resolver the
      save path and checkout use; null where nothing limits the price.
    */
    const currency = ticketTypes[0]?.currency ?? 'INR';
    const bands = await this.priceBands(session.screen?.cinemaId, currency, new Date());
    const limitOf = async (cls: string | null | undefined) => {
      if (!bands || !cls) return null;
      const ceiling = ceilingFrom(cls as RegulatoryClass, await bands.resolve(cls));
      return ceiling.regulated
        ? {
            maxMinor: ceiling.maxMinor,
            minMinor: ceiling.minMinor,
            sellable: ceiling.sellable,
            place: bands.place,
          }
        : null;
    };
    const limits = await Promise.all(
      ticketTypes.map((t) => limitOf(t.seatCategory?.regulatoryClass)),
    );

    return {
      sessionId,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      status: session.status,
      screenName: session.screen?.name ?? null,
      cinemaId: session.screen?.cinemaId ?? null,
      /** The cinema's zone, so the client formats the show time without guessing. */
      timezone: session.screen
        ? ((
            await this.prisma.cinema.findUnique({
              where: { id: session.screen.cinemaId ?? undefined },
              select: { timezone: true },
            })
          )?.timezone ?? null)
        : null,
      movieTitle: movie?.title ?? null,
      categories: ticketTypes.map((t, i) => ({
        ticketTypeId: t.id,
        seatCategoryId: t.seatCategoryId,
        name: t.name,
        colorHex: t.seatCategory?.colorHex ?? null,
        currency: t.currency,
        priceMinor: t.priceMinor,
        /** The layout default this show was created from, for comparison only. */
        basePriceMinor: t.seatCategory?.basePriceMinor ?? null,
        seatCount: t.quantityTotal,
        soldCount: t.inventory?.quantitySold ?? 0,
        heldCount: t.inventory?.quantityHeld ?? 0,
        /** A sold seat freezes this category's price. Nothing else does. */
        locked: (t.inventory?.quantitySold ?? 0) > 0,
        /** The regulatory class the operator mapped this category to; null when unmapped. */
        regulatoryClass: t.seatCategory?.regulatoryClass ?? null,
        /**
         * The legal band for that class here, when a pricing order applies. `sellable: false`
         * means the class has no rate here and cannot be sold online at any price.
         */
        priceLimit: limits[i],
      })),
    };
  }

  /**
   * Reprice one show, all categories together.
   *
   * ONE transaction. Repricing a house is a single commercial decision, and applying it as
   * three independent writes is how a screen ends up half at the old price after a failure.
   *
   * Refused once a category has SOLD, which is the same rule the ticket-type editor already
   * enforces and for the same reason: a price somebody has paid is history, not a setting.
   * A held seat does NOT lock the price — the buyer's line was snapshotted when they held it
   * and moves with nothing.
   *
   * Refused for a show that has already started or been cancelled. Neither can sell another
   * ticket, so a price change there is either a mistake or a rewrite of the past.
   */
  async updateShowPricing(user: RequestUser, sessionId: string, input: UpdateShowPricingInput) {
    const session = await this.loadOwnedSession(user, sessionId);
    if (session.status === SessionStatus.CANCELLED) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This show is cancelled and cannot be repriced.',
        HttpStatus.CONFLICT,
      );
    }
    if (session.startsAt <= new Date()) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This show has already started. Only future shows can be repriced.',
        HttpStatus.CONFLICT,
      );
    }

    const existing = await this.prisma.ticketType.findMany({
      where: { eventSessionId: sessionId },
      include: { inventory: true, seatCategory: { select: { regulatoryClass: true } } },
    });
    const byId = new Map(existing.map((t) => [t.id, t]));

    for (const p of input.prices) {
      const tt = byId.get(p.ticketTypeId);
      if (!tt) {
        // Cross-show ids are a tenancy question, not a typo: refusing by name would tell a
        // caller whether someone else's ticket type exists.
        throw new AppException(
          ErrorCodes.NOT_FOUND,
          'One or more price categories do not belong to this show.',
          HttpStatus.NOT_FOUND,
        );
      }
      if ((tt.inventory?.quantitySold ?? 0) > 0 && tt.priceMinor !== p.priceMinor) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `${tt.name} has already sold ${tt.inventory?.quantitySold} seats, so its price is fixed for this show.`,
          HttpStatus.CONFLICT,
          { ticketTypeId: tt.id, soldCount: tt.inventory?.quantitySold ?? 0 },
        );
      }
    }

    const changed = input.prices.filter(
      (p) => byId.get(p.ticketTypeId)!.priceMinor !== p.priceMinor,
    );
    // Only what moved: an untouched price is not this request's decision to defend.
    await this.assertPricesWithinBands(
      session.screen?.cinemaId,
      new Date(),
      changed.map((p) => {
        const tt = byId.get(p.ticketTypeId)!;
        return {
          regulatoryClass: tt.seatCategory?.regulatoryClass,
          seatCategoryName: tt.name,
          priceMinor: p.priceMinor,
          currency: tt.currency,
          ticketTypeId: tt.id,
          seatCategoryId: tt.seatCategoryId,
        };
      }),
    );
    if (changed.length > 0) {
      await this.prisma.$transaction(
        changed.map((p) =>
          this.prisma.ticketType.update({
            where: { id: p.ticketTypeId },
            data: { priceMinor: p.priceMinor },
          }),
        ),
      );
      await this.audit?.record({
        actorUserId: user.id,
        organizationId: session.event.organizationId,
        action: 'SHOW_REPRICED',
        entityType: 'EventSession',
        entityId: sessionId,
        metadata: {
          changes: changed.map((p) => ({
            ticketTypeId: p.ticketTypeId,
            name: byId.get(p.ticketTypeId)!.name,
            fromMinor: byId.get(p.ticketTypeId)!.priceMinor,
            toMinor: p.priceMinor,
          })),
        },
      });
    }

    return this.getShowPricing(user, sessionId);
  }

  /**
   * What is committed against a show right now.
   *
   * Expired holds are excluded by comparing `holdExpiresAt` to now rather than trusting the
   * booking's status: a lapsed hold that the sweeper has not yet collected is not a reason
   * to refuse an operator, and treating it as one would make edits fail unpredictably for
   * ten minutes after anyone browsed the show.
   */
  private async commitmentsFor(sessionId: string, now = new Date()): Promise<ShowCommitments> {
    const rows = await this.prisma.booking.groupBy({
      by: ['status'],
      where: {
        eventSessionId: sessionId,
        OR: [
          { status: { in: [BookingStatus.CONFIRMED, BookingStatus.PARTIALLY_REFUNDED] } },
          { status: BookingStatus.PENDING_PAYMENT, holdExpiresAt: { gt: now } },
        ],
      },
      _count: { _all: true },
    });
    const count = (s: BookingStatus) => rows.find((r) => r.status === s)?._count._all ?? 0;
    return {
      // A pending-payment booking IS the hold in this model: the seats are flipped to HELD
      // against it and released when it lapses. Reported as both so the policy can talk
      // about "someone is mid-checkout" without the caller re-deriving it.
      activeHolds: count(BookingStatus.PENDING_PAYMENT),
      pendingPayment: count(BookingStatus.PENDING_PAYMENT),
      confirmed: count(BookingStatus.CONFIRMED) + count(BookingStatus.PARTIALLY_REFUNDED),
    };
  }

  /** Shared guard: evaluate the policy and turn a refusal into the right HTTP error. */
  private async authorizeOperation(user: RequestUser, sessionId: string, operation: ShowOperation) {
    const session = await this.loadOwnedSession(user, sessionId);
    return this.checkOperation(session, operation);
  }

  /** The show-operation policy for a session already loaded and authorized by the caller. */
  private async checkOperation(
    session: Awaited<ReturnType<ShowsService['loadOwnedSession']>>,
    operation: ShowOperation,
    opts: { reopenFinished?: boolean } = {},
  ) {
    const sessionId = session.id;
    const commitments = await this.commitmentsFor(sessionId);
    const state = (
      opts.reopenFinished && session.status === SessionStatus.COMPLETED
        ? SessionStatus.SCHEDULED
        : session.status
    ) as ShowState;
    const verdict = evaluateOperation({
      operation,
      state,
      startsAt: session.startsAt,
      commitments,
      now: new Date(),
    });
    if (!verdict.allowed) {
      /**
       * The policy's specific reason travels in `details`, not just in the message.
       *
       * Without it a client sees only `code: 'CONFLICT'` and an English sentence, so
       * telling "someone has paid" apart from "someone is mid-checkout" means regex-matching
       * prose — which breaks the moment the wording changes or is translated. The message
       * stays the human text; this is the stable handle a UI can branch on.
       */
      throw new AppException(ErrorCodes.CONFLICT, verdict.message, HttpStatus.CONFLICT, {
        reason: verdict.code,
      });
    }
    return { session, commitments, idempotent: 'idempotent' in verdict };
  }

  /**
   * Stop selling a show without cancelling it.
   *
   * ── WHAT HAPPENS TO EXISTING HOLDS ────────────────────────────────────────────────
   * They are LEFT ALONE and allowed to run out their TTL. This is a deliberate choice
   * between two defensible options.
   *
   * A customer who is on the payment page when a manager pauses the show has already picked
   * seats and may already have been charged by the provider. Invalidating their hold
   * mid-transaction produces the worst outcome available: money taken for seats the system
   * has since released. Letting the hold finish costs at most a handful of extra tickets on
   * a show that is closing anyway, and those seats were already spoken for.
   *
   * Confirmed bookings are untouched and sold seats are never released.
   */
  async pauseSales(user: RequestUser, sessionId: string, reason?: string) {
    const { session, idempotent } = await this.authorizeOperation(user, sessionId, 'PAUSE');
    if (idempotent) return { sessionId, status: session.status, changed: false };

    const updated = await this.prisma.eventSession.update({
      where: { id: sessionId },
      data: { status: SessionStatus.PAUSED },
    });
    await this.recordShowAudit(user, session, 'SHOW_SALES_PAUSED', {
      from: session.status,
      to: SessionStatus.PAUSED,
      reason,
    });
    return { sessionId, status: updated.status, changed: true };
  }

  /** Put a paused show back on sale. Cancellation is never undone this way. */
  async reopenSales(user: RequestUser, sessionId: string, reason?: string) {
    const { session, idempotent } = await this.authorizeOperation(user, sessionId, 'REOPEN');
    if (idempotent) return { sessionId, status: session.status, changed: false };
    // Selling seats in a room that cannot open is worse than leaving the show paused.
    if (session.screen) this.assertScreenUsable(session.screen);

    const updated = await this.prisma.eventSession.update({
      where: { id: sessionId },
      data: { status: SessionStatus.SCHEDULED },
    });
    await this.recordShowAudit(user, session, 'SHOW_SALES_REOPENED', {
      from: session.status,
      to: SessionStatus.SCHEDULED,
      reason,
    });
    return { sessionId, status: updated.status, changed: true };
  }

  /**
   * Cancel a show.
   *
   * The session is never deleted and no financial record is touched. Cancelling marks the
   * show and releases inventory that nobody has paid for; what happens to the money is the
   * refund subsystem's job, and this does not reach into it.
   *
   * ── WHY NO REFUNDS ARE ISSUED HERE ────────────────────────────────────────────────
   * Refunds go through a provider. Calling one inside this transaction would hold a
   * database transaction open across a network call to Razorpay — the exact pattern the
   * platform's own guidance forbids, because a slow provider then blocks the row locks that
   * seat inventory depends on.
   *
   * Affected bookings are therefore REPORTED, not refunded: the response names them so the
   * caller can route them into the existing refund workflow. Inventing a second refund path
   * here would be a worse outcome than an explicit handoff.
   */
  /**
   * What cancelling this one show will cost the organizer in payment processing, before they
   * confirm: the fee the provider keeps on each paid online booking that gets a full refund. Same
   * rule as the event preview (`processingCostPreview`). Reads only.
   */
  async cancelPreview(user: RequestUser, sessionId: string) {
    await this.loadOwnedSession(user, sessionId);
    const bookings = await this.prisma.booking.findMany({
      where: {
        eventSessionId: sessionId,
        status: { in: [BookingStatus.CONFIRMED, BookingStatus.PARTIALLY_REFUNDED] },
      },
      select: {
        paymentMethod: true,
        totalMinor: true,
        currency: true,
        cashCollectedAt: true,
        organizerFeeMinor: true,
        subtotalMinor: true,
        discountMinor: true,
        payment: { select: PROVIDER_COST_PAYMENT_SELECT },
        // Refunds still standing, for the fee a cancellation would still hand back.
        refunds: {
          where: { status: { in: ['REQUESTED', 'PROCESSING', 'COMPLETED'] } },
          select: {
            amountMinor: true,
            taxAddedMinor: true,
            sessionCancelled: true,
            organizerFeeReturnedMinor: true,
          },
        },
        _count: { select: { refunds: true } },
      },
    });
    const costs = this.feePreview
      ? await this.feePreview.resolve(bookings)
      : await resolveProviderCosts(bookings);
    return {
      processingCost: processingCostPreview(
        bookings.map(({ _count, payment, refunds, subtotalMinor, discountMinor, ...b }, i) => ({
          ...b,
          refundCount: _count.refunds,
          provider: payment?.provider ?? null,
          providerCost: costs[i],
          ...feeBackFacts(subtotalMinor, discountMinor, refunds),
        })),
      ),
    };
  }

  /**
   * Cancel one show from the organizer console (or, with `decision`, as one date of an event
   * cancellation the caller already decided). An organizer's own cancel is always rule (a): they
   * bear the processing fee and cannot choose otherwise - except on a date of an event that is
   * already CANCELLED, which inherits that event's recorded decision, or none (UNDECIDED) for an
   * event cancelled before decisions were recorded.
   */
  async cancelShow(
    user: RequestUser,
    sessionId: string,
    reason: string,
    decision?: CancellationDecision,
  ) {
    const auth = await this.authorizeOperation(user, sessionId, 'CANCEL');
    const d = decision ?? this.organizerShowDecision(auth.session.event, user.id, reason);
    return this.performCancel(user, auth, reason, d);
  }

  /**
   * Cancel one show as the platform team, for `EventsService.adminCancelEvent`. Authorized there
   * (the admin route's capability, recent MFA, independence from the organization), so this does
   * not ask for a membership; the decision (b)/(c)/(d) is the admin's, recorded on the session.
   *
   * `reopenFinished`: only for `EventsService.resolveRemainingDate`, where an admin has said a
   * date of a CANCELLED event did not take place. The worker marks every ended date COMPLETED
   * (`completePastEvents`), including the dates of an event the old admin route cancelled without
   * cancelling them, so a finished date is cancellable on that path alone.
   */
  async cancelShowAsPlatform(
    admin: RequestUser,
    sessionId: string,
    reason: string,
    decision: CancellationDecision,
    opts: { reopenFinished?: boolean } = {},
  ) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      include: { event: { select: SESSION_EVENT_SELECT }, screen: true },
    });
    if (!session)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Show not found.', HttpStatus.NOT_FOUND);
    const auth = await this.checkOperation(session, 'CANCEL', opts);
    return this.performCancel(admin, auth, reason, decision);
  }

  /** Rule (a), unless the show's event was already cancelled with (or without) a decision. */
  private organizerShowDecision(
    event: {
      status?: EventStatus;
      cancellationResponsibility?: CancellationDecision['responsibility'] | null;
      cancellationCostBearer?: CancellationDecision['costBearer'] | null;
      cancellationReason?: string | null;
      cancelledByUserId?: string | null;
    },
    actorUserId: string,
    reason: string,
  ): CancellationDecision {
    if (event.status !== EventStatus.CANCELLED) return organizerDecision(actorUserId, reason);
    if (!event.cancellationResponsibility) return UNDECIDED_DECISION;
    return {
      responsibility: event.cancellationResponsibility,
      costBearer: event.cancellationCostBearer ?? null,
      reason: event.cancellationReason ?? null,
      actorUserId: event.cancelledByUserId ?? null,
    };
  }

  private async performCancel(
    user: RequestUser,
    auth: Awaited<ReturnType<ShowsService['checkOperation']>>,
    reason: string,
    decision: CancellationDecision,
  ) {
    const { session, commitments, idempotent } = auth;
    const sessionId = session.id;
    if (idempotent) {
      return {
        sessionId,
        status: session.status,
        changed: false,
        bookingsRequiringRefund: [] as string[],
        freeBookingsCancelled: [] as string[],
      };
    }

    const affected = await this.prisma.booking.findMany({
      where: {
        eventSessionId: sessionId,
        status: { in: [BookingStatus.CONFIRMED, BookingStatus.PARTIALLY_REFUNDED] },
      },
      select: { id: true, reference: true, totalMinor: true },
    });

    /*
      Built once, before the transaction, so the row recorded inside it and the event
      delivered after it are the same event with the same id - which is what makes the
      delivery idempotent for a handler that has already seen it.
    */
    const cancelled = showCancelledEvent(
      {
        sessionId,
        // The session's own eventId. The session loader selects only the organization
        // and the movie off the event, and widening that select for one field on a
        // cancellation would change every other caller's query.
        eventId: session.eventId,
        organizationId: session.event.organizationId,
        startsAt: session.startsAt.toISOString(),
        reason,
        affectedBookings: affected.length,
      },
      { actorId: user.id, tenantId: session.event.organizationId },
    );

    await this.prisma.$transaction(async (tx) => {
      /*
        Who answered for it, recorded in the write that cancels it and never changed afterwards:
        it decides who bears the processing fee on every refund this cancellation opens.
      */
      /*
        Conditional, so it cannot cross an admin confirming the same date TOOK PLACE (or a second
        cancel): two opposite answers at once, and exactly one is written. The loser's whole
        transaction - the recorded event with it - rolls back.
      */
      const claimed = await tx.eventSession.updateMany({
        where: {
          id: sessionId,
          status: { not: SessionStatus.CANCELLED },
          tookPlaceConfirmedAt: null,
        },
        data: { status: SessionStatus.CANCELLED, ...cancellationColumns(decision, new Date()) },
      });
      if (claimed.count !== 1) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'Somebody else just cancelled this show, or confirmed that it took place. Reload to see it.',
          HttpStatus.CONFLICT,
          { reason: 'SHOW_ALREADY_DECIDED' },
        );
      }
      /*
        Nobody may go on to pay for a show that is not happening.

        The HELD seats below were marked UNAVAILABLE, but the bookings holding them were left
        PENDING_PAYMENT — so a buyer on the payment page could still pay and be issued tickets
        for a cancelled show. Those bookings are expired here, in the cancellation's own
        transaction, by the same guarded claim the hold sweep uses: one a webhook confirmed a
        moment earlier is not touched (it is a paid booking, and is reported for refund with
        the rest), and the stock of the ones expired is released exactly once. Released
        before the seats are closed, so the seat rows end UNAVAILABLE like every other.
      */
      const pending = await tx.booking.findMany({
        where: { eventSessionId: sessionId, status: BookingStatus.PENDING_PAYMENT },
        include: { items: true },
      });
      if (pending.length > 0) {
        if (!this.inventory || !this.addOnInventory) {
          throw new AppException(
            ErrorCodes.INTERNAL,
            'Cancelling a show with unpaid bookings is not available in this configuration.',
            HttpStatus.INTERNAL_SERVER_ERROR,
          );
        }
        for (const booking of pending) {
          await expirePendingBooking(tx, booking, {
            inventory: this.inventory,
            addOnInventory: this.addOnInventory,
          });
        }
      }
      // Release only what nobody owns. SOLD seats stay SOLD: the booking behind them is
      // still real until a refund says otherwise, and releasing them would let the same
      // seat be sold twice for a show that may yet be reinstated as a new session.
      await tx.showSeat.updateMany({
        where: { eventSessionId: sessionId, status: { in: ['AVAILABLE', 'HELD'] } },
        data: { status: 'UNAVAILABLE', holdBookingId: null, holdExpiresAt: null },
      });

      /*
        ── THE FACT, RECORDED WITH THE CANCELLATION ──────────────────────────────────
        Not a call to a notification service. Several hundred people hold tickets to a
        sold-out screen and several thousand to a festival headliner; sending them from
        here would make the organizer wait while we talk to four providers per customer,
        and one timeout would fail the request — leaving them unsure whether the show is
        cancelled at all.

        So this records the fact in the same transaction that makes it true. If the
        cancellation rolls back, nobody is told about a show that is still on; if it
        commits, the fan-out is owed and the sweep will find it even if every process
        between here and there dies.
      */
      await this.events?.recordInTransaction(tx, [cancelled]);
    });

    /*
      ── AND DELIVERED, ONCE THE COMMIT HAS HAPPENED ────────────────────────────────────
      `recordInTransaction` alone publishes NOTHING in the default delivery mode. It writes
      durable outbox rows, and in `in_process` mode - the default - there are no rows to
      write, so it returns 0 and does nothing at all. Delivery is the second half of the
      contract, and every other caller in the codebase does both halves.

      This one did not, so `session.cancelled` was never published: neither the notification
      handler nor the refund handler ran, and the outbox stayed empty. Observed on a real
      cancellation - the refund arrived only when the worker sweep found it.

      The sweep is the guarantee and it worked, which is why nothing was lost. But it is the
      guarantee, not the mechanism: it runs on an interval, so without this line a customer
      waits for the next sweep to learn their show is cancelled instead of hearing within
      seconds. Fast path for latency, sweep for convergence - this restores the first.

      After the commit, never inside it, and it cannot throw: `deliverAfterCommit` swallows
      and logs a publication failure, because the cancellation has already happened and
      failing the request now would tell the organizer their show is still on.
    */
    await this.events?.deliverAfterCommit([cancelled]);

    await this.recordShowAudit(user, session, 'SHOW_CANCELLED', {
      from: session.status,
      to: SessionStatus.CANCELLED,
      reason,
      responsibility: decision.responsibility,
      costBearer: decision.costBearer,
      confirmedBookings: commitments.confirmed,
      activeHolds: commitments.activeHolds,
    });
    await this.lifecycleNotices?.notify({
      action: 'SHOW_CANCELLED',
      eventId: session.eventId,
      actorUserId: user.id,
      reason,
      session: { id: sessionId, startsAt: session.startsAt },
      discriminator: sessionId,
    });

    return {
      sessionId,
      status: SessionStatus.CANCELLED,
      changed: true,
      /**
       * Handed back rather than acted on. These need the existing refund workflow; this
       * endpoint deliberately does not start it.
       */
      bookingsRequiringRefund: affected
        .filter((b) => b.totalMinor > 0)
        .map((b) => b.reference ?? b.id),
      /*
        Free bookings are cancelled, not refunded: nothing was paid, so no Refund row, provider
        call or credit note follows (RefundsService.cancelFreeTickets). They used to be counted
        as "owed a refund", and the console told the organizer to approve refunds that do not
        exist.
      */
      freeBookingsCancelled: affected
        .filter((b) => b.totalMinor === 0)
        .map((b) => b.reference ?? b.id),
    };
  }

  /**
   * Move a future show to a new start time.
   *
   * The end time is recomputed from the film's runtime rather than accepted, so a slot can
   * never disagree with the length of what is being shown. Overlap is re-checked under the
   * same screen-row lock that scheduling uses, because moving a show into an occupied slot
   * is the same defect as creating one there.
   */
  async rescheduleShow(user: RequestUser, sessionId: string, input: RescheduleShowInput) {
    const { session } = await this.authorizeOperation(user, sessionId, 'EDIT_TIME');
    if (!session.screenId) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This show is not assigned to a screen.',
        HttpStatus.CONFLICT,
      );
    }
    const movie = session.event.movieId
      ? await this.prisma.movie.findUnique({ where: { id: session.event.movieId } })
      : null;
    if (!movie) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This show has no movie to take a runtime from.',
        HttpStatus.CONFLICT,
      );
    }

    const startsAt = input.startsAt;
    const endsAt = new Date(
      startsAt.getTime() + (movie.runtimeMinutes + input.padMinutes) * 60_000,
    );
    const screenId = session.screenId;

    /*
      ── IS THIS A CHANGE ANYBODY NEEDS TELLING ABOUT? ─────────────────────────────────
      Only a move. Re-submitting the same start time is a no-op an operator makes by
      clicking save twice, and `endsAt` is DERIVED from the film's runtime, so it never
      moves on its own -- treating a recomputed end as material would mail every ticket
      holder because somebody corrected a padding value by a minute.
    */
    const moved = startsAt.getTime() !== session.startsAt.getTime();

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Screen" WHERE id = ${screenId} FOR UPDATE`;
      // Ignore this session's own current window, or a show would always collide with
      // itself and no reschedule could ever succeed.
      const conflict = await this.findConflict(tx, screenId, { startsAt, endsAt }, sessionId);
      if (conflict) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `Screen is already booked from ${conflict.startsAt.toISOString()} to ${conflict.endsAt.toISOString()}.`,
          HttpStatus.CONFLICT,
          { reason: 'OVERLAPS_EXISTING_SHOW', conflictsWith: conflict.id },
        );
      }
      const row = await tx.eventSession.update({
        where: { id: sessionId },
        data: { startsAt, endsAt },
      });
      if (moved) await this.notifyTicketHolders(tx, sessionId, startsAt, session.startsAt);
      return row;
    });

    await this.recordShowAudit(user, session, 'SHOW_RESCHEDULED', {
      from: { startsAt: session.startsAt, endsAt: session.endsAt },
      to: { startsAt, endsAt },
      notified: moved,
    });
    if (moved) await this.noticeReschedule(user, session, startsAt);
    return { sessionId, startsAt: updated.startsAt, endsAt: updated.endsAt };
  }

  /**
   * Move one date of an event that is not a film: a concert, a play, a match.
   *
   * `rescheduleShow` is the film path and derives the end from the runtime, so an event date
   * could not be moved at all - an organizer who typed the wrong evening had to leave it or
   * add a second date beside it. This takes both ends from the organizer, under the SAME
   * policy as a film (EDIT_TIME): never once somebody has paid for this date or is paying for
   * it now. Those buyers chose a time; it is cancelled and re-added, so they are told.
   *
   * A seated date keeps its room, so the room's other dates are checked for overlap exactly
   * as a film's are. General admission has no room to collide in.
   */
  async retimeEventSession(user: RequestUser, sessionId: string, input: RetimeSessionInput) {
    const { session } = await this.authorizeOperation(user, sessionId, 'EDIT_TIME');
    if (session.event.movieId) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        "This is a film show. Move it from the cinema's schedule, where its end follows the film's length.",
        HttpStatus.CONFLICT,
        { reason: 'FILM_SHOW' },
      );
    }
    const { startsAt, endsAt } = input;
    if (startsAt.getTime() <= Date.now()) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Choose a start time that is still to come.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const moved =
      startsAt.getTime() !== session.startsAt.getTime() ||
      endsAt.getTime() !== session.endsAt.getTime();
    const screenId = session.screenId;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (screenId) {
        await tx.$queryRaw`SELECT id FROM "Screen" WHERE id = ${screenId} FOR UPDATE`;
        const conflict = await this.findConflict(tx, screenId, { startsAt, endsAt }, sessionId);
        if (conflict) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            'Another date already uses this space at that time. Choose a different time.',
            HttpStatus.CONFLICT,
            { reason: 'OVERLAPS_EXISTING_SHOW', conflictsWith: conflict.id },
          );
        }
      }
      const row = await tx.eventSession.update({
        where: { id: sessionId },
        data: { startsAt, endsAt },
      });
      // EDIT_TIME refuses a date with paid bookings, so this normally reaches nobody. Kept so
      // the rule and the telling cannot drift apart if that policy ever loosens.
      if (moved) await this.notifyTicketHolders(tx, sessionId, startsAt, session.startsAt);
      return row;
    });

    await this.recordShowAudit(user, session, 'SESSION_RETIMED', {
      from: { startsAt: session.startsAt, endsAt: session.endsAt },
      to: { startsAt, endsAt },
    });
    if (moved) await this.noticeReschedule(user, session, startsAt);
    return { sessionId, startsAt: updated.startsAt, endsAt: updated.endsAt };
  }

  /**
   * Tell the people who already hold a ticket that the show has moved.
   *
   * ── THE GAP THIS CLOSES ───────────────────────────────────────────────────────────
   * Rescheduling updated the session, wrote an audit entry, and told nobody. A customer who
   * had paid found out by arriving at the old time. The operator saw a successful save.
   *
   * ── WHY IT IS IN THE RESCHEDULE TRANSACTION ───────────────────────────────────────
   * Because the move and the telling must not be able to come apart. If the reschedule rolls
   * back -- an overlap, a lock timeout -- nobody may be told about a change that did not
   * happen; if it commits, everybody affected must already be owed a message, with no window
   * in which a crash loses it silently.
   *
   * ── WHY IT IS ONE STATEMENT AND NOT A LOOP ────────────────────────────────────────
   * This transaction is holding a `FOR UPDATE` lock on the screen row, and every other
   * scheduling operation on that screen is queued behind it. A sold-out house on four
   * channels is hundreds of rows; written one at a time that is hundreds of round trips with
   * a scheduling lock held throughout. `fanOutCritical` reads preferences and locales once
   * for the whole audience and inserts in a single statement.
   *
   * No provider is contacted here. The worker delivers, exactly as for every other
   * notification, so a messaging outage cannot fail a reschedule.
   */
  private async notifyTicketHolders(
    tx: Prisma.TransactionClient,
    sessionId: string,
    startsAt: Date,
    previousStartsAt: Date,
  ): Promise<void> {
    if (!this.notifications) return;
    /*
      Who is affected: whoever holds a live booking on THIS session. Cancelled and expired
      bookings are not told -- their plans no longer involve this show -- and a fully refunded
      booking is out for the same reason, while a partially refunded one still has tickets
      and still needs to know.
    */
    const affected = await tx.booking.findMany({
      where: {
        eventSessionId: sessionId,
        status: { in: [BookingStatus.CONFIRMED, BookingStatus.PARTIALLY_REFUNDED] },
      },
      select: { id: true, userId: true, buyerEmail: true, reference: true },
    });
    if (affected.length === 0) return;

    // The zone the show is IN, not the reader's. A time rendered in the wrong zone is the
    // one mistake this message cannot survive: it sends somebody out on the wrong evening.
    const zone = await tx.eventSession.findUnique({
      where: { id: sessionId },
      select: {
        screen: { select: SHOW_ZONE_SCREEN_SELECT },
        event: { select: { title: true, venue: { select: { timezone: true, country: true } } } },
      },
    });

    await this.notifications.fanOutCritical(tx, {
      type: NotificationType.SHOW_CHANGED,
      recipients: affected.map((b) => ({
        userId: b.userId,
        toEmail: b.buyerEmail,
        payload: {
          bookingId: b.id,
          reference: b.reference ?? '',
          eventTitle: zone?.event?.title ?? '',
          // Part of the dedupe subject as well as the message: a show rescheduled twice is
          // two pieces of news, and only the second one is still true.
          startsAt: startsAt.toISOString(),
          // The time it replaced, read by the caller before the update. The screen does not
          // change in a reschedule, so there is no previous location to send.
          previousStartsAt: previousStartsAt.toISOString(),
          timeZone: showTimezone(zone?.screen, zone?.event?.venue) ?? '',
        },
      })),
    });
  }

  /**
   * The platform team's copy of a moved date. Keyed on the date, its new time AND the version of
   * the date that was moved (its `updatedAt` before the save), so a retried save sends nothing
   * new (it is not a move: `moved` is false) and every real move is its own notice - including
   * A to B, back to A, and to B again, which a key on the new time alone swallowed.
   */
  private async noticeReschedule(
    user: RequestUser,
    session: { id: string; eventId: string; startsAt: Date; updatedAt: Date },
    startsAt: Date,
  ) {
    await this.lifecycleNotices?.notify({
      action: 'RESCHEDULED',
      eventId: session.eventId,
      actorUserId: user.id,
      session: { id: session.id, startsAt, previousStartsAt: session.startsAt },
      discriminator: `${session.id}@${startsAt.toISOString()}~${session.updatedAt.getTime()}`,
    });
  }

  /** One audit shape for every scheduling operation, so the trail is queryable. */
  private async recordShowAudit(
    user: RequestUser,
    session: { id: string; screenId: string | null; event: { organizationId: string } },
    action: string,
    metadata: Record<string, unknown>,
  ) {
    await this.audit?.record({
      actorUserId: user.id,
      organizationId: session.event.organizationId,
      action,
      entityType: 'EventSession',
      entityId: session.id,
      metadata: { screenId: session.screenId, ...metadata },
    });
  }

  async listShows(user: RequestUser, movieId: string): Promise<ShowRowView[]> {
    const movie = await this.prisma.movie.findUnique({ where: { id: movieId } });
    if (!movie)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Movie not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, movie.organizationId);

    const sessions = await this.prisma.eventSession.findMany({
      where: {
        screenId: { not: null },
        event: { movieId, experienceType: ExperienceType.MOVIE },
      },
      orderBy: { startsAt: 'asc' },
      include: {
        screen: { include: { cinema: { select: { id: true, name: true } } } },
        event: { select: { movieId: true, movie: { select: { title: true } } } },
        ticketTypes: { select: { salesStartAt: true, salesEndAt: true } },
      },
    });
    if (sessions.length === 0) return [];

    const grouped = await this.prisma.showSeat.groupBy({
      by: ['eventSessionId', 'status'],
      where: { eventSessionId: { in: sessions.map((s) => s.id) } },
      _count: { _all: true },
    });
    const totals = new Map<string, number>();
    const sold = new Map<string, number>();
    for (const g of grouped) {
      totals.set(g.eventSessionId, (totals.get(g.eventSessionId) ?? 0) + g._count._all);
      if (g.status === 'SOLD') sold.set(g.eventSessionId, g._count._all);
    }

    return sessions.map((s) => toShowRow(s, sold, totals));
  }

  /**
   * One cinema's schedule for one LOCAL day, which is how a theater actually works.
   *
   * The existing listing is per-movie, and an operator does not think per-movie: they think
   * "what is on Screen 2 today". Building that from the per-movie endpoint would mean the
   * client fetching every film and reassembling the day, which is both slow and a place for
   * the two views to disagree.
   *
   * The day window is resolved through the venue's zone, not a UTC midnight, for the same
   * reason copying is: a 23:45 show belongs to the day the operator calls it.
   */
  async cinemaSchedule(
    user: RequestUser,
    cinemaId: string,
    params: { date?: string; from?: string; to?: string; timezone?: string },
  ): Promise<ShowRowView[]> {
    const cinema = await this.prisma.cinema.findUnique({ where: { id: cinemaId } });
    if (!cinema)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Cinema not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, cinema.organizationId);

    /*
      The CINEMA decides its own local dates.

      An explicit `timezone` is still honoured — it is how an operator asks "what does this
      day look like in another zone" — but the default is the venue's stored zone, never a
      hardcoded launch market and never the caller's. A wrong zone here does not throw; it
      silently returns a different day, which is the worst failure mode available.
    */
    const timezone = params.timezone ?? cinema.timezone;

    /**
     * A single local day, or an inclusive local-date RANGE for week planning.
     *
     * `date` remains supported and unchanged, so the day view is untouched. A range is
     * expressed as first and last LOCAL calendar dates inclusive — "Mon to Sun" means what
     * an operator means by it — and resolved to instants through the cinema's zone, so a
     * 23:45 show belongs to the day it is advertised on rather than to UTC midnight.
     *
     * Bounded at 14 days. A week view needs seven; the ceiling exists so an unbounded query
     * cannot be used to pull a cinema's entire programme in one unauthenticated-feeling
     * request, and so the single grouped seat-count query below stays cheap.
     */
    const startLabel = params.from ?? params.date;
    const endLabel = params.to ?? params.date;
    if (!startLabel || !endLabel) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Provide either a date or a from/to range.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (endLabel < startLabel) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The range ends before it starts.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const spanDays = datesInRange(startLabel, endLabel).length;
    if (spanDays === 0 || spanDays > MAX_SCHEDULE_RANGE_DAYS) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `A schedule range must cover between 1 and ${MAX_SCHEDULE_RANGE_DAYS} days.`,
        HttpStatus.BAD_REQUEST,
      );
    }

    const from = zonedWallClockToInstant(startLabel, '00:00', timezone);
    const to = zonedWallClockToInstant(nextDateLabel(endLabel), '00:00', timezone);

    const sessions = await this.prisma.eventSession.findMany({
      where: {
        startsAt: { gte: from, lt: to },
        screen: { cinemaId },
        event: { experienceType: ExperienceType.MOVIE },
      },
      // Chronological first: a week view groups by local day, and a day view reads as a
      // timeline. Grouping by screen is the client's job and is cheap; re-sorting a
      // screen-ordered list into time order is not.
      orderBy: [{ startsAt: 'asc' }, { screenId: 'asc' }],
      include: {
        screen: { include: { cinema: { select: { id: true, name: true } } } },
        event: { select: { movieId: true, movie: { select: { title: true } } } },
        ticketTypes: { select: { salesStartAt: true, salesEndAt: true } },
      },
    });
    if (sessions.length === 0) return [];

    // One grouped query for the whole day rather than one per show: a busy multiplex day is
    // dozens of sessions and this is the operator's landing page.
    const grouped = await this.prisma.showSeat.groupBy({
      by: ['eventSessionId', 'status'],
      where: { eventSessionId: { in: sessions.map((s) => s.id) } },
      _count: { _all: true },
    });
    const totals = new Map<string, number>();
    const sold = new Map<string, number>();
    for (const g of grouped) {
      totals.set(g.eventSessionId, (totals.get(g.eventSessionId) ?? 0) + g._count._all);
      if (g.status === 'SOLD') sold.set(g.eventSessionId, g._count._all);
    }
    return sessions.map((s) => toShowRow(s, sold, totals));
  }

  // ─── Public seat layout ───

  /**
   * The layout a show's seats actually belong to, read from the seats themselves.
   *
   * The authoritative answer when `EventSession.seatMapId` was never set. One seat is enough:
   * a session's ShowSeat rows are materialised from a single layout in one transaction.
   */
  private async layoutFromShowSeats(
    sessionId: string,
    options: { withSeats: boolean; sectionId?: string } = { withSeats: true },
  ) {
    const anySeat = await this.prisma.showSeat.findFirst({
      where: { eventSessionId: sessionId },
      select: { seat: { select: { seatMapId: true } } },
    });
    if (!anySeat) return null;
    return this.prisma.seatMap.findUnique({
      where: { id: anySeat.seat.seatMapId },
      include: {
        categories: { orderBy: { sortOrder: 'asc' } },
        zones: { orderBy: { sortOrder: 'asc' } },
        sections: {
          orderBy: { sortOrder: 'asc' },
          // Mirrors the pinned-layout query above: no seats for an overview, one block's
          // when a block was named. A fallback that always loaded everything would make
          // this the one route through which a fourteen-thousand-seat payload still escapes.
          ...(options.withSeats
            ? {
                include: {
                  rows: {
                    orderBy: { sortOrder: 'asc' },
                    include: { seats: { orderBy: { colIndex: 'asc' } } },
                  },
                },
              }
            : {}),
          ...(options.sectionId ? { where: { id: options.sectionId } } : {}),
        },
      },
    });
  }

  /**
   * Is this show's layout sectioned, whichever way we end up finding it?
   *
   * Asked before the main query, because the answer decides how much of the layout to load.
   * It has to follow the SAME fallback the read itself does: a session created outside
   * `scheduleShow` has no `seatMapId` — the seed makes several — and consulting only the pin
   * would call such a show GRID and send its whole venue.
   */
  private async resolveLayoutKind(sessionId: string): Promise<string | null> {
    const pinned = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      select: { seatMap: { select: { layoutKind: true } } },
    });
    if (pinned?.seatMap) return pinned.seatMap.layoutKind;
    const anySeat = await this.prisma.showSeat.findFirst({
      where: { eventSessionId: sessionId },
      select: { seat: { select: { seatMap: { select: { layoutKind: true } } } } },
    });
    return anySeat?.seat.seatMap?.layoutKind ?? null;
  }

  /**
   * Which show a seat page is for: the film or event, the cinema and screen, and when — in the
   * zone the show is advertised in.
   *
   * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
   * The seat layout carries nothing about the show itself, so the seat page could put nothing
   * above the map but "Select seats". A buyer who arrived from a shared link, or refreshed,
   * could not tell which film, which cinema or which day they were choosing seats for — the
   * one thing every other ticketing app states first.
   *
   * Public on exactly the layout's terms: only a published event's show, and "not found" for
   * anything else, so it confirms nothing about an unpublished one. The film is included only
   * while it is itself published; an unpublished film still lets the published listing sell.
   */
  async getPublicShowSummary(sessionId: string) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        status: true,
        event: {
          select: {
            id: true,
            slug: true,
            title: true,
            status: true,
            experienceType: true,
            refundsEnabled: true,
            // Whether its organizer is public (organizations/public-organizer.ts).
            organization: { select: { status: true, name: true } },
            venue: { select: { name: true, city: true, country: true, timezone: true } },
            movie: {
              select: {
                slug: true,
                title: true,
                certificate: true,
                language: true,
                runtimeMinutes: true,
                genres: true,
                posterUrl: true,
                status: true,
              },
            },
          },
        },
        screen: {
          select: {
            name: true,
            screenType: true,
            // The space's venue: the show's zone is the venue's first (`showTimezone`).
            venue: { select: { timezone: true, country: true } },
            cinema: { select: { id: true, name: true, timezone: true, country: true } },
          },
        },
      },
    });
    if (
      !session ||
      session.event.status !== EventStatus.PUBLISHED ||
      !isPublicOrganizer(session.event.organization?.status)
    ) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Show not found.', HttpStatus.NOT_FOUND);
    }

    /*
      The zone the buyer's ticket prints, asked in one place (`showTimezone`).

      This read `spaceTimezone(screen)` over a screen selected without its venue, so a room in
      a venue (no cinema) answered null and the seat page header fell to the READER's clock:
      on QA a Hyderabad 11:01 pm show read "10:31 am" in a Denver browser, while its booking
      said 11:01 pm GMT+5:30. The ticket's own order (the venue first, see `showTimezone`)
      is what a buyer checks this page against.
    */
    const zone = showTimezone(session.screen, session.event.venue);
    let localDate: string;
    try {
      // en-CA formats as YYYY-MM-DD, the shape every date filter here already uses. An
      // unknown zone falls to the catch below rather than being guessed at.
      if (!zone) throw new Error('no timezone');
      localDate = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(session.startsAt);
    } catch {
      // A zone name Intl does not know. Zones are validated on write; this only keeps one bad
      // row from failing the whole page.
      localDate = session.startsAt.toISOString().slice(0, 10);
    }
    const movie = session.event.movie;

    /*
      ── CAN A BUYER ACTUALLY BUY THIS ────────────────────────────────────────────────
      Found on QA: a show whose every checkout was refused (no state price rules for
      Telangana) let the buyer pick seats, press "Proceed to pay", and read a toast that was
      gone in three seconds. The storefront could not have known sooner - nothing told it.

      Asked here of the same function checkout refuses a sale with, so the answer cannot
      differ from the one the buyer would meet. Only the fact that the show is closed, and
      which ticket types, leaves the server: the reason is about our configuration and a
      state's rate order, and it is the organizer's to read, not the buyer's.

      Closed means NOTHING on the show can be bought. One unmapped seat category does not
      close a room whose other seats sell - checkout would take those - so those ticket types
      are listed instead.
    */
    const eligibility = this.saleEligibility
      ? await this.saleEligibility.forSession(session.id)
      : null;
    const closedTicketTypeIds = eligibility
      ? [...new Set(eligibility.blockers.flatMap((b) => b.ticketTypeIds))]
      : [];
    const open =
      !eligibility || eligibility.sellable || eligibility.sellableTicketTypeIds.length > 0;

    return {
      sessionId: session.id,
      startsAt: session.startsAt.toISOString(),
      endsAt: session.endsAt.toISOString(),
      status: session.status,
      timeZone: zone,
      localDate,
      event: {
        id: session.event.id,
        slug: session.event.slug,
        title: session.event.title,
        experienceType: session.event.experienceType,
        refundsEnabled: session.event.refundsEnabled,
      },
      // Who sells it. Public already (the organizer's page), and named on the guest email box.
      organizer: { name: session.event.organization?.name ?? '' },
      movie:
        movie && movie.status === 'PUBLISHED'
          ? {
              slug: movie.slug,
              title: movie.title,
              certificate: movie.certificate,
              language: movie.language,
              runtimeMinutes: movie.runtimeMinutes,
              genres: movie.genres,
              posterUrl: movie.posterUrl,
            }
          : null,
      venue: {
        name: session.event.venue.name,
        city: session.event.venue.city,
        country: session.event.venue.country,
      },
      cinema: session.screen?.cinema
        ? { id: session.screen.cinema.id, name: session.screen.cinema.name }
        : null,
      screen: session.screen
        ? {
            name: session.screen.name,
            /*
              A projection format ("2D", "IMAX") describes a cinema screen. Every space carries
              a `screenType` - it defaults to "2D" - so without this a basketball game and an
              auditorium recital were badged "2D" on the seat page.
            */
            format: session.screen.cinema ? session.screen.screenType : null,
          }
        : null,
      onlineBooking: {
        open,
        /** One sentence for clients with no translations of their own. Never the reason. */
        message: open ? null : BUYER_SALE_NOT_OPEN,
        closedTicketTypeIds,
      },
    };
  }

  /**
   * The seat layout a customer picks from.
   *
   * ── TWO SHAPES, FOR ONE REASON ─────────────────────────────────────────────────
   * A cinema is a couple of hundred seats and is sent whole, exactly as it always was.
   * A stadium is fourteen thousand, and sending that to a phone is not a slow page — it is
   * several megabytes of JSON before anything is drawn, on the screen where most tickets
   * are bought.
   *
   * So a SECTIONED venue is read in two steps: an overview of blocks with their outlines
   * and how much is left in each, then the seats of the one block the customer picked.
   * `sectionId` selects the second. GRID layouts ignore it entirely and keep returning
   * everything, so nothing that already works changes shape.
   */
  async getPublicSeatLayout(sessionId: string, sectionId?: string) {
    /*
      Reads the layout version PINNED TO THE SHOW, not the screen's current one.

      This is the single most important consequence of versioning. Reading
      `session.screen.seatMap` — which is what this did — would render tomorrow's re-seated
      room to a customer looking at a show that was sold from the old layout: seats that no
      longer exist, prices from a different tier, and a seat map that disagrees with the
      ticket in their hand.

      `session.seatMap` is set at scheduling time and backfilled for every pre-existing show,
      so the answer is always the room the show is actually being played in.
    */
    /*
      What to load depends on the answer, and it has to be decided before the query.

      Including `showSeats: true` is fourteen thousand rows for a stadium — pulled even to
      answer "how many are left in each block", where a grouped count does the same job in
      one row per block. So the shape of the layout is read first, cheaply, and the heavy
      include only happens for the reads that genuinely need every seat.
    */
    const exists = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        event: { select: { status: true, organization: { select: { status: true } } } },
      },
    });
    /*
      Only a published event's seats are public — the rule the public event page applies.
      This read never asked, so a draft or rejected event's room, prices and sales could be
      read by anyone holding a session id. Answered as "not found", as the event page does,
      so it does not confirm that an unpublished show exists.
    */
    // And only while its organizer is approved: a suspended organizer's seat map is not public.
    if (
      !exists ||
      exists.event.status !== EventStatus.PUBLISHED ||
      !isPublicOrganizer(exists.event.organization?.status)
    ) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Show not found or has no seat layout.',
        HttpStatus.NOT_FOUND,
      );
    }
    const isSectionedOverview =
      (await this.resolveLayoutKind(sessionId)) === 'SECTIONED' && !sectionId;

    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      include: {
        ticketTypes: true,
        showZones: true,
        // The venue's country, so the seat screen can ask an Indian buyer for their state
        // and no one else. Derived from the venue rather than from the currency: currency
        // follows the venue on this platform, and reading that relationship backwards is an
        // inference where a fact is available.
        // The event's fee terms too, for the all-in seat prices of a US show (#785).
        event: {
          select: {
            id: true,
            organizationId: true,
            feeMode: true,
            // The facts the checkout prices a ticket by, so the map's all-in price is its quote.
            taxCategory: true,
            organization: { select: { registeredCountry: true, registeredRegion: true } },
            venue: { select: { country: true, region: true } },
          },
        },
        // Skipped for the overview: a grouped count answers it without the rows.
        showSeats: !isSectionedOverview,
        seatMap: {
          include: {
            categories: { orderBy: { sortOrder: 'asc' } },
            zones: { orderBy: { sortOrder: 'asc' } },
            sections: {
              orderBy: { sortOrder: 'asc' },
              // One block's seats when a block was asked for, none for an overview, and
              // everything for a cinema.
              ...(isSectionedOverview
                ? {}
                : {
                    include: {
                      rows: {
                        orderBy: { sortOrder: 'asc' },
                        include: { seats: { orderBy: { colIndex: 'asc' } } },
                      },
                    },
                  }),
              ...(sectionId ? { where: { id: sectionId } } : {}),
            },
          },
        },
      },
    });
    if (!session) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Show not found or has no seat layout.',
        HttpStatus.NOT_FOUND,
      );
    }

    /*
      Fall back to the show's own seats when the pin is missing.

      `seatMapId` is a record of a decision, not the ground truth — the seats are. Any code
      path that creates an EventSession without going through `scheduleShow` leaves the
      column null, and the seed does exactly that, which took the whole customer booking
      journey down with a 404 in CI while passing locally against an older database.

      Deriving from ShowSeat -> Seat -> seatMap is the same answer the migration computed for
      pre-existing shows, so old rows, seeded rows and scheduled rows all resolve identically
      and no future caller can forget.
    */
    const seatMap =
      session.seatMap ??
      (await this.layoutFromShowSeats(sessionId, {
        withSeats: !isSectionedOverview,
        sectionId,
      }));
    if (!seatMap) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Show not found or has no seat layout.',
        HttpStatus.NOT_FOUND,
      );
    }

    const ticketTypeByCategory = new Map(
      session.ticketTypes
        .filter((t) => t.seatCategoryId)
        .map((t) => [t.seatCategoryId as string, t]),
    );

    /** What a seat in this category actually costs tonight: the show's price, else the base. */
    const priceFor = (categoryId: string, basePriceMinor: number) =>
      ticketTypeByCategory.get(categoryId)?.priceMinor ?? basePriceMinor;

    const categories = seatMap.categories.map((c) => ({
      id: c.id,
      ticketTypeId: ticketTypeByCategory.get(c.id)?.id ?? null,
      name: c.name,
      colorHex: c.colorHex,
      priceMinor: priceFor(c.id, c.basePriceMinor),
    }));
    // 'all_in' for a US show: the map leads with each face price's all-in figure (#785).
    const priceDisplay = await this.seatMapPriceDisplay(
      session,
      categories.map((c) => c.priceMinor),
    );

    const focal = {
      kind: seatMap.focalPoint,
      label: seatMap.focalLabel ?? DEFAULT_FOCAL_LABEL[seatMap.focalPoint] ?? 'STAGE',
      shape: seatMap.focalShape ?? null,
    };

    if (isSectionedOverview) {
      const summaries = await this.sectionAvailability(sessionId);
      const zoneTicketType = new Map(
        session.ticketTypes.filter((t) => t.seatZoneId).map((t) => [t.seatZoneId as string, t]),
      );
      const showZone = new Map(session.showZones.map((z) => [z.zoneId, z]));
      return {
        sessionId: session.id,
        seatMapId: seatMap.id,
        /*
          The discriminant, and it is `view` rather than `layoutKind` on purpose.

          What a caller needs to know is whether this payload contains seats, and layoutKind
          cannot answer that — a SECTIONED venue returns an overview OR one block's seats
          depending on what was asked for. Naming the view says it directly, so a client
          that reaches for `rows` on an overview fails to compile instead of rendering an
          empty grid and telling the customer the block is sold out.
        */
        view: 'overview' as const,
        layoutKind: 'SECTIONED' as const,
        focal,
        // Entrances, exits, walkways: drawn so a buyer can tell where they will walk in.
        landmarks: asLandmarks(seatMap.landmarks),
        categories,
        country: session.event?.venue?.country ?? null,
        ...priceDisplay,
        // No `sections[].rows` at all, deliberately: the client cannot accidentally render
        // a half-loaded seat grid, because there is nothing there to half-render.
        sections: [
          // A block whose every seat is hidden for this event is not drawn at all.
          ...seatMap.sections
            .filter((sec) => summaries.has(sec.id))
            .map((sec) => {
              const summary = summaries.get(sec.id);
              const prices = (summary?.categoryIds ?? []).map((id) => {
                const category = seatMap.categories.find((c) => c.id === id);
                return category ? priceFor(category.id, category.basePriceMinor) : null;
              });
              const known = prices.filter((p): p is number => p !== null);
              const main = seatMap.categories.find(
                (c) => c.id === dominantCategoryId(summary?.seatsByCategory),
              );
              return {
                id: sec.id,
                kind: 'SECTION' as const,
                // The map paints each block in its category's colour, so a buyer can see where each
                // price is. A mixed block shows the category most of its seats are in.
                colorHex: main?.colorHex ?? null,
                categoryName: main?.name ?? null,
                name: sec.name,
                shape: sec.shape ?? null,
                labelX: sec.labelX,
                labelY: sec.labelY,
                tier: sec.tier,
                rotationDeg: sec.rotationDeg,
                curveDeg: sec.curveDeg,
                arrangement: asArrangement(sec.arrangement),
                soldWhole: sec.soldWhole,
                availableCount: summary?.available ?? 0,
                /*
                Why a block has nothing to pick, in one word for the map: ON_SALE, SOLD_OUT
                (somebody bought or is buying its seats) or CLOSED (the organizer took it off
                sale for this event and nothing in it was sold).
              */
                state:
                  (summary?.available ?? 0) > 0
                    ? ('ON_SALE' as const)
                    : (summary?.taken ?? 0) > 0
                      ? ('SOLD_OUT' as const)
                      : ('CLOSED' as const),
                totalCount: summary?.total ?? 0,
                priceMinorFrom: known.length > 0 ? Math.min(...known) : null,
                priceMinorTo: known.length > 0 ? Math.max(...known) : null,
              };
            }),
          ...seatMap.zones.map((zone) => {
            const inventory = showZone.get(zone.id);
            const ticket = zoneTicketType.get(zone.id);
            const available = inventory
              ? Math.max(0, inventory.capacity - inventory.sold - inventory.held)
              : 0;
            const zoneCategory = seatMap.categories.find((c) => c.id === zone.categoryId);
            return {
              id: zone.id,
              kind: 'ZONE' as const,
              colorHex: zoneCategory?.colorHex ?? null,
              categoryName: zoneCategory?.name ?? null,
              name: zone.name,
              shape: zone.shape ?? null,
              labelX: zone.labelX,
              labelY: zone.labelY,
              tier: null,
              rotationDeg: 0,
              availableCount: available,
              totalCount: inventory?.capacity ?? zone.capacity,
              priceMinorFrom: ticket?.priceMinor ?? null,
              priceMinorTo: ticket?.priceMinor ?? null,
            };
          }),
        ],
      };
    }

    const statusBySeat = new Map(session.showSeats.map((ss) => [ss.seatId, ss.status]));
    /*
      Seats the organizer hid for this event are not sent at all: not drawn, not counted, not
      offered. A row or block with nothing left to show goes with them, so a concert with the
      seats behind the stage hidden simply has no seats behind the stage.
    */
    const hidden = new Set(
      session.showSeats
        .filter((ss) => ss.overrideKind === 'HIDDEN' || ss.eventClosedKind === 'HIDDEN')
        .map((ss) => ss.seatId),
    );
    const shown = (seat: { id: string; kind: string }) =>
      seat.kind !== 'GAP' && !hidden.has(seat.id);

    /*
      The include above is conditional, so TypeScript sees a union: sections with rows, and
      sections without. Only the overview produces the latter and it returned two blocks
      ago, so this narrows to the shape that actually arrived — rather than widening every
      downstream type with an optional `rows` that is never actually absent here.
    */
    type DetailedSection = (typeof seatMap.sections)[number] & {
      rows: {
        label: string;
        offsetHalf: number;
        seats: {
          id: string;
          label: string;
          colIndex: number;
          seatCategoryId: string;
          kind: string;
        }[];
      }[];
    };

    return {
      sessionId: session.id,
      seatMapId: seatMap.id,
      view: 'seats' as const,
      layoutKind: seatMap.layoutKind,
      focal,
      landmarks: asLandmarks(seatMap.landmarks),
      categories,
      country: session.event?.venue?.country ?? null,
      ...priceDisplay,
      sections: (seatMap.sections as DetailedSection[])
        .map((s) => ({
          ...s,
          rows: s.rows.filter((r) => r.seats.some(shown)),
        }))
        .filter((s) => s.rows.length > 0)
        .map((s) => ({
          // Newly exposed so the client can ask for one block by id and, on the way back,
          // know which block it is looking at.
          id: s.id,
          name: s.name,
          shape: s.shape ?? null,
          tier: s.tier,
          rotationDeg: s.rotationDeg,
          curveDeg: s.curveDeg,
          arrangement: asArrangement(s.arrangement),
          /* Each row is one box or table: picking a seat picks the row. Enforced on hold. */
          soldWhole: s.soldWhole,
          rows: s.rows.map((r) => {
            /* A box with a sold seat is not on sale: its free seats are shown as unavailable. */
            const partSold =
              s.soldWhole && r.seats.some((seat) => statusBySeat.get(seat.id) === 'SOLD');
            const statusOf = (id: string) => {
              const status = statusBySeat.get(id) ?? 'AVAILABLE';
              return partSold && status === 'AVAILABLE' ? 'BLOCKED' : status;
            };
            return {
              label: r.label,
              offsetHalf: r.offsetHalf,
              /*
            Gaps are dropped and `kind` travels with everything else.

            Two separate failures were behind this. A GAP reached the customer as an ordinary
            available seat, so an aisle could be bought. And a WHEELCHAIR space was
            indistinguishable from any other seat, so the one customer who needs to find it
            could not — while somebody who does not need it took it without knowing.

            The organizer's own read has always returned `kind`. Only the customer was kept
            in the dark.
          */
              seats: r.seats.filter(shown).map((seat) => ({
                id: seat.id,
                label: seat.label,
                colIndex: seat.colIndex,
                categoryId: seat.seatCategoryId,
                kind: seat.kind,
                status: statusOf(seat.id),
              })),
            };
          }),
        })),
    };
  }

  /**
   * How much is left in each block, counted in the database.
   *
   * One grouped statement rather than loading every ShowSeat and counting in Node. For a
   * stadium that is the difference between a few dozen rows and fourteen thousand, on the
   * request that renders first and is therefore the one people wait for.
   *
   * GAP seats are excluded: an aisle is not capacity, and counting it makes a sold-out
   * block look like it has space.
   */
  private async sectionAvailability(sessionId: string) {
    const rows = await this.prisma.$queryRaw<
      {
        sectionId: string;
        status: string;
        seatCategoryId: string;
        partSold: boolean;
        count: bigint;
      }[]
    >`
      SELECT r."sectionId"        AS "sectionId",
             ss."status"          AS "status",
             s."seatCategoryId"   AS "seatCategoryId",
             (ss."status" = 'AVAILABLE' AND ${IN_PART_SOLD_UNIT}) AS "partSold",
             COUNT(*)             AS "count"
        FROM "ShowSeat" ss
        JOIN "Seat" s     ON s.id = ss."seatId"
        JOIN "SeatRow" r  ON r.id = s."rowId"
       WHERE ss."eventSessionId" = ${sessionId}
         AND s."kind" <> 'GAP'
         AND ss."overrideKind" IS DISTINCT FROM 'HIDDEN'
         AND ss."eventClosedKind" IS DISTINCT FROM 'HIDDEN'
       GROUP BY 1, 2, 3, 4
    `;

    const bySection = new Map<
      string,
      {
        available: number;
        /** Sold or in somebody's checkout. */
        taken: number;
        total: number;
        categoryIds: string[];
        seatsByCategory: Map<string, number>;
      }
    >();
    for (const row of rows) {
      const entry = bySection.get(row.sectionId) ?? {
        available: 0,
        taken: 0,
        total: 0,
        categoryIds: [] as string[],
        seatsByCategory: new Map<string, number>(),
      };
      const n = Number(row.count);
      entry.total += n;
      entry.seatsByCategory.set(
        row.seatCategoryId,
        (entry.seatsByCategory.get(row.seatCategoryId) ?? 0) + n,
      );
      // Only AVAILABLE counts as available. HELD is somebody mid-checkout and BLOCKED is an
      // operator decision; showing either as free is how two people reach for one seat.
      // The free seats of a box with a sold seat are not on sale (whole-rows.ts).
      if (row.status === 'AVAILABLE' && !row.partSold) entry.available += n;
      if (row.status === 'SOLD' || row.status === 'HELD') entry.taken += n;
      if (!entry.categoryIds.includes(row.seatCategoryId)) {
        entry.categoryIds.push(row.seatCategoryId);
      }
      bySection.set(row.sectionId, entry);
    }
    return bySection;
  }
}
