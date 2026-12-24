import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { canQueryRaw } from '../inventory/seated-availability';
import {
  TEST_EVENT_DEPENDENCY_SQL,
  testEventCountsFromRow,
  testEventVerdict,
  isReservedEmail,
  PHONE_ONLY_EMAIL_DOMAIN,
} from '@eticketsgo/shared-types';
import {
  emptySessionSeatCounts,
  seatCountsBySession,
  capacityByEvent,
  sumCapacity,
  type SessionSeatCounts,
} from '../shows/session-seat-counts';
import { Prisma, Prisma as PrismaNamespace, PaymentStatus } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import * as QRCode from 'qrcode';
import { createHash, randomBytes } from 'node:crypto';
import {
  AdminPermission,
  BookingStatus,
  EventStatus,
  Role,
  SessionStatus,
  NotificationType,
  effectiveSpaceKind,
  paymentOutcome,
  reachedGatewayOf,
  TEST_EVENT_REASON_MIN,
  withShareSource,
} from '@eticketsgo/shared-types';
import type {
  CreateEventInput,
  EventSalesWindowInput,
  EventAvailabilityInput,
  CreateSessionInput,
  CreateTicketTypeInput,
  UpdateTicketTypeInput,
  ReviewDecisionInput,
} from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService, type PlatformPolicy } from '../tenancy/org-access.service';
import { AuditService } from '../audit/audit.service';
import { AdminAudienceService } from '../notifications/admin-audience.service';
import { AppException, ErrorCodes } from '../common/errors';
import { BANK_ACCOUNT_FACTS, payoutSetupStatus } from '../organizations/payout-setup-status';
import { automaticPayoutProviders } from '../organizations/automatic-payout-providers';
import { adminConsoleLink, redirectUrl } from '../common/console-urls';
import { EventLifecycleNoticeService } from '../notifications/producers/event-lifecycle-notices.service';
import { removalModes, reviewerHasSeen } from './event-lifecycle';
import { isStaff } from '../auth/mfa/mfa.service';
import { assembleAdminTicketing, type PriceRow } from './admin-event-ticketing';
import { requireCommerceCurrency } from '../common/commerce-currency';
import { EventSellabilityService } from './event-sellability.service';
import { ShowsService } from '../shows/shows.service';
import { CancellationRefundsService } from '../refunds/cancellation-refunds.service';
import { cancelImpact, feeBackFacts, totalsByCurrency } from './event-cancel-impact';
import {
  PROVIDER_COST_PAYMENT_SELECT,
  ProcessingFeePreviewService,
} from '../payments/processing-fee/processing-fee-preview.service';
import { resolveProviderCosts } from '../payments/processing-fee/provider-cost';
import {
  UNDECIDED_DECISION,
  adminDecision,
  cancellationColumns,
  organizerDecision,
  type AdminCancelEventInput,
  type CancellationDecision,
  type ResolveRemainingDateInput,
} from '../refunds/cancellation-responsibility';
import { independenceFailure } from '../payouts/payout-account-safety';
import type { RequestUser } from '../common/decorators';
import { isUniqueViolation } from './request-key';
import { EventModerationService, type ReviewKind } from './moderation/event-moderation.service';
import { reviewFacts } from './moderation/review-facts';
import {
  EVENT_IMAGE_URL_SELECT,
  coverImagePath,
  coverImageVariants,
  eventImageOrder,
  eventImagesView,
} from './event-image';
import { assembleOrgEventExtras } from './org-event-list';
import {
  adminEventPageSql,
  adminEventStatusCountSql,
  assembleStatusCounts,
  type AdminEventFilters,
  type AdminEventListQuery,
} from './admin-event-list';
import {
  ADMIN_CALENDAR_SELECT,
  CALENDAR_LIMIT,
  adminCalendarRow,
  adminCalendarWhere,
  type AdminCalendarDbRow,
  type AdminCalendarQuery,
} from './admin-event-calendar';
import {
  SHOW_ZONE_SCREEN_SELECT,
  showTimezone,
  spaceOrganizationId,
  spaceVenueName,
} from '../spaces/space-owner';
import { ratedTaxCategories, requiresTaxClassification } from '../pricing/tax-calculator';
import { taxRuleFromRow } from '../tax/tax-rule-row';
import { currencyForCountry } from '../common/country';
import {
  countsTowardsCap,
  overCapBy,
  refuseOverCap,
  standingCapProblem,
} from './standing-capacity';

const ORGANIZER_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];

function paginate(page: number, pageSize: number, total: number) {
  return { page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
}

/**
 * An event's slug: the title made URL-safe, then a hyphen and six random hex digits. The
 * suffix means a slug is never shorter than seven characters, so it can never be one of the
 * storefront's two-letter country segments (`/events/in/<city>`, `/events/us/<city>`); see
 * event-slug.spec.ts.
 */
export function slugify(title: string): string {
  return `${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')}-${randomBytes(3).toString('hex')}`;
}

/**
 * A free event's ticket types must cost nothing.
 *
 * Guarded here rather than left to the organizer's care because the booking path trusts the
 * flag: a free event's booking skips the payment provider entirely. A priced ticket type on
 * a free event would therefore be given away, and the discrepancy would only surface in the
 * takings. Refused at the point of entry, where the person who typed the price is still
 * looking at the screen.
 */
function assertPriceFitsEvent(isFree: boolean, priceMinor: number) {
  if (isFree && priceMinor !== 0) {
    throw new AppException(
      ErrorCodes.CONFLICT,
      'This is a free event, so its tickets must be priced at zero. Turn off the free-event setting to charge for it.',
      HttpStatus.CONFLICT,
      { priceMinor },
    );
  }
}

/**
 * The details a reviewer approves, taken from `createEventSchema`: every field an organizer
 * sets on the event itself. What it is, where, what it costs a buyer and what they can get back.
 *
 * Images are deliberately absent — the owner decided a picture changes without review — and
 * they are not written through `update` anyway.
 *
 * The age limit, terms and artists are here because a buyer decides on them: raising an age
 * limit or adding "no refunds for late arrival" to the terms after a reviewer approved the
 * event is exactly the kind of change review exists to see.
 */
const REVIEWED_EVENT_FIELDS = [
  'title',
  'category',
  'typeLabel',
  'description',
  'venueId',
  'refundPolicy',
  'refundsEnabled',
  'refundCutoffHours',
  'feeMode',
  'isFree',
  'ageLimit',
  'termsAndConditions',
  'artists',
  // What the buyer is taxed at follows from it, so a change after approval is reviewed.
  'taxCategory',
] as const satisfies readonly (keyof CreateEventInput)[];

/**
 * Which reviewed details this patch actually changes.
 *
 * Compared value by value because the edit form sends every field on every save: counting a
 * field as changed merely for being present would send an event to review for pressing Save
 * twice. A blank text box and a field never filled in are the same content.
 */
function changedReviewedFields(
  event: Record<(typeof REVIEWED_EVENT_FIELDS)[number], unknown>,
  patch: Partial<CreateEventInput>,
): string[] {
  /*
    A list (the artists) is compared by content: two arrays are never `===`, so without this a
    Save that changed nothing would count as a change and send the event to review. An empty
    list, an empty string and a missing value are all "nothing".
  */
  const normalise = (value: unknown) => {
    if (value === '' || value === undefined || value === null) return null;
    if (Array.isArray(value)) return value.length ? JSON.stringify(value) : null;
    return value;
  };
  return REVIEWED_EVENT_FIELDS.filter(
    (field) => patch[field] !== undefined && normalise(patch[field]) !== normalise(event[field]),
  );
}

/**
 * The new event details, in the form the database stores them.
 *
 * Only keys the caller sent are returned, so an edit that leaves them out leaves them alone.
 * "Cleared" is stored as NULL whatever shape it arrived in - an empty list, an empty string, or
 * null - so the event page has one question to ask ("is there anything?") rather than three.
 * A JSON column is cleared with `Prisma.DbNull`; a plain `null` is refused by Prisma for JSON.
 */
interface EventDetailsData {
  ageLimit?: number | null;
  termsAndConditions?: string | null;
  artists?: Prisma.InputJsonValue | typeof PrismaNamespace.DbNull;
}

function eventDetailsData(input: Partial<CreateEventInput>): EventDetailsData {
  const data: EventDetailsData = {};
  if (input.ageLimit !== undefined) data.ageLimit = input.ageLimit;
  if (input.termsAndConditions !== undefined) {
    data.termsAndConditions = input.termsAndConditions?.trim() || null;
  }
  if (input.artists !== undefined) {
    data.artists = input.artists?.length
      ? (input.artists as unknown as Prisma.InputJsonValue)
      : PrismaNamespace.DbNull;
  }
  return data;
}

const PAUSED_BY_ADMIN_MESSAGE =
  'This event was paused by the platform team. Contact support to resume it.';

/** A ticket type that bookings or tickets name: refused, never deleted with its history. */
function ticketTypeHasHistory(details: Record<string, unknown>): AppException {
  return new AppException(
    ErrorCodes.TICKET_TYPE_HAS_HISTORY,
    'This ticket type has orders that use it, so it cannot be deleted. Deactivate it instead.',
    HttpStatus.CONFLICT,
    details,
  );
}

/** A ticket type with no history that a bundle still includes: refused, the bundle is kept. */
function ticketTypeInBundle(details: Record<string, unknown>): AppException {
  return new AppException(
    ErrorCodes.TICKET_TYPE_IN_BUNDLE,
    'This ticket type is part of a bundle, so it cannot be deleted. Remove it from the bundle first.',
    HttpStatus.CONFLICT,
    details,
  );
}

@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
    private readonly audience: AdminAudienceService,
    private readonly config: ConfigService,
    /*
      Seating a session is the same work cinema scheduling does, so it is the same code.
      ShowsModule does not import EventsModule, so this direction introduces no cycle.
    */
    private readonly shows: ShowsService,
    /*
      The same rules checkout applies, asked before the event goes live rather than after
      a customer has been taken to a seat map they cannot buy from.
    */
    private readonly sellabilityService: EventSellabilityService,
    /*
      ON THE END and optional, so the hand-built test harnesses keep compiling. The running app
      always has it (EventsModule imports RefundsModule); without it `cancelEvent` leaves the
      refunds to the ShowCancelled handler and the worker's sweep, as a date cancel does.
    */
    @Optional() private readonly cancellationRefunds?: CancellationRefundsService,
    /*
      What was approved and what changed since (see moderation/). Optional for the same reason as
      the one above; a harness that leaves it out gets one built on its own Prisma fake.
    */
    @Optional() moderation?: EventModerationService,
    /*
      Telling the platform team when an organizer cancels, archives or pauses an event they have
      seen. Optional and last, for the hand-built harnesses: without it nothing is sent, as before.
    */
    @Optional() private readonly lifecycleNotices?: EventLifecycleNoticeService,
    /*
      The provider's fee on each paid booking for the cancel preview, asked of the provider when
      not recorded. Optional and last, like the rest: absent, unrecorded fees are estimated.
    */
    @Optional() private readonly feePreview?: ProcessingFeePreviewService,
  ) {
    this.moderation = moderation ?? new EventModerationService(prisma);
  }

  private readonly moderation: EventModerationService;

  /**
   * What the reviewers are told about a submission: the event, the organizer, the kind of
   * review, and what changed. One revision is announced once per admin per review round
   * (`intentKey`), so a repeated submit or resume of the same content never sends a second
   * email.
   *
   * The round is the last decision. Keyed on the revision alone, an organizer who was rejected
   * and sent the same version back (to argue the case rather than change it) paged nobody:
   * the key matched the first submission's, the notice was dropped as a duplicate, and the
   * event sat under review unannounced (QA, 2026-12-08).
   */
  private async notifyReviewers(input: {
    eventId: string;
    eventTitle: string;
    organizationId: string;
    organizationName: string;
    submittedByUserId: string;
    kind: ReviewKind;
    previousStatus: string;
    revision: string;
  }) {
    const details = await this.moderation
      .notificationDetails(input.eventId, input.kind, input.previousStatus, input.revision)
      .catch(() => null);
    let round = 'first';
    try {
      const lastDecision = await this.prisma.auditLog.findFirst({
        where: {
          entityType: 'Event',
          entityId: input.eventId,
          action: { in: ['EVENT_APPROVED', 'EVENT_REJECTED', 'EVENT_AUTO_APPROVED'] },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      if (lastDecision?.id) round = lastDecision.id;
    } catch {
      // Without the round the key is still per revision: at worst a notice is deduplicated.
    }
    const facts = await this.reviewFactsFor(input.eventId);
    await this.audience.notifyAdmins(
      NotificationType.EVENT_SUBMITTED,
      {
        eventId: input.eventId,
        eventTitle: input.eventTitle,
        organizationId: input.organizationId,
        organizationName: input.organizationName,
        submittedByUserId: input.submittedByUserId,
        ...(details ?? { reviewKind: input.kind, previousStatus: input.previousStatus }),
        ...facts,
        ...this.reviewLinks(input.eventId, input.organizationId),
      },
      { intentKey: `event-review:${input.eventId}:${input.revision}:${round}` },
    );
  }

  /**
   * When, where and how much, for the reviewers' email. Best effort: a failed read sends the
   * notice without the extra rows rather than not sending it.
   */
  private async reviewFactsFor(eventId: string): Promise<Record<string, unknown>> {
    try {
      const event = await this.prisma.event.findUnique({
        where: { id: eventId },
        select: {
          isFree: true,
          venue: { select: { name: true, city: true, country: true, timezone: true } },
          sessions: {
            select: {
              startsAt: true,
              endsAt: true,
              status: true,
              screen: { select: SHOW_ZONE_SCREEN_SELECT },
              ticketTypes: { select: { priceMinor: true, currency: true, status: true } },
            },
          },
        },
      });
      return event ? reviewFacts(event) : {};
    } catch {
      return {};
    }
  }

  /**
   * An event's public page, on the customer site as configured.
   *
   * This goes onto organizers' posters and QR codes, so a wrong host is printed and cannot be
   * taken back. It used to be the first CORS origin - the Railway host on QA - for the same
   * reason as share links; see `SharingService.shareLink`.
   */
  private eventPublicUrl(slug: string): string {
    return redirectUrl(this.config, {
      site: 'customer',
      path: `/events/${slug}`,
      purpose: 'event public page',
    });
  }

  /**
   * The event, if the caller may act on it. The organization is the EVENT's, read here, never
   * one the client named.
   *
   * `platform` is passed only by the two operations platform staff have a workflow for (the
   * admin console's event page reads an event and can delete one); every other caller leaves
   * it out, which closes the operation to staff who are not members. See `OrgAccessService`.
   */
  private async loadOwnedEvent(
    user: RequestUser,
    id: string,
    roles = ORGANIZER_ROLES,
    platform?: PlatformPolicy,
  ) {
    const event = await this.prisma.event.findUnique({ where: { id } });
    if (!event)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, event.organizationId, roles, platform);
    return event;
  }

  /**
   * Creates a DRAFT event.
   *
   * ── ONE EVENT PER KEY ──────────────────────────────────────────────────────────────
   * With an `idempotencyKey`, a repeat of the same request - a double click, or the retry after
   * a network error whose first attempt did arrive - answers with the event the first one
   * made instead of a second copy. The key is claimed in the SAME transaction that writes the
   * event, so the two cannot disagree: a key exists exactly when its event does, and two
   * requests racing on one key end with one event (the second waits on the unique index, then
   * reads the winner's answer). Keys are per user, so one person's key can never return
   * another person's event, and a key reused for a different body is refused rather than
   * answered with an event that does not match what was sent.
   */
  async create(
    user: RequestUser,
    organizationId: string,
    input: CreateEventInput,
    idempotencyKey?: string,
  ) {
    await this.access.assertMember(user, organizationId, ORGANIZER_ROLES);
    const keyed = idempotencyKey
      ? {
          scope: `event:create:${user.id}`,
          key: idempotencyKey,
          requestHash: createHash('sha256')
            .update(JSON.stringify({ organizationId, ...input }))
            .digest('hex'),
        }
      : null;
    if (keyed) {
      const earlier = await this.createdForKey(keyed);
      if (earlier) return earlier;
    }
    const venue = await this.prisma.venue.findUnique({ where: { id: input.venueId } });
    if (!venue || venue.organizationId !== organizationId) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Venue not found for this organization.',
        HttpStatus.NOT_FOUND,
      );
    }
    const data = {
      organizationId,
      venueId: input.venueId,
      title: input.title,
      slug: slugify(input.title),
      category: input.category,
      typeLabel: input.typeLabel ?? null,
      description: input.description,
      refundPolicy: input.refundPolicy,
      /*
        The refund RULE, at last settable.

        `refundsEnabled` and `refundCutoffHours` have been on this model — and read by the
        refund path — since the terms stopped being a platform constant. Nothing ever wrote
        them. Every event took the defaults while its organizer typed their real terms into
        a free-text box the software ignored, so the prose a buyer read and the behaviour
        they got were two unrelated things.

        Omitted still means the schema defaults (refunds on, 48 hours), so an event created
        by anything that has not been updated behaves exactly as before.
      */
      ...(input.refundsEnabled !== undefined ? { refundsEnabled: input.refundsEnabled } : {}),
      ...(input.refundCutoffHours !== undefined
        ? { refundCutoffHours: input.refundCutoffHours }
        : {}),
      // Selling while the event runs: off unless asked for (events/sales-window.ts).
      ...(input.sellDuringEvent !== undefined ? { sellDuringEvent: input.sellDuringEvent } : {}),
      ...(input.sellDuringEventStopMinutes !== undefined
        ? { sellDuringEventStopMinutes: input.sellDuringEventStopMinutes }
        : {}),
      ...(input.availabilityDisplay !== undefined
        ? { availabilityDisplay: input.availabilityDisplay }
        : {}),
      ...(input.fewLeftThreshold !== undefined ? { fewLeftThreshold: input.fewLeftThreshold } : {}),
      ...(input.fillingFastPercent !== undefined
        ? { fillingFastPercent: input.fillingFastPercent }
        : {}),
      feeMode: input.feeMode,
      isFree: input.isFree,
      ...(input.attendanceMode ? { attendanceMode: input.attendanceMode } : {}),
      // Declared or absent - never guessed. See `Event.taxCategory`.
      ...(input.taxCategory !== undefined ? { taxCategory: input.taxCategory } : {}),
      ...eventDetailsData(input),
      status: EventStatus.DRAFT,
    };
    /*
      Without a key, exactly the write this always was. With one, the key is claimed in the
      same transaction as the event; a unique violation means another request with this key
      committed first, this one's event was rolled back, and the answer is the winner's.
    */
    if (!keyed) {
      const event = await this.prisma.event.create({ data });
      await this.recordCreated(user, organizationId, event.id);
      return event;
    }
    let event;
    try {
      event = await this.prisma.$transaction(async (tx) => {
        const created = await tx.event.create({ data });
        await tx.idempotencyRecord.create({
          data: { ...keyed, status: 'COMPLETED', responseJson: { eventId: created.id } },
        });
        return created;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const earlier = await this.createdForKey(keyed);
        if (earlier) return earlier;
      }
      throw err;
    }
    await this.recordCreated(user, organizationId, event.id);
    return event;
  }

  private async recordCreated(user: RequestUser, organizationId: string, eventId: string) {
    await this.audit.record({
      actorUserId: user.id,
      organizationId,
      action: 'EVENT_CREATED',
      entityType: 'Event',
      entityId: eventId,
    });
  }

  /** The event an earlier create with this key made, or null when the key is new. */
  private async createdForKey(keyed: { scope: string; key: string; requestHash: string }) {
    const record = await this.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope: keyed.scope, key: keyed.key } },
    });
    if (!record) return null;
    if (record.requestHash !== keyed.requestHash) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This request was already used to create a different event. Reload the page and try again.',
        HttpStatus.CONFLICT,
      );
    }
    const eventId = (record.responseJson as { eventId?: string } | null)?.eventId;
    const event = eventId ? await this.prisma.event.findUnique({ where: { id: eventId } }) : null;
    if (!event) {
      // The event was deleted since. Saying so beats quietly making a new one under an old key.
      throw new AppException(
        ErrorCodes.CONFLICT,
        'The event this request created has since been deleted. Reload the page and try again.',
        HttpStatus.CONFLICT,
      );
    }
    return event;
  }

  /**
   * Duplicate an event into a fresh DRAFT: copies the event's settings, its sessions,
   * and each session's ticket types (with brand-new, empty inventory). Deliberately
   * excludes orders, attendees, payments, and audit history (those belong to the
   * original). Coupons are organization-scoped (not event-bound), so they are not copied;
   * the event's images are, in order, because a copy is almost always the same show on new
   * dates.
   */
  async duplicate(user: RequestUser, eventId: string) {
    const original = await this.loadOwnedEvent(user, eventId);
    const sessions = await this.prisma.eventSession.findMany({
      where: { eventId },
      orderBy: { startsAt: 'asc' },
      include: { ticketTypes: true },
    });

    /*
      A seated session is copied WITH its seats, the way `addSession` creates one.

      This copied `screenId` and nothing else about the room: no pinned layout and no ShowSeat
      rows. The copy looked seated, published, and then refused every booking, because a
      seated sale holds ShowSeat rows and there were none. Layouts are resolved before the
      transaction, as `addSession` does, so a multi-query read is not held inside it.

      The copy keeps the original's CONFIGURATION: the version in effect from its pinned
      layout's own lineage. Resolving by date across the whole space turned a copied Concert
      into Basketball. A session with no pin follows `addSession`'s rule, which refuses a
      multi-layout space rather than guessing.
    */
    const layouts = new Map<string, Awaited<ReturnType<ShowsService['resolveLayoutForShow']>>>();
    for (const s of sessions) {
      if (s.screenId) {
        layouts.set(
          s.id,
          s.seatMapId
            ? await this.shows.resolveLayoutInConfiguration(s.screenId, s.startsAt, s.seatMapId)
            : await this.shows.chooseLayoutForSession(s.screenId, s.startsAt),
        );
      }
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const copy = await tx.event.create({
        data: {
          organizationId: original.organizationId,
          venueId: original.venueId,
          experienceType: original.experienceType,
          movieId: original.movieId,
          title: `${original.title} (Copy)`,
          slug: slugify(`${original.title}-copy`),
          category: original.category,
          typeLabel: original.typeLabel,
          description: original.description,
          feeMode: original.feeMode,
          isFree: original.isFree,
          // The copy is the same kind of event, so it is the same thing for tax.
          taxCategory: original.taxCategory,
          refundPolicy: original.refundPolicy,
          // A copy inherits the terms, not just the prose describing them.
          refundsEnabled: original.refundsEnabled,
          refundCutoffHours: original.refundCutoffHours,
          sellDuringEvent: original.sellDuringEvent,
          sellDuringEventStopMinutes: original.sellDuringEventStopMinutes,
          status: EventStatus.DRAFT,
        },
      });
      const images = await tx.eventImage.findMany({
        where: { eventId },
        orderBy: eventImageOrder(),
      });
      if (images.length > 0) {
        await tx.eventImage.createMany({
          data: images.map((image, position) => ({
            eventId: copy.id,
            position,
            contentType: image.contentType,
            bytes: image.bytes,
            sizeBytes: image.sizeBytes,
            sha256: image.sha256,
            uploadedByUserId: user.id,
          })),
        });
      }
      for (const s of sessions) {
        const seatMap = layouts.get(s.id);
        const newSession = await tx.eventSession.create({
          data: {
            eventId: copy.id,
            screenId: s.screenId,
            seatMapId: seatMap?.id ?? null,
            // The same lawn on new dates: the copy is capped by the space the original was in.
            standingSpaceId: s.standingSpaceId,
            startsAt: s.startsAt,
            endsAt: s.endsAt,
          },
        });
        if (seatMap) {
          /*
            `seatSession` makes one ticket type per seat category, counted from the layout, and
            the seats themselves. The original's prices are passed in, and its per-category
            settings laid back over the new rows afterwards, so the copy sells as the original
            did — including a category the organizer had taken off sale.
          */
          await this.shows.seatSession(
            tx,
            newSession.id,
            seatMap,
            s.ticketTypes.flatMap((t) =>
              t.seatCategoryId
                ? [{ seatCategoryId: t.seatCategoryId, priceMinor: t.priceMinor }]
                : [],
            ),
          );
          for (const t of s.ticketTypes) {
            const derivedInventory = t.seatCategoryId
              ? { seatCategoryId: t.seatCategoryId }
              : t.seatZoneId
                ? { seatZoneId: t.seatZoneId }
                : null;
            if (!derivedInventory) continue;
            await tx.ticketType.updateMany({
              where: { eventSessionId: newSession.id, ...derivedInventory },
              data: {
                name: t.name,
                priceMinor: t.priceMinor,
                maxPerOrder: t.maxPerOrder,
                salesStartAt: t.salesStartAt,
                salesEndAt: t.salesEndAt,
                status: t.status,
                taxCategory: t.taxCategory,
              },
            });
          }
        }
        for (const t of s.ticketTypes) {
          // Already created, with the right seat count, by `seatSession` above.
          if (seatMap && (t.seatCategoryId || t.seatZoneId)) continue;
          await tx.ticketType.create({
            data: {
              eventSessionId: newSession.id,
              seatCategoryId: t.seatCategoryId,
              seatZoneId: t.seatZoneId,
              name: t.name,
              priceMinor: t.priceMinor,
              currency: t.currency,
              quantityTotal: t.quantityTotal,
              maxPerOrder: t.maxPerOrder,
              salesStartAt: t.salesStartAt,
              salesEndAt: t.salesEndAt,
              status: t.status,
              taxCategory: t.taxCategory,
              // Fresh inventory — none of the original's sales/holds carry over.
              inventory: { create: { quantityTotal: t.quantityTotal } },
            },
          });
        }
      }
      return copy;
    });

    await this.audit.record({
      actorUserId: user.id,
      organizationId: original.organizationId,
      action: 'EVENT_DUPLICATED',
      entityType: 'Event',
      entityId: created.id,
      metadata: { sourceEventId: eventId, sessions: sessions.length },
    });
    return created;
  }

  /**
   * Marketing assets for an event: its public URL plus a QR code (data URL) that
   * resolves to that page. Reuses the `qrcode` dependency already used for tickets;
   * the front-end builds share links and posters from these two values.
   */
  async promotion(user: RequestUser, eventId: string) {
    const event = await this.loadOwnedEvent(user, eventId);
    const publicUrl = this.eventPublicUrl(event.slug);
    // The QR (and the poster built on it) carries src=qr, so scans show up in the share report.
    const qrDataUrl = await QRCode.toDataURL(withShareSource(publicUrl, 'qr'), {
      margin: 1,
      width: 512,
    });
    return {
      eventId: event.id,
      title: event.title,
      slug: event.slug,
      published: event.status === EventStatus.PUBLISHED,
      publicUrl,
      qrDataUrl,
    };
  }

  /**
   * What, if anything, makes switching this event between free and paid unsafe.
   *
   * ── WHAT USED TO BE COUNTED ───────────────────────────────────────────────────────────
   * Every booking the event ever had, in any state. One abandoned checkout - a buyer who
   * opened the payment page and left, or a pay attempt refused because payments were not yet
   * live - locked the event's price model for good, and the organizer was told it "already has
   * bookings" while the console showed none sold.
   *
   * ── WHAT IS COUNTED NOW ───────────────────────────────────────────────────────────────
   * Only what the switch would actually contradict: confirmed (or refunded, or disputed)
   * bookings, a checkout still inside its hold, money a gateway took or is taking, documents
   * already issued, and refunds. An expired hold or a cancelled unpaid booking is history,
   * not an obligation; it stays on file untouched and no longer blocks the edit. Scoped to
   * THIS event only.
   */
  private async freeSwitchBlocker(
    eventId: string,
  ): Promise<{ reason: string; count: number; message: string } | null> {
    const now = new Date();
    const [settled, holding, money, documents, refunds] = await Promise.all([
      this.prisma.booking.count({
        where: {
          eventId,
          status: {
            in: [
              BookingStatus.CONFIRMED,
              BookingStatus.PARTIALLY_REFUNDED,
              BookingStatus.REFUNDED,
              BookingStatus.DISPUTED,
            ],
          },
        },
      }),
      this.prisma.booking.count({
        where: { eventId, status: BookingStatus.PENDING_PAYMENT, holdExpiresAt: { gt: now } },
      }),
      this.prisma.payment.count({
        where: {
          booking: { eventId },
          status: {
            in: [
              PaymentStatus.PROCESSING,
              PaymentStatus.AUTHORIZED,
              PaymentStatus.SUCCEEDED,
              PaymentStatus.REFUNDED,
              PaymentStatus.PARTIALLY_REFUNDED,
            ],
          },
        },
      }),
      this.prisma.receipt.count({ where: { booking: { eventId } } }),
      this.prisma.refund.count({ where: { booking: { eventId } } }),
    ]);
    const alternative =
      ' To sell it the other way, add a new event, or add a separately priced ticket type.';
    if (settled > 0) {
      return {
        reason: 'confirmed_bookings',
        count: settled,
        message: `This event has ${settled} confirmed booking${settled === 1 ? '' : 's'}, so it cannot be switched between free and paid.${alternative}`,
      };
    }
    if (money > 0 || documents > 0 || refunds > 0) {
      return {
        reason: 'financial_records',
        count: money + documents + refunds,
        message: `Payments, receipts or refunds are on file for this event, so it cannot be switched between free and paid.${alternative}`,
      };
    }
    if (holding > 0) {
      return {
        reason: 'checkout_in_progress',
        count: holding,
        message: `${holding} buyer${holding === 1 ? ' is' : 's are'} checking out right now. Try again in a few minutes, when ${holding === 1 ? 'that hold ends' : 'those holds end'}.`,
      };
    }
    return null;
  }

  async update(user: RequestUser, id: string, patch: Partial<CreateEventInput>) {
    const event = await this.loadOwnedEvent(user, id);
    const editable: EventStatus[] = [
      EventStatus.DRAFT,
      EventStatus.UNDER_REVIEW,
      EventStatus.PAUSED,
    ];
    if (!editable.includes(event.status as EventStatus)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `An event in status ${event.status} cannot be edited.`,
        HttpStatus.CONFLICT,
      );
    }
    /*
      Turning the free flag over is a change of financial contract, so it is checked against
      what has already happened rather than just written.

      Turning free ON with priced tickets on file would let a buyer walk past a charge that
      the ticket types still advertise. Turning it OFF once free bookings exist would leave
      confirmed bookings with no Payment row inside an event the rest of the system now reads
      as paid — reconciliation would be looking for money that was never owed. Both are
      refused with the reason, so the organizer can fix the prices or the event and retry.
    */
    if (patch.isFree !== undefined && patch.isFree !== event.isFree) {
      const blocker = await this.freeSwitchBlocker(id);
      if (blocker) {
        throw new AppException(ErrorCodes.CONFLICT, blocker.message, HttpStatus.CONFLICT, {
          reason: blocker.reason,
          count: blocker.count,
        });
      }
      if (patch.isFree) {
        const priced = await this.prisma.ticketType.count({
          where: { eventSession: { eventId: id }, priceMinor: { not: 0 } },
        });
        if (priced > 0) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            `Set all ${priced} priced ticket type${priced === 1 ? '' : 's'} to zero before making this event free.`,
            HttpStatus.CONFLICT,
            { pricedTicketTypes: priced },
          );
        }
      }
    }
    /*
      Moving the event to another venue is checked the way creating it is, plus one rule.

      `create` refuses a venue from another organization; this accepted any venue id at all,
      so an organizer could file their event under somebody else's venue and have it listed
      there. And the venue is not just an address: it decides the currency new ticket types
      are priced in and the place of supply the tax is charged for. Changing it under
      bookings that are still live would restate the sale those buyers agreed to, so the move
      is refused while any booking other than an expired or cancelled one exists.
    */
    if (patch.venueId !== undefined && patch.venueId !== event.venueId) {
      const venue = await this.prisma.venue.findUnique({ where: { id: patch.venueId } });
      if (!venue || venue.organizationId !== event.organizationId) {
        throw new AppException(
          ErrorCodes.NOT_FOUND,
          'Venue not found for this organization.',
          HttpStatus.NOT_FOUND,
        );
      }
      const liveBookings = await this.prisma.booking.count({
        where: {
          eventId: id,
          status: { notIn: [BookingStatus.EXPIRED, BookingStatus.CANCELLED] },
        },
      });
      if (liveBookings > 0) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This event already has bookings, so it cannot be moved to another venue.',
          HttpStatus.CONFLICT,
          { bookings: liveBookings },
        );
      }
    }
    /*
      A paused event is one that was live, and its reviewed details are what a reviewer
      approved. Pause, rewrite, resume used to put the rewrite straight back on sale; now the
      change is remembered here so `setPaused` can send the event to review instead. Only a
      PAUSED event is marked — a draft or an event already under review goes through the queue
      anyway — and only when a reviewed value actually differs.
    */
    const reviewedChanges =
      event.status === EventStatus.PAUSED ? changedReviewedFields(event, patch) : [];
    // Everything else in the patch is a plain column; the three details need converting.
    const { ageLimit: _age, termsAndConditions: _terms, artists: _artists, ...plain } = patch;
    void _age;
    void _terms;
    void _artists;
    const data = { ...plain, ...eventDetailsData(patch) };
    /*
      Conditional on the status that was checked above. An approval landing between that check
      and this write would otherwise have this edit change an event that is now on sale, after
      the reviewer approved the version without it.
    */
    const write = async (payload: typeof data & { needsReviewOnResume?: boolean }) => {
      try {
        return await this.prisma.event.update({
          where: { id, status: event.status },
          data: payload,
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2025') {
          throw new AppException(
            ErrorCodes.CONFLICT,
            'This event changed status while you were editing it. Reload it and try again.',
            HttpStatus.CONFLICT,
          );
        }
        throw err;
      }
    };
    const salesWindowChanged =
      (patch.sellDuringEvent !== undefined && patch.sellDuringEvent !== event.sellDuringEvent) ||
      (patch.sellDuringEventStopMinutes !== undefined &&
        patch.sellDuringEventStopMinutes !== event.sellDuringEventStopMinutes);
    if (reviewedChanges.length === 0) {
      const saved = await write(data);
      if (salesWindowChanged) await this.auditSalesWindow(user, event, saved);
      return saved;
    }
    const updated = await write({ ...data, needsReviewOnResume: true });
    if (salesWindowChanged) await this.auditSalesWindow(user, event, updated);
    await this.audit.record({
      actorUserId: user.id,
      organizationId: event.organizationId,
      // Named fields, so the reviewer who picks it up knows what to look at.
      action: 'EVENT_EDITED_WHILE_PAUSED',
      entityType: 'Event',
      entityId: id,
      metadata: { fields: reviewedChanges },
    });
    return updated;
  }

  /**
   * Whether the event keeps selling after a session starts, and until how long before its end.
   *
   * Its own call rather than part of `update`, because `update` refuses a live event and this is
   * a setting an organizer changes on the day, while selling. It is not a reviewed detail: it
   * changes when sales close, not what is sold. Refused only for an event that is over or
   * cancelled, where there is nothing left to sell.
   */
  async setSalesWindow(user: RequestUser, id: string, input: EventSalesWindowInput) {
    const event = await this.loadOwnedEvent(user, id);
    if (event.status === EventStatus.CANCELLED || event.status === EventStatus.COMPLETED) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This event is over or cancelled, so its sales cannot change.',
        HttpStatus.CONFLICT,
      );
    }
    const updated = await this.prisma.event.update({
      where: { id },
      data: {
        sellDuringEvent: input.sellDuringEvent,
        sellDuringEventStopMinutes: input.sellDuringEventStopMinutes,
      },
    });
    if (
      updated.sellDuringEvent !== event.sellDuringEvent ||
      updated.sellDuringEventStopMinutes !== event.sellDuringEventStopMinutes
    ) {
      await this.auditSalesWindow(user, event, updated);
    }
    return {
      id: updated.id,
      sellDuringEvent: updated.sellDuringEvent,
      sellDuringEventStopMinutes: updated.sellDuringEventStopMinutes,
    };
  }

  /**
   * Which scarcity badge the event page shows, and when. Its own call (like the sales window)
   * so it can change on a live event; it is a presentation setting, not a reviewed detail, and
   * it never changes what can be bought. Same roles as any event edit (`loadOwnedEvent`).
   */
  async setAvailabilityDisplay(user: RequestUser, id: string, input: EventAvailabilityInput) {
    const event = await this.loadOwnedEvent(user, id);
    if (event.status === EventStatus.CANCELLED || event.status === EventStatus.ARCHIVED) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This event is cancelled or archived, so its page cannot change.',
        HttpStatus.CONFLICT,
      );
    }
    const updated = await this.prisma.event.update({
      where: { id },
      data: {
        availabilityDisplay: input.availabilityDisplay,
        fewLeftThreshold: input.fewLeftThreshold,
        fillingFastPercent: input.fillingFastPercent,
      },
    });
    if (
      updated.availabilityDisplay !== event.availabilityDisplay ||
      updated.fewLeftThreshold !== event.fewLeftThreshold ||
      updated.fillingFastPercent !== event.fillingFastPercent
    ) {
      await this.audit.record({
        actorUserId: user.id,
        organizationId: event.organizationId,
        action: 'EVENT_AVAILABILITY_DISPLAY_CHANGED',
        entityType: 'Event',
        entityId: id,
        metadata: {
          before: {
            availabilityDisplay: event.availabilityDisplay,
            fewLeftThreshold: event.fewLeftThreshold,
            fillingFastPercent: event.fillingFastPercent,
          },
          after: {
            availabilityDisplay: updated.availabilityDisplay,
            fewLeftThreshold: updated.fewLeftThreshold,
            fillingFastPercent: updated.fillingFastPercent,
          },
        },
      });
    }
    return {
      id: updated.id,
      availabilityDisplay: updated.availabilityDisplay,
      fewLeftThreshold: updated.fewLeftThreshold,
      fillingFastPercent: updated.fillingFastPercent,
    };
  }

  private async auditSalesWindow(
    user: RequestUser,
    before: {
      id: string;
      organizationId: string;
      sellDuringEvent: boolean;
      sellDuringEventStopMinutes: number;
    },
    after: { sellDuringEvent: boolean; sellDuringEventStopMinutes: number },
  ) {
    await this.audit.record({
      actorUserId: user.id,
      organizationId: before.organizationId,
      action: 'EVENT_SALES_WINDOW_CHANGED',
      entityType: 'Event',
      entityId: before.id,
      metadata: {
        from: {
          sellDuringEvent: before.sellDuringEvent,
          sellDuringEventStopMinutes: before.sellDuringEventStopMinutes,
        },
        to: {
          sellDuringEvent: after.sellDuringEvent,
          sellDuringEventStopMinutes: after.sellDuringEventStopMinutes,
        },
      },
    });
  }

  /**
   * The organization's events, each with its cover, when it is on, how full it is and - for a
   * member who may see money - what it has taken. See `org-event-list.ts` for where each figure
   * comes from; every one is an existing report's definition, read for all events at once.
   */
  async listForOrg(user: RequestUser, organizationId: string) {
    await this.access.assertMember(user, organizationId);
    const showFinancials = await this.canViewFinancials(user, organizationId);
    const now = new Date();
    const live = { event: { organizationId }, status: { not: SessionStatus.CANCELLED } };

    const [events, spans, upcoming, inventory, sales] = await Promise.all([
      this.prisma.event.findMany({
        /*
          Not archived ones: an organizer who "deleted" an event expects it gone from their list.
          The platform keeps it (see `archiveEvent`), and the event's own link still opens it.
        */
        where: { organizationId, status: { not: EventStatus.ARCHIVED } },
        orderBy: { createdAt: 'desc' },
        include: {
          // The zone, so a start time is shown as the time AT THE VENUE, not the reader's.
          venue: { select: { name: true, city: true, country: true, timezone: true } },
          _count: { select: { sessions: true, bookings: true } },
          // The cover only: one row per event, ids and hashes, never the bytes.
          images: { select: EVENT_IMAGE_URL_SELECT, orderBy: eventImageOrder(), take: 1 },
        },
      }),
      this.prisma.eventSession.groupBy({
        by: ['eventId'],
        where: live,
        _min: { startsAt: true },
        _max: { startsAt: true },
      }),
      this.prisma.eventSession.groupBy({
        by: ['eventId'],
        where: { ...live, endsAt: { gt: now } },
        _min: { startsAt: true },
        _count: { _all: true },
      }),
      // Counted as the event's own page counts: seats for a reserved date, stock otherwise.
      capacityByEvent(this.prisma, Prisma.sql`e."organizationId" = ${organizationId}`, now),
      // Money only for those who may see money - the gate the dashboard and reports apply.
      showFinancials
        ? this.prisma.booking.groupBy({
            by: ['eventId', 'currency'],
            where: { organizationId, confirmedAt: { not: null } },
            _sum: { subtotalMinor: true },
            _count: { _all: true },
          })
        : Promise.resolve(null),
    ]);

    const extras = assembleOrgEventExtras(
      events.map((e) => e.id),
      {
        spans,
        upcoming,
        inventory: [...inventory].map(([eventId, c]) => ({ eventId, ...sumCapacity([c]) })),
        sales,
      },
    );
    // What "Delete" will do to each, so the button and its dialog say so before it is pressed.
    // A label only (the delete itself decides again), so a failed read shows the safer "archive".
    const removal = await removalModes(this.prisma, events).catch(() => new Map<string, string>());
    return events.map(({ images, ...event }) => ({
      ...event,
      removal: removal.get(event.id) ?? 'ARCHIVE',
      imagePath: coverImagePath(event.id, images),
      imageVariants: coverImageVariants(event.id, images),
      // So the list can say why there is no Resume, as the event's own page does.
      pausedByAdmin: event.status === EventStatus.PAUSED && event.pausedByAdminAt !== null,
      ...extras.get(event.id)!,
    }));
  }

  /**
   * True when the caller may see money: an org OWNER or MANAGER. Platform staff are not a case
   * here: the list this serves is closed to staff who are not members (see `OrgAccessService`).
   */
  private async canViewFinancials(user: RequestUser, organizationId: string): Promise<boolean> {
    const membership = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId: user.id } },
      select: { role: true, status: true },
    });
    return (
      !!membership &&
      membership.status === 'ACTIVE' &&
      (membership.role === Role.ORGANIZER_OWNER || membership.role === Role.ORGANIZER_MANAGER)
    );
  }

  async getForOrg(user: RequestUser, id: string) {
    // The admin console's event page reads this, so staff holding ORGANIZER_READ may too.
    const event = await this.loadOwnedEvent(user, id, ORGANIZER_ROLES, {
      permission: AdminPermission.ORGANIZER_READ,
      operation: 'event.read',
    });
    const row = await this.prisma.event.findUnique({
      where: { id: event.id },
      include: {
        venue: true,
        // So the console can say up front whether the event can still be deleted.
        _count: { select: { bookings: true } },
        // Ids and hashes, to name each image's URL. The bytes are only ever read by the image route.
        images: {
          select: { ...EVENT_IMAGE_URL_SELECT, contentType: true, sizeBytes: true },
          orderBy: eventImageOrder(),
        },
        sessions: {
          orderBy: { startsAt: 'asc' },
          include: {
            ticketTypes: { include: { inventory: true }, orderBy: { priceMinor: 'asc' } },
            // So the schedule can say WHICH room a seated session is in. `screenId` alone
            // tells the organizer only that it is seated somewhere, which is the half of the
            // answer they already knew.
            screen: {
              select: {
                name: true,
                venue: { select: { name: true } },
                cinema: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    if (!row) return row;
    const { images, sessions = [], ...rest } = row;
    // Reserved dates: the seats are the truth, not the ticket counters (one query per event).
    const seatIds = sessions.filter((x) => x.screenId).map((x) => x.id);
    const seatCounts =
      seatIds.length > 0 && canQueryRaw(this.prisma)
        ? await seatCountsBySession(this.prisma, seatIds)
        : new Map<string, SessionSeatCounts>();
    /*
      What "Delete" will do: remove a draft nobody else has seen, or archive anything a reviewer
      has seen. Null once archived - there is nothing left to delete from the organizer's side.
    */
    const removal =
      row.status === EventStatus.ARCHIVED
        ? null
        : ((await removalModes(this.prisma, [row]).catch(() => null))?.get(row.id) ?? 'ARCHIVE');
    return {
      ...rest,
      removal,
      sessions: sessions.map((x) => ({
        ...x,
        seatCounts: x.screenId ? (seatCounts.get(x.id) ?? emptySessionSeatCounts()) : null,
      })),
      // So the console shows why there is no Resume button, rather than one that can only fail.
      // A stale marker on an event that has since completed says nothing about resuming.
      pausedByAdmin: row.status === EventStatus.PAUSED && row.pausedByAdminAt !== null,
      // Why, in the admin's words, so the organizer reads it on the page rather than asking.
      pausedByAdminReason:
        row.status === EventStatus.PAUSED && row.pausedByAdminAt !== null
          ? row.pausedByAdminReason
          : null,
      imagePath: coverImagePath(row.id, images),
      imageVariants: coverImageVariants(row.id, images),
      images: eventImagesView(row.id, images).map((view, i) => ({
        ...view,
        contentType: images[i].contentType,
        sizeBytes: images[i].sizeBytes,
      })),
    };
  }

  /** Organizer view of bookings (orders) for an event. */
  async orders(
    user: RequestUser,
    eventId: string,
    params: {
      page: number;
      pageSize: number;
      status?: string;
      q?: string;
      hideExpired?: boolean;
    },
  ) {
    await this.loadOwnedEvent(user, eventId);
    /*
      Abandoned checkouts (EXPIRED holds) took no money and released their tickets, yet read as
      bookings. A caller can leave them out; asking for the EXPIRED status itself still shows them.
    */
    const hideExpired = params.hideExpired === true && params.status !== 'EXPIRED';
    const searchWhere = {
      eventId,
      ...(params.q
        ? {
            OR: [
              { buyerName: { contains: params.q, mode: 'insensitive' as const } },
              /*
                Never a phone-only account's placeholder: it is built from the phone number,
                so matching it would let a search read a buyer's number digit by digit.
              */
              {
                AND: [
                  { buyerEmail: { contains: params.q, mode: 'insensitive' as const } },
                  { NOT: { buyerEmail: { endsWith: `@${PHONE_ONLY_EMAIL_DOMAIN}` } } },
                ],
              },
              { reference: { contains: params.q, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const where = {
      ...searchWhere,
      ...(params.status
        ? { status: params.status as never }
        : hideExpired
          ? { status: { not: 'EXPIRED' as never } }
          : {}),
    };
    const [total, bookings] = await this.prisma.$transaction([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          payment: {
            select: { status: true, failureCode: true, providerRef: true, providerOrderId: true },
          },
          _count: { select: { tickets: true } },
        },
      }),
    ]);
    const expiredHidden =
      hideExpired && !params.status
        ? await this.prisma.booking.count({ where: { ...searchWhere, status: 'EXPIRED' as never } })
        : 0;
    return {
      data: bookings.map((b) => ({
        id: b.id,
        reference: b.reference,
        status: b.status,
        buyerName: b.buyerName,
        // A phone-only account's placeholder is never shown (it carries the phone number).
        buyerEmail: isReservedEmail(b.buyerEmail) ? null : b.buyerEmail,
        totalMinor: b.totalMinor,
        // The booking's own currency, so the console never has to guess it from the venue.
        currency: b.currency,
        createdAt: b.createdAt,
        ticketCount: b._count.tickets,
        paymentStatus: b.payment?.status ?? null,
        /*
          What the payment status means for this order. FAILED alone read "Failed" for a buyer
          who simply let the hold run out (ADR-055); the outcome says which it was.
        */
        paymentOutcome: b.payment
          ? paymentOutcome({
              status: b.payment.status,
              failureCode: b.payment.failureCode,
              bookingStatus: b.status,
              reachedGateway: reachedGatewayOf(b.payment),
            })
          : null,
        /*
          How it was paid. A cash booking has no Payment row, so `paymentStatus` alone read "-"
          for a sale the counter was paid for in full.
        */
        paymentMethod: b.paymentMethod,
        cashCollected: b.cashCollectedAt !== null,
        cashReturned: b.cashReturnedAt !== null,
      })),
      meta: { ...paginate(params.page, params.pageSize, total), expiredHidden },
    };
  }

  /**
   * The rooms an event could be seated in.
   *
   * Deliberately answers with only what `addSession` would ACCEPT — rooms in this
   * organization, each with a published layout — rather than every room it owns.
   * A picker that offers a choice the next request refuses teaches the organizer that the
   * product is broken, when the real answer is "that room has no seat map yet", and they
   * would have to guess which of the two rules they tripped.
   *
   * The seat count is the number of seats that can actually be SOLD, so aisles and gaps are
   * excluded: a room drawn as twenty-four positions with two aisle columns seats twenty, and
   * twenty is the number the organizer is choosing between rooms on.
   */
  /**
   * Whether an event at this venue needs a tax classification, and which ones have a rate.
   *
   * ── WHY THE FORM ASKS THE SERVER ─────────────────────────────────────────────────
   * The field only matters where tax depends on what the event is - a market with active
   * classified tax rules. GST is off in every environment today, so the organizer is not
   * asked a tax question nothing reads. The moment it is switched on, the same form asks it,
   * because checkout will refuse an unclassified ticket rather than assume a rate.
   *
   * Asked by VENUE because the event may not exist yet: the create wizard needs the answer
   * on the step where the venue is chosen.
   */
  async taxClassificationFor(user: RequestUser, venueId: string, at: Date = new Date()) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true, country: true, region: true },
    });
    if (!venue) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Venue not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(user, venue.organizationId, ORGANIZER_ROLES);
    const rules = (await this.prisma.taxRule.findMany({ where: { active: true } })).map(
      taxRuleFromRow,
    );
    const place = {
      country: venue.country,
      region: venue.region,
      currency: currencyForCountry(venue.country) ?? null,
      at,
    };
    return {
      required: requiresTaxClassification(rules, place),
      /** Categories an active rule can rate here. Any other choice will be refused at checkout. */
      ratedCategories: ratedTaxCategories(rules, place),
    };
  }

  async listSeatingRooms(user: RequestUser, organizationId: string) {
    /*
      Scoped to the ORGANIZATION rather than to an event, because the event does not exist
      yet at the moment the question is first asked — the create wizard needs the list on the
      step where sessions are chosen, before anything has been saved.
    */
    await this.access.assertMember(user, organizationId, ORGANIZER_ROLES);

    const screens = await this.prisma.screen.findMany({
      where: {
        /*
          Owned through the VENUE or, for a row an older instance wrote, through the cinema.
          Scoping only by `cinema` here would hide every space that is not a cinema screen -
          which, after this migration, is every arena, auditorium and concert hall.
        */
        OR: [{ venue: { organizationId } }, { cinema: { organizationId } }],
        seatMaps: { some: { status: 'PUBLISHED' } },
        // A space taken out of use is not offered for new sessions; `assertRoomIsUsable` agrees.
        status: { not: 'INACTIVE' },
      },
      select: {
        id: true,
        name: true,
        venueId: true,
        venue: { select: { name: true } },
        cinema: {
          select: {
            id: true,
            name: true,
            venueId: true,
            // What the regulated-price rules match on, for `seatClassNeeds` below.
            country: true,
            region: true,
            district: true,
            city: true,
            localBodyType: true,
            cinemaFormat: true,
            climateType: true,
            venue: { select: { country: true, region: true, city: true } },
          },
        },
        seatMaps: {
          where: { status: 'PUBLISHED' },
          /*
            The newest published version, by version number rather than by `effectiveFrom` —
            that column is nullable ("live as soon as it was published") and Postgres sorts
            nulls first on a descending sort, so ordering by it would rank an older
            undated layout above the dated one that supersedes it. Version is monotonic
            per screen, so it has no such gap.

            Which version a session ACTUALLY gets is still decided at creation time from its
            start time, because a room can have a layout scheduled to take effect later. This
            is the room's current shape, which is what somebody choosing between rooms needs.
          */
          orderBy: { version: 'desc' },
          select: {
            id: true,
            name: true,
            layoutKind: true,
            // Bookable at a new session: not an aisle, and not a house seat (held back at every session).
            _count: { select: { seats: { where: { kind: { notIn: ['GAP', 'HOUSE'] } } } } },
            categories: { select: { name: true, regulatoryClass: true } },
          },
        },
      },
      orderBy: [{ name: 'asc' }],
    });

    const rooms = screens.flatMap((s) => {
      // A name is a configuration and versions are its history. Offer only the current
      // published version of each named configuration, not every historical revision.
      const currentByName = new Map<string, (typeof s.seatMaps)[number]>();
      for (const layout of s.seatMaps) {
        if (!currentByName.has(layout.name)) currentByName.set(layout.name, layout);
      }
      return [...currentByName.values()].map((layout) => ({
        id: s.id,
        name: s.name,
        venueName: spaceVenueName(s),
        /*
          Which venue the space is in, so the create wizard can offer reserved seating only in
          spaces of the venue the organizer picked. Matching on `venueName` would confuse two
          venues with the same name. A row an older instance wrote reaches its venue through
          the cinema, the same fallback `spaceVenueName` uses for the name.
        */
        venueId: s.venueId ?? s.cinema?.venueId ?? null,
        layoutId: layout.id,
        layoutName: layout.name,
        layoutKind: layout.layoutKind,
        sellableSeats: layout._count.seats,
        cinema: s.cinema,
        categories: layout.categories,
      }));
    });

    /*
      Whether this layout can sell on this screen as far as regulated prices go, asked now so
      the wizard can say so before the event exists rather than after (see `seatClassNeeds`).
      Only cinema screens are under those rules; every other space answers NONE without a query.
    */
    const at = new Date();
    return Promise.all(
      rooms.map(async ({ cinema, categories, ...room }) => ({
        ...room,
        cinemaId: cinema?.id ?? null,
        seatClasses: cinema
          ? await this.sellabilityService.seatClassNeeds(cinema, categories, at)
          : { state: 'NONE' as const, unmapped: [], fixPath: null },
      })),
    );
  }

  /**
   * Add a session, optionally in a room with a seat map.
   *
   * ── WHAT A ROOM CHANGES ────────────────────────────────────────────────────────────
   * Naming one makes the session reserved seating: buyers pick named seats and each ticket
   * is bound to one. Leaving it off keeps the session general admission. That is the whole
   * difference, and it is a fact about the room rather than about the kind of event.
   *
   * Two things are checked before it is accepted, because both failures are otherwise found
   * by a customer rather than by the organizer: the room has to belong to this organization,
   * and it has to have a published layout. A session in a room with no seat map is one where
   * nobody can choose a seat, and the error would surface at the moment of sale.
   */
  async addSession(user: RequestUser, eventId: string, input: CreateSessionInput) {
    const event = await this.loadOwnedEvent(user, eventId);

    // Same two rules `updateSessionSeating` applies, from one implementation — a room that
    // is acceptable when a session is created must stay acceptable when it is changed.
    if (input.screenId) {
      await this.assertRoomIsUsable(input.screenId, event.organizationId, event.venueId);
    }

    if (!input.screenId) {
      // General admission, optionally in a named standing space whose capacity caps the offer.
      if (input.standingSpaceId) {
        await this.assertStandingSpaceUsable(
          input.standingSpaceId,
          event.organizationId,
          event.venueId,
        );
      }
      return this.prisma.eventSession.create({
        data: {
          eventId,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          ...(input.standingSpaceId ? { standingSpaceId: input.standingSpaceId } : {}),
        },
      });
    }

    /*
      A seated session is created with its seats, in one transaction.

      The layout is resolved for THIS session's start time rather than "the room's map" —
      a room can have a new layout scheduled to take effect, and a session must use the one
      that will be in force when its doors open.

      `seatSession` is the same call cinema scheduling makes. Sharing it is deliberate: when
      this logic existed twice, the fix for the platform selling AISLE POSITIONS as seats had
      to be applied at both sites, and the second was found by accident.
    */
    const screenId = input.screenId;
    /*
      The organizer's CHOICE of configuration, when they made one.

      A space can hold several named layouts at once, so resolving "the space's layout" by
      date alone would pick whichever happened to be newest - and quietly seat a basketball
      event in the concert configuration. Resolution by date remains the answer when no
      choice was made, which is every cinema screen and every space with one layout.
    */
    // Chosen, or resolved only where the space has a single configuration. See
    // `chooseLayoutForSession`: a multi-layout space without a choice is refused, never guessed.
    const seatMap = await this.shows.chooseLayoutForSession(
      screenId,
      input.startsAt,
      input.seatMapId,
    );
    return this.prisma.$transaction(async (tx) => {
      const session = await tx.eventSession.create({
        data: {
          eventId,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          screenId,
          // Pin the version, so the schedule can say which room this uses before a seat has
          // been touched, and so a later layout change cannot rewrite a session already sold.
          seatMapId: seatMap.id,
        },
      });
      await this.shows.seatSession(tx, session.id, seatMap);
      return session;
    });
  }

  /**
   * Change, add or remove a session's room — while nothing has been sold.
   *
   * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
   * Seating was originally chosen only when a session was created, on the reasoning that
   * re-seating a session with sold tickets is a refund question rather than a settings
   * change. That reasoning is sound and it still holds — but it was applied to every
   * session, including the overwhelming majority that have sold nothing at all.
   *
   * The result was an organizer creating an event, realising it should have assigned
   * seating, and finding no way to say so: the only route was to delete the session and
   * build it again. For a draft nobody has bought from, that is an obstacle with no
   * safety argument behind it.
   *
   * ── WHAT MAKES IT SAFE ─────────────────────────────────────────────────────────────
   * One rule, checked in the transaction: nothing may be sold OR HELD. Held matters as
   * much as sold — a hold is somebody at a checkout right now, and re-seating underneath
   * them would take the seat they are paying for. Past that line the answer is a refusal
   * that names the reason, because "you can't" without "because two tickets are sold" is
   * indistinguishable from a broken button.
   *
   * Ticket types are REPLACED, not merged. A seated session derives one per seat category
   * and a general-admission one carries whatever was typed; keeping both would leave two
   * competing prices on the same night. Nothing is sold, so a ticket type here is draft
   * configuration rather than a commitment — but the caller is told the count first, so
   * the organizer confirms the loss rather than discovering it.
   */
  async updateSessionSeating(
    user: RequestUser,
    sessionId: string,
    screenId: string | null,
    seatMapId?: string | null,
  ) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      include: { event: { select: { id: true, organizationId: true, venueId: true } } },
    });
    if (!session) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Session not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(user, session.event.organizationId, ORGANIZER_ROLES);

    await this.assertNothingCommitted(sessionId);

    if (seatMapId && !screenId) {
      // A layout names a space; general admission has neither.
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'A layout was chosen without a space. Choose the space it belongs to.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (screenId) {
      await this.assertRoomIsUsable(screenId, session.event.organizationId, session.event.venueId);
    }

    /*
      Validated and resolved BEFORE the transaction opens, for the error message rather than
      for safety. A refusal raised inside would still roll back cleanly — Postgres sees to
      that, and the test asserts it — so nothing can be half-changed either way.

      What the ordering buys is WHICH check speaks first. `resolveLayoutForShow` is the
      cinema scheduler's own lookup and it fails with "generate one before scheduling shows",
      which is the wrong vocabulary for somebody adding seats to a concert and does not say
      the layout has to be PUBLISHED. Running the room check first means an organizer is told
      what to actually do. It also keeps a multi-query read outside an open transaction.
    */
    /*
      The organizer's choice when they made one. Otherwise, staying in the SAME space keeps the
      layout the session already pins - re-seating the arena must not quietly swap Basketball
      for Concert - and a different space resolves only if it has a single configuration.
    */
    const seatMap = screenId
      ? await this.shows.chooseLayoutForSession(
          screenId,
          session.startsAt,
          seatMapId,
          screenId === session.screenId ? session.seatMapId : null,
        )
      : null;

    return this.prisma.$transaction(async (tx) => {
      // Re-checked inside the transaction. The check above gives a good error message; this
      // one closes the window between reading and writing, where a booking can land.
      await this.assertNothingCommitted(sessionId, tx);

      await tx.showSeat.deleteMany({ where: { eventSessionId: sessionId } });
      await tx.showZone.deleteMany({ where: { eventSessionId: sessionId } });
      // Inventory first — it holds the foreign key.
      await tx.ticketInventory.deleteMany({ where: { ticketType: { eventSessionId: sessionId } } });
      await tx.ticketType.deleteMany({ where: { eventSessionId: sessionId } });

      const updated = await tx.eventSession.update({
        where: { id: sessionId },
        data: { screenId: screenId ?? null, seatMapId: seatMap?.id ?? null },
      });
      if (seatMap) await this.shows.seatSession(tx, sessionId, seatMap);
      return updated;
    });
  }

  /**
   * Refuse once anything is sold or held, and say which.
   *
   * Counts bookings as well as inventory: a booking exists from the moment somebody starts
   * checking out, before any inventory number moves, and it is the earliest signal that a
   * real person is depending on this session's seats.
   */
  private async assertNothingCommitted(
    sessionId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;

    const bookings = await db.booking.count({
      where: { eventSessionId: sessionId, status: { notIn: ['CANCELLED', 'EXPIRED'] } },
    });
    if (bookings > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Seating cannot be changed: this session already has ${bookings} booking${
          bookings === 1 ? '' : 's'
        }. Changing the space would move seats people have already paid for.`,
        HttpStatus.CONFLICT,
        { sessionId, bookings },
      );
    }

    const committed = await db.ticketInventory.aggregate({
      where: { ticketType: { eventSessionId: sessionId } },
      _sum: { quantitySold: true, quantityHeld: true },
    });
    const sold = committed._sum.quantitySold ?? 0;
    const held = committed._sum.quantityHeld ?? 0;
    if (sold > 0 || held > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Seating cannot be changed: ${sold} ticket${sold === 1 ? '' : 's'} sold and ${held} ` +
          `currently held for this session.`,
        HttpStatus.CONFLICT,
        { sessionId, sold, held },
      );
    }
  }

  /**
   * Put a general-admission session in a standing space, or take it out of one.
   *
   * Never touches what is on sale. A session that already offers more than the space holds is
   * still linked - refusing would hide the problem rather than fix it - and the answer says by
   * how much, so the page can flag it. From then on its quantities may only come down until
   * they fit (see `standing-capacity.ts`).
   */
  async setStandingSpace(user: RequestUser, sessionId: string, standingSpaceId: string | null) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      include: { event: true },
    });
    if (!session)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Session not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, session.event.organizationId, ORGANIZER_ROLES);
    if (standingSpaceId && session.screenId) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This session has reserved seating in a space with a seat map. Make it general admission first.',
        HttpStatus.CONFLICT,
        { reason: 'SESSION_IS_SEATED' },
      );
    }
    let capacity: number | null = null;
    if (standingSpaceId) {
      capacity = (
        await this.assertStandingSpaceUsable(
          standingSpaceId,
          session.event.organizationId,
          session.event.venueId,
        )
      ).capacity;
    }
    const updated = await this.prisma.eventSession.update({
      where: { id: sessionId },
      data: { standingSpaceId },
    });
    const onSale = await this.onSaleFor(this.prisma, sessionId);
    await this.audit.record({
      actorUserId: user.id,
      organizationId: session.event.organizationId,
      action: 'SESSION_STANDING_SPACE_SET',
      entityType: 'EventSession',
      entityId: sessionId,
      metadata: { from: session.standingSpaceId, to: standingSpaceId },
    });
    return {
      ...updated,
      onSale,
      overCapacityBy: capacity == null ? 0 : overCapBy(capacity, onSale),
    };
  }

  /** Tickets on sale for one session: the quantities of its active ticket types. */
  private async onSaleFor(
    db: Pick<PrismaService, 'ticketType'> | Prisma.TransactionClient,
    sessionId: string,
    excludeTicketTypeId?: string,
  ): Promise<number> {
    const rows = await db.ticketType.findMany({
      where: {
        eventSessionId: sessionId,
        ...(excludeTicketTypeId ? { id: { not: excludeTicketTypeId } } : {}),
      },
      select: { quantityTotal: true, status: true },
    });
    return rows.reduce((n, r) => n + (countsTowardsCap(r.status) ? r.quantityTotal : 0), 0);
  }

  /**
   * The cap check for one ticket-type change on a session in a standing space, inside the
   * caller's transaction. The session row is locked first, so two ticket types added at once
   * cannot each see room for themselves and together pass the cap.
   */
  private async assertWithinStandingCap(
    tx: Prisma.TransactionClient,
    sessionId: string,
    change: { ticketTypeId?: string; next: number; previous: number },
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "EventSession" WHERE id = ${sessionId} FOR UPDATE`;
    const session = await tx.eventSession.findUnique({
      where: { id: sessionId },
      select: { standingSpace: { select: { name: true, capacity: true } } },
    });
    const space = session?.standingSpace;
    if (!space) return;
    const others = await this.onSaleFor(tx, sessionId, change.ticketTypeId);
    const problem = standingCapProblem({
      spaceName: space.name,
      capacity: space.capacity,
      others,
      next: change.next,
      previous: change.previous,
    });
    if (problem) refuseOverCap(problem, space.capacity, others + change.next);
  }

  /**
   * A standing space this session may be held in: this organization's, in the event's venue,
   * in use, and actually a standing floor. Returns its capacity.
   */
  private async assertStandingSpaceUsable(
    spaceId: string,
    organizationId: string,
    eventVenueId?: string | null,
  ): Promise<{ capacity: number }> {
    const space = await this.prisma.screen.findUnique({
      where: { id: spaceId },
      select: {
        id: true,
        status: true,
        kind: true,
        capacity: true,
        venueId: true,
        cinemaId: true,
        venue: { select: { organizationId: true } },
        cinema: { select: { organizationId: true, venueId: true } },
      },
    });
    if (!space || spaceOrganizationId(space) !== organizationId) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Space not found for this organization.',
        HttpStatus.NOT_FOUND,
      );
    }
    const spaceVenueId = space.venueId ?? space.cinema?.venueId ?? null;
    if (eventVenueId && spaceVenueId && spaceVenueId !== eventVenueId) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        "That space is in a different venue from this event. Choose a space in the event's venue.",
        HttpStatus.CONFLICT,
        { screenId: spaceId, reason: 'SPACE_IN_OTHER_VENUE' },
      );
    }
    if (effectiveSpaceKind(space) !== 'STANDING') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'That space is not a standing space. Choose a standing space, or use reserved seating for a space with seats.',
        HttpStatus.CONFLICT,
        { screenId: spaceId, reason: 'SPACE_NOT_STANDING' },
      );
    }
    if (space.status === 'INACTIVE') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'That space is out of use. Put it back in use, or choose another space.',
        HttpStatus.CONFLICT,
        { screenId: spaceId, reason: 'SPACE_OUT_OF_USE' },
      );
    }
    return { capacity: space.capacity };
  }

  /** The room belongs to this organization and has a published layout. Shared with addSession. */
  private async assertRoomIsUsable(
    screenId: string,
    organizationId: string,
    eventVenueId?: string | null,
  ): Promise<void> {
    const screen = await this.prisma.screen.findUnique({
      where: { id: screenId },
      select: {
        id: true,
        status: true,
        venueId: true,
        venue: { select: { organizationId: true } },
        cinema: { select: { organizationId: true, venueId: true } },
        seatMaps: { where: { status: 'PUBLISHED' }, select: { id: true }, take: 1 },
      },
    });
    if (!screen || spaceOrganizationId(screen) !== organizationId) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Space not found for this organization.',
        HttpStatus.NOT_FOUND,
      );
    }
    /*
      The space must be IN the event's venue.

      Only the organization was checked, so a session of an event at one venue could be seated
      in a space at another: the listing said one address, the ticket's seat map was in a
      different building. Known on both sides or not checked - an event whose venue is not set
      yet has nothing to disagree with.
    */
    const spaceVenueId = screen.venueId ?? screen.cinema?.venueId ?? null;
    if (eventVenueId && spaceVenueId && spaceVenueId !== eventVenueId) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        "That space is in a different venue from this event. Choose a space in the event's venue.",
        HttpStatus.CONFLICT,
        { screenId, reason: 'SPACE_IN_OTHER_VENUE' },
      );
    }
    // Taken out of use: nothing new is scheduled in it. Sessions already there are untouched.
    if (screen.status === 'INACTIVE') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'That space is out of use. Put it back in use, or choose another space.',
        HttpStatus.CONFLICT,
        { screenId, reason: 'SPACE_OUT_OF_USE' },
      );
    }
    if (screen.seatMaps.length === 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'That space has no published seat map yet, so nobody could choose a seat. Publish a layout for it first.',
        HttpStatus.CONFLICT,
        { screenId },
      );
    }
  }

  async addTicketType(user: RequestUser, input: CreateTicketTypeInput) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: input.eventSessionId },
      include: { event: { include: { venue: { select: { country: true } } } } },
    });
    if (!session) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Session not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(user, session.event.organizationId, ORGANIZER_ROLES);
    assertPriceFitsEvent(session.event.isFree, input.priceMinor);
    /*
      In a standing space, the new quantity must fit what the space holds - checked under a lock
      on the session, in the same transaction as the create. Elsewhere nothing changes.
    */
    const create = (tx: Prisma.TransactionClient | PrismaService) =>
      tx.ticketType.create({
        data: this.ticketTypeCreateData(input, session.event.venue?.country),
        include: { inventory: true },
      });
    if (!session.standingSpaceId) return create(this.prisma);
    return this.prisma.$transaction(async (tx) => {
      await this.assertWithinStandingCap(tx, session.id, {
        next: input.quantityTotal,
        previous: 0,
      });
      return create(tx);
    });
  }

  /** The row `addTicketType` writes, kept in one place for both of its paths. */
  private ticketTypeCreateData(
    input: CreateTicketTypeInput,
    venueCountry: string | null | undefined,
  ) {
    return {
      eventSessionId: input.eventSessionId,
      name: input.name,
      priceMinor: input.priceMinor,
      /*
          The currency follows the venue, not a constant.

          Every ticket type used to be created in INR because the validation schema
          defaulted it there and no caller has ever overridden it. That put a ₹ price on a
          show in Idaho — and, worse than the wrong symbol, it decided the fee tiers, the
          tax rules and which payment provider the money would go to. All three were being
          chosen by a default nobody had thought about since the platform sold in one
          country.

          An explicit currency from the caller still wins. Otherwise the venue must name a
          supported country; unknown is not India and cannot safely choose financial rules.
        */
      currency: input.currency ?? requireCommerceCurrency(venueCountry),
      quantityTotal: input.quantityTotal,
      maxPerOrder: input.maxPerOrder,
      salesStartAt: input.salesStartAt,
      salesEndAt: input.salesEndAt,
      ...(input.taxCategory !== undefined ? { taxCategory: input.taxCategory } : {}),
      inventory: { create: { quantityTotal: input.quantityTotal } },
    };
  }

  /** Load a ticket type with its inventory + owning org, and assert organizer access. */
  private async loadOwnedTicketType(user: RequestUser, id: string) {
    const tt = await this.prisma.ticketType.findUnique({
      where: { id },
      include: { inventory: true, eventSession: { include: { event: true } } },
    });
    if (!tt)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Ticket type not found.', HttpStatus.NOT_FOUND);
    await this.access.assertMember(user, tt.eventSession.event.organizationId, ORGANIZER_ROLES);
    return tt;
  }

  /**
   * Edit a ticket type with sales-safety rules: the price is locked once any ticket
   * has sold (changing a paid price is a financial-integrity risk), and the quantity
   * can only rise to at least the already-committed (sold + held) amount — it can
   * never drop below what buyers already hold. Name/limits/window/status are free.
   */
  async updateTicketType(user: RequestUser, id: string, input: UpdateTicketTypeInput) {
    const tt = await this.loadOwnedTicketType(user, id);
    if (input.priceMinor !== undefined) {
      assertPriceFitsEvent(tt.eventSession.event.isFree, input.priceMinor);
    }
    const committed = (tt.inventory?.quantitySold ?? 0) + (tt.inventory?.quantityHeld ?? 0);
    const sold = tt.inventory?.quantitySold ?? 0;

    // A zone's capacity belongs to ShowZone/SeatZone. TicketInventory is only a reporting
    // mirror, so editing it here would disagree with the atomic zone hold guard.
    if (
      tt.seatZoneId &&
      input.quantityTotal !== undefined &&
      input.quantityTotal !== tt.quantityTotal
    ) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Standing-zone capacity is controlled by the venue layout, not the ticket type.',
        HttpStatus.CONFLICT,
      );
    }

    if (input.priceMinor !== undefined && input.priceMinor !== tt.priceMinor && sold > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Price cannot be changed after tickets have sold.',
        HttpStatus.CONFLICT,
      );
    }
    if (input.quantityTotal !== undefined && input.quantityTotal < committed) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Quantity cannot be below the ${committed} already sold/held.`,
        HttpStatus.CONFLICT,
      );
    }

    /*
      What this ticket type will count for against a standing space's cap: its quantity while it
      is on sale, nothing once it is not. Only an INCREASE is judged, so a session already above
      the cap can always come down.
    */
    const countFor = (status: string | null | undefined, quantity: number) =>
      countsTowardsCap(status) ? quantity : 0;
    const previous = countFor(tt.status, tt.quantityTotal);
    const next = countFor(input.status ?? tt.status, input.quantityTotal ?? tt.quantityTotal);
    const write = (db: Prisma.TransactionClient | PrismaService) =>
      db.ticketType.update({
        where: { id },
        data: this.ticketTypeUpdateData(input),
        include: { inventory: true },
      });
    const updated =
      tt.eventSession.standingSpaceId && next > previous
        ? await this.prisma.$transaction(async (tx) => {
            await this.assertWithinStandingCap(tx, tt.eventSessionId, {
              ticketTypeId: id,
              next,
              previous,
            });
            return write(tx);
          })
        : await write(this.prisma);
    await this.audit.record({
      actorUserId: user.id,
      organizationId: tt.eventSession.event.organizationId,
      action: 'TICKET_TYPE_UPDATED',
      entityType: 'TicketType',
      entityId: id,
      metadata: { ...input, salesStartAt: undefined, salesEndAt: undefined },
    });
    return updated;
  }

  /** The fields `updateTicketType` writes. Only what was sent; `null` clears where it means to. */
  private ticketTypeUpdateData(input: UpdateTicketTypeInput) {
    return {
      name: input.name ?? undefined,
      priceMinor: input.priceMinor ?? undefined,
      maxPerOrder: input.maxPerOrder ?? undefined,
      status: input.status ?? undefined,
      salesStartAt: input.salesStartAt === undefined ? undefined : input.salesStartAt,
      salesEndAt: input.salesEndAt === undefined ? undefined : input.salesEndAt,
      quantityTotal: input.quantityTotal ?? undefined,
      // Null is meaningful: it clears the override so the ticket type inherits the event's.
      taxCategory: input.taxCategory === undefined ? undefined : input.taxCategory,
      ...(input.quantityTotal !== undefined
        ? { inventory: { update: { quantityTotal: input.quantityTotal } } }
        : {}),
    };
  }

  /**
   * Delete a ticket type only when nothing has been sold or held against it, and no booking
   * or ticket has ever named it.
   *
   * The sold/held counters are not enough: after a full refund they are back to 0, but the
   * refunded tickets and booking lines still reference the type, and the foreign key turned
   * the delete into a 500. Those rows are history and are never deleted; the type is refused
   * with TICKET_TYPE_HAS_HISTORY (409) and can be deactivated instead. A type with no history
   * that only a bundle includes is refused with TICKET_TYPE_IN_BUNDLE (409); history wins.
   */
  async deleteTicketType(user: RequestUser, id: string) {
    const tt = await this.loadOwnedTicketType(user, id);
    if ((tt.inventory?.quantitySold ?? 0) > 0 || (tt.inventory?.quantityHeld ?? 0) > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This ticket type has sales/holds and cannot be deleted. Deactivate it instead.',
        HttpStatus.CONFLICT,
      );
    }
    const [bookingItems, tickets] = await Promise.all([
      this.prisma.bookingItem.count({ where: { ticketTypeId: id } }),
      this.prisma.ticket.count({ where: { ticketTypeId: id } }),
    ]);
    if (bookingItems > 0 || tickets > 0) throw ticketTypeHasHistory({ bookingItems, tickets });
    // Checked only after history: a type with orders is history first, whatever bundles name it.
    const bundleItems = await this.prisma.bundleItem.count({ where: { ticketTypeId: id } });
    if (bundleItems > 0) throw ticketTypeInBundle({ bundleItems });
    try {
      await this.prisma.$transaction([
        this.prisma.ticketInventory.deleteMany({ where: { ticketTypeId: id } }),
        this.prisma.ticketType.delete({ where: { id } }),
      ]);
    } catch (err) {
      // P2003: a row the checks did not see (a booking that landed since) still names the
      // type. Refuse as history; the transaction left everything in place.
      if ((err as { code?: string }).code === 'P2003') throw ticketTypeHasHistory({});
      throw err;
    }
    await this.audit.record({
      actorUserId: user.id,
      organizationId: tt.eventSession.event.organizationId,
      action: 'TICKET_TYPE_DELETED',
      entityType: 'TicketType',
      entityId: id,
      metadata: { name: tt.name },
    });
    return { ok: true };
  }

  /**
   * Whether a customer could complete a purchase for this event.
   *
   * Ownership is asserted here rather than in the controller, so the rule about who may read
   * an event's prices and configuration stays in one place with every other read of it.
   */
  async sellability(user: RequestUser, id: string) {
    await this.loadOwnedEvent(user, id);
    return this.sellabilityService.check(id);
  }

  /**
   * Whether this organizer's events go live without a reviewer.
   *
   * "It is hard to approve each and every event — let's have a toggle on the orgs, auto
   * approve if we are getting an event from trusted orgs." Review exists because a new
   * organizer can list anything, and by the time somebody notices a ticket has been sold.
   * That cost is worth paying once; paying it on the two-hundredth event from a cinema chain
   * that has never had one rejected is just a delay.
   *
   * A SUSPENDED organization never auto-approves whatever the flag says. Suspension is the
   * platform withdrawing trust, and a stale flag must not outrank a live decision.
   *
   * One definition for submitting and for resuming after an edit, so the two routes to
   * PUBLISHED cannot drift apart on a rule like that one.
   */
  private async organizationTrust(organizationId: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true, status: true, autoApproveEvents: true },
    });
    const autoApprove = Boolean(org?.autoApproveEvents) && org?.status !== 'SUSPENDED';
    return { org, autoApprove };
  }

  /**
   * The organization-level gates on putting an event up for sale, checked when it is submitted.
   *
   * 1. The organizer is approved. Drafts are fine at any stage of onboarding; submitting is not,
   *    because an unapproved organizer's event can never be listed - it would sit in the review
   *    queue as work nobody can finish.
   * 2. Paid tickets need payout setup verified (`payoutSetupFromBankAccounts`, the one rule the
   *    checklist shows). Free events never do. Checked only here, on the way to sale: an event
   *    already on sale is never touched.
   *
   * Each refusal says what to do and links to where it is done.
   */
  private async assertOrganizationMaySell(
    organizationId: string,
    eventId: string,
    skipPayoutCheck: boolean,
  ) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { status: true },
    });
    if (org?.status !== 'APPROVED') {
      throw new AppException(
        ErrorCodes.ORGANIZATION_NOT_APPROVED,
        'Your organization is not approved yet, so events cannot go on sale. Keep this event as ' +
          'a draft: finish your checklist on Get started and submit it for approval. Once we ' +
          'approve you, submit this event again.',
        HttpStatus.CONFLICT,
        { fixPath: '/organizer/onboarding' },
      );
    }
    if (skipPayoutCheck) return;
    const paidTickets = await this.prisma.ticketType.count({
      where: { eventSession: { eventId }, priceMinor: { gt: 0 } },
    });
    if (paidTickets === 0) return;
    const accounts = await this.prisma.organizerPayoutAccount.findMany({
      where: { organizationId },
      select: BANK_ACCOUNT_FACTS,
    });
    const payout = payoutSetupStatus(
      accounts,
      await automaticPayoutProviders(this.prisma, this.config, organizationId),
    );
    if (payout.state !== 'VERIFIED') {
      const why =
        payout.state === 'PENDING_VERIFICATION'
          ? 'We are still verifying your bank account; you will be told when it is done.'
          : payout.state === 'NEEDS_CORRECTION'
            ? 'We could not verify your bank account. Correct it on the Payouts page.'
            : 'Add the bank account your ticket money is sent to on the Payouts page.';
      throw new AppException(
        ErrorCodes.PAYOUT_SETUP_REQUIRED,
        `Paid tickets can go on sale only once your payout setup is verified. ${why} ` +
          'Free events do not need it.',
        HttpStatus.CONFLICT,
        { fixPath: payout.fixPath, payoutState: payout.state },
      );
    }
  }

  async submitForReview(user: RequestUser, id: string) {
    const event = await this.loadOwnedEvent(user, id);
    const submittable: EventStatus[] = [EventStatus.DRAFT, EventStatus.PAUSED];
    if (!submittable.includes(event.status as EventStatus)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Only draft events can be submitted for review (current: ${event.status}).`,
        HttpStatus.CONFLICT,
      );
    }
    /*
      Submitting is the other way out of PAUSED, and for a trusted organizer it publishes on
      the spot. Refusing only Resume would leave an admin's pause one differently-labelled
      button away from being undone.
    */
    if (event.status === EventStatus.PAUSED && event.pausedByAdminAt) {
      throw new AppException(ErrorCodes.FORBIDDEN, PAUSED_BY_ADMIN_MESSAGE, HttpStatus.FORBIDDEN);
    }
    const sessionCount = await this.prisma.eventSession.count({ where: { eventId: id } });
    const ticketCount = await this.prisma.ticketType.count({
      where: { eventSession: { eventId: id } },
    });
    if (sessionCount === 0 || ticketCount === 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Add at least one session and ticket type before submitting for review.',
        HttpStatus.CONFLICT,
      );
    }

    await this.assertOrganizationMaySell(
      event.organizationId,
      id,
      // An event that has been on sale before (paused, now resubmitted) keeps selling as it did.
      Boolean(event.isFree) || event.publishedAt !== null,
    );

    /*
      Everything checkout will refuse, checked here instead.

      Each of these was already enforced -- at the point of sale, where the person who meets
      it is a customer with a card in their hand and the message is about our configuration.
      An organizer whose seat categories are unmapped learned it from a stranger failing to
      buy from them, days after publishing.

      Refused rather than warned, because publishing an event nobody can buy from is not a
      lesser version of publishing: the listing goes live, the storefront takes people all
      the way to seat selection, and the sale fails at the last step. Every message names the
      show and what to do about it.
    */
    const sellability = await this.sellabilityService.check(id);
    if (!sellability.sellable) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `This event cannot be sold yet, so publishing it would take customers to a checkout ` +
          `that refuses them:\n` +
          sellability.blockers.map((b) => `- ${b.message} ${b.fix}`).join('\n'),
        HttpStatus.CONFLICT,
        { blockers: sellability.blockers },
      );
    }
    const { org, autoApprove } = await this.organizationTrust(event.organizationId);
    const from = event.status === EventStatus.PAUSED ? 'PAUSED' : 'DRAFT';
    // Worked out before the status moves, while "paused" and "draft" still mean what they say.
    const kind = autoApprove ? null : await this.moderation.kindFor(id, from);
    const current = await this.moderation.current(id);

    // Either outcome settles any edits made while paused: a reviewer will see them, or the
    // organizer is trusted to publish them.
    const updated = await this.prisma.event.update({
      where: { id },
      data: autoApprove
        ? {
            status: EventStatus.PUBLISHED,
            publishedAt: new Date(),
            reviewNote: null,
            needsReviewOnResume: false,
          }
        : { status: EventStatus.UNDER_REVIEW, needsReviewOnResume: false },
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: event.organizationId,
      // Auditied under its own action, never as an approval by the submitting organizer.
      // An admin asking "what went live without review?" needs a term to search for.
      action: autoApprove ? 'EVENT_AUTO_APPROVED' : 'EVENT_SUBMITTED_FOR_REVIEW',
      entityType: 'Event',
      entityId: id,
      /*
        An approval keeps the version it approved, so the next review can say what changed. A
        submission says what kind of review it asks for and which version was sent.
      */
      ...(autoApprove
        ? current
          ? { metadata: this.moderation.approvalMetadata(current.version) }
          : {}
        : {
            metadata: {
              reviewKind: kind,
              previousStatus: from,
              ...(current ? { revision: current.revision } : {}),
            },
          }),
    });

    if (autoApprove) {
      // The organizer is told it is live, in the same words a reviewer's approval uses —
      // from their side the outcome is identical, and inventing a second vocabulary for it
      // would only raise the question of what the difference is.
      await this.audience.notifyOrganizationOwners(
        event.organizationId,
        NotificationType.EVENT_APPROVED,
        { eventId: id, eventTitle: updated.title, reason: '' },
      );
      return updated;
    }

    /*
      Page the reviewers. An event sitting in UNDER_REVIEW cannot sell a ticket, and until
      now nothing told an admin it was there — the organizer's launch date depended on
      somebody happening to open the admin queue.
    */
    await this.notifyReviewers({
      eventId: id,
      eventTitle: updated.title,
      organizationId: event.organizationId,
      organizationName: org?.name ?? 'An organizer',
      submittedByUserId: user.id,
      kind: kind ?? 'NEW',
      previousStatus: from,
      revision: current?.revision ?? id,
    });

    return updated;
  }

  /**
   * Deletes an event nobody has bought into.
   *
   * ── WHEN IT IS ALLOWED ─────────────────────────────────────────────────────────────
   * Requested by the owner: an organizer who created an event by mistake, or no longer wants
   * it, can delete it — as long as no tickets were sold. The rule is stricter than "sold": ANY
   * booking, even an expired hold or a cancelled one, is a record of somebody's attempt to
   * buy, and the database refuses to orphan it. Settlements and payouts are financial records
   * and block it too. What can be deleted takes its sessions, ticket types, inventory, seats,
   * images, reviews and add-ons with it.
   *
   * An event that cannot be deleted can still be paused, which stops sales.
   */
  async remove(
    user: RequestUser,
    id: string,
    reason?: string | null,
    confirmTitle?: string | null,
  ) {
    /*
      The admin console can delete an event nobody bought into - taking down a spam or
      duplicate listing is moderation, so platform staff need EVENT_REVIEW, the capability that
      already approves, rejects and pauses events. Every rule below still applies to them.
    */
    const event = await this.loadOwnedEvent(user, id, ORGANIZER_ROLES, {
      permission: AdminPermission.EVENT_REVIEW,
      operation: 'event.delete',
    });
    /*
      Platform staff (the admin console's Danger zone) confirm the way the super admin's test
      tool does: the event's exact name and a written reason. The route also asks staff for a
      fresh second factor. Organizers keep their own console's simpler confirmation.
    */
    if (isStaff(user.roles)) {
      if ((confirmTitle ?? '').trim() !== event.title.trim()) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'Type the event name exactly as it is shown to confirm.',
          HttpStatus.BAD_REQUEST,
        );
      }
      if ((reason ?? '').trim().length < TEST_EVENT_REASON_MIN) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          `Give a reason of at least ${TEST_EVENT_REASON_MIN} characters.`,
          HttpStatus.BAD_REQUEST,
        );
      }
    }
    /*
      Already archived: a retried request, or a second tab. Nothing new happens and nobody is
      told twice; the answer is the same as the first time.
    */
    if (event.status === EventStatus.ARCHIVED) {
      return { ok: true, outcome: 'ARCHIVED' as const, eventId: id };
    }
    /*
      Not while the platform team has it paused. Deleting would take the event out of moderation
      by a route the admin pause is meant to close — the same reason resume and submit refuse it.
    */
    if (event.status === EventStatus.PAUSED && event.pausedByAdminAt) {
      throw new AppException(ErrorCodes.FORBIDDEN, PAUSED_BY_ADMIN_MESSAGE, HttpStatus.FORBIDDEN);
    }
    /*
      ── A CANCELLED EVENT, ONCE NOTHING IS OWED ──────────────────────────────────────────
      Its bookings stop a delete, rightly, but they made it impossible to put away at all: the
      admin pressed Archive and got "pause it instead". It is archived (records kept) once no
      booking still holds a buyer's money and nothing is in flight - the same in-flight checks
      the test-event archive uses. Until then the refusal says exactly what is left.
    */
    const refusal = await this.deletionBlocker(id, this.prisma);
    if (refusal && event.status === EventStatus.CANCELLED) {
      return this.archiveCancelled(user, event, reason);
    }
    if (refusal) {
      throw new AppException(ErrorCodes.CONFLICT, refusal, HttpStatus.CONFLICT);
    }
    /*
      ── DELETE OR ARCHIVE ──────────────────────────────────────────────────────────────
      An event a reviewer has seen (submitted, approved, published, or with any trail beyond a
      draft's own) is ARCHIVED, never removed: hidden from buyers and from the organizer's list,
      kept for the platform team with who archived it, when and why. Only a draft nobody else
      has seen is deleted outright. See event-lifecycle.ts for the rule and the PROD case.
    */
    if (await reviewerHasSeen(this.prisma, event)) {
      return this.archiveEvent(user, event, reason);
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        /*
          The row is locked first, so nothing can change it while this decides: a submission
          (an UPDATE of the row) waits for this transaction, and a booking (whose foreign key
          takes a share lock on the row) waits too, then fails because the row is gone.
          Without the lock a submit landing between the re-read and the delete removed an
          event that had just gone to review.
        */
        const fresh = await this.lockEventRow(tx, id);
        if (!fresh || (await reviewerHasSeen(tx, fresh))) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            'This event changed while you were deleting it. Reload it and try again.',
            HttpStatus.CONFLICT,
          );
        }
        // Asked again with the row locked: a booking can land between the check and here.
        const late = await this.deletionBlocker(id, tx);
        if (late) throw new AppException(ErrorCodes.CONFLICT, late, HttpStatus.CONFLICT);
        // Rows that name the event without a foreign key, so nothing is left pointing at it.
        await tx.checkInManifest.deleteMany({ where: { eventId: id } });
        await tx.checkInDevice.updateMany({
          where: { eventId: id },
          data: { eventId: null, eventSessionId: null },
        });
        // Conditional on the status read under the lock, and counted: belt and braces.
        const gone = await tx.event.deleteMany({
          where: { id, status: fresh.status as EventStatus, publishedAt: null },
        });
        if (gone.count !== 1) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            'This event changed while you were deleting it. Reload it and try again.',
            HttpStatus.CONFLICT,
          );
        }
      });
    } catch (err) {
      if (err instanceof AppException) throw err;
      // P2003: a row the checks did not name still refers to the event. Refuse, do not 500.
      if ((err as { code?: string }).code === 'P2003') {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This event has records attached to it, so it cannot be deleted. Pause it instead.',
          HttpStatus.CONFLICT,
        );
      }
      throw err;
    }
    await this.audit.record({
      actorUserId: user.id,
      organizationId: event.organizationId,
      action: 'EVENT_DELETED',
      entityType: 'Event',
      entityId: id,
      metadata: { title: event.title, status: event.status, neverSubmitted: true },
    });
    return { ok: true, outcome: 'DELETED' as const, eventId: id };
  }

  /**
   * "Delete" for an event a reviewer has seen: ARCHIVED, with who, when and why.
   *
   * Archiving stops every sale at once (checkout sells only PUBLISHED events) and takes the
   * event off the storefront and the organizer's list. The row, its dates, tickets and history
   * stay, and the admin console keeps showing it (the Archived filter). The archive fields are
   * generic - who, when, why - so a later permanent delete can read them without assuming who
   * archived it.
   *
   * Conditional on the status that was read, so a review decision landing in between is not
   * overwritten by a decision made without knowing about it.
   */
  private async archiveEvent(
    user: RequestUser,
    event: { id: string; status: string; title: string; organizationId: string },
    reason?: string | null,
  ) {
    const archivedAt = new Date();
    const why = reason?.trim() ? reason.trim().slice(0, 500) : null;
    try {
      await this.prisma.$transaction(async (tx) => {
        /*
          The booking check is asked again HERE, with the row locked, in the transaction that
          archives: a booking landing after the caller's check waits on the lock and is seen.
        */
        const fresh = await this.lockEventRow(tx, event.id);
        if (!fresh || fresh.status !== event.status) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            'This event changed while you were deleting it. Reload it and try again.',
            HttpStatus.CONFLICT,
          );
        }
        // A cancelled event is archived with its refunded bookings: every money check is asked
        // again HERE, under the lock. Every other event: no booking of any kind.
        let late: string | null;
        if (event.status === EventStatus.CANCELLED) {
          const left = await this.cancelledArchiveBlockers(tx, event.id);
          late =
            left.length > 0
              ? `This cancelled event cannot be archived yet. Finish these first: ${left.join('; ')}.`
              : null;
        } else {
          late = await this.deletionBlocker(event.id, tx);
        }
        if (late) throw new AppException(ErrorCodes.CONFLICT, late, HttpStatus.CONFLICT);
        await tx.event.update({
          where: { id: event.id, status: event.status as EventStatus },
          data: {
            status: EventStatus.ARCHIVED,
            archivedAt,
            archivedByUserId: user.id,
            archiveReason: why,
            needsReviewOnResume: false,
            /*
              A cancelled event keeps a cancellation date once archived: it is what keeps its
              money out of payouts (payableEventFilter), and an event cancelled before the
              date was recorded gets the archive time.
            */
            ...(event.status === EventStatus.CANCELLED
              ? { cancelledAt: fresh.cancelledAt ?? archivedAt }
              : {}),
          },
        });
      });
    } catch (err) {
      if (err instanceof AppException) throw err;
      if ((err as { code?: string }).code === 'P2025') {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This event changed while you were deleting it. Reload it and try again.',
          HttpStatus.CONFLICT,
        );
      }
      throw err;
    }
    await this.audit.record({
      actorUserId: user.id,
      organizationId: event.organizationId,
      action: 'EVENT_ARCHIVED',
      entityType: 'Event',
      entityId: event.id,
      metadata: {
        from: event.status,
        status: EventStatus.ARCHIVED,
        title: event.title,
        // Asked to delete; archived because a reviewer had seen it.
        via: 'DELETE',
        ...(why ? { reason: why } : {}),
      },
    });
    await this.lifecycleNotices?.notify({
      action: 'ARCHIVED',
      eventId: event.id,
      actorUserId: user.id,
      previousStatus: event.status,
      newStatus: EventStatus.ARCHIVED,
      reason: why,
      occurredAt: archivedAt,
    });
    return { ok: true, outcome: 'ARCHIVED' as const, eventId: event.id };
  }

  /** The event's row, locked until the transaction ends (status and publish date as read). */
  private async lockEventRow(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<{
    id: string;
    status: string;
    publishedAt: Date | null;
    cancelledAt?: Date | null;
  } | null> {
    const rows = await tx.$queryRaw<
      { id: string; status: string; publishedAt: Date | null; cancelledAt: Date | null }[]
    >`
      SELECT id, status::text AS status, "publishedAt", "cancelledAt"
      FROM "Event" WHERE id = ${id} FOR UPDATE`;
    return rows[0] ?? null;
  }

  /**
   * Archive a cancelled event that has bookings, once no money is left with anyone.
   *
   * Nothing may still be owed to a buyer: no booking holding money, no payment captured and
   * not refunded, no door cash unreturned, nothing in flight. Whatever was kept by policy (a
   * buyer's own cancellation fee) stays out of payouts after archiving because the event keeps
   * its cancellation date (payableEventFilter excludes cancelledAt), exactly as while CANCELLED.
   * A cancelled event with nothing behind it at all is still deleted or archived as before.
   */
  private async archiveCancelled(
    user: RequestUser,
    event: { id: string; status: string; title: string; organizationId: string },
    reason?: string | null,
  ) {
    const left = await this.cancelledArchiveBlockers(this.prisma, event.id);
    if (left.length > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `This cancelled event cannot be archived yet. Finish these first: ${left.join('; ')}.`,
        HttpStatus.CONFLICT,
        { archiveBlockers: left },
      );
    }
    return this.archiveEvent(user, event, reason);
  }

  /** What still stops a cancelled event being archived: money kept, or anything in flight. */
  private async cancelledArchiveBlockers(
    db: Pick<Prisma.TransactionClient, 'booking' | 'payment'>,
    id: string,
  ): Promise<string[]> {
    const [holding, kept, cash] = await Promise.all([
      db.booking.count({
        where: {
          eventId: id,
          status: { in: ['PENDING_PAYMENT', 'CONFIRMED', 'PARTIALLY_REFUNDED', 'DISPUTED'] },
        },
      }),
      db.payment.count({
        where: {
          booking: { eventId: id },
          status: { in: ['PROCESSING', 'AUTHORIZED', 'SUCCEEDED'] },
        },
      }),
      db.booking.count({
        where: { eventId: id, cashCollectedAt: { not: null }, cashReturnedAt: null },
      }),
    ]);
    const left: string[] = [];
    if (holding > 0) left.push(`Bookings not fully refunded: ${holding}`);
    if (kept > 0) left.push(`Payments not refunded: ${kept}`);
    if (cash > 0) left.push(`Door cash not marked as returned: ${cash}`);
    // The in-flight counts the test-event archive uses. Without raw SQL it refuses, never skips.
    const raw = db as unknown as Partial<Pick<Prisma.TransactionClient, '$queryRawUnsafe'>>;
    if (typeof raw.$queryRawUnsafe !== 'function') {
      left.push('In-flight checks could not be run');
      return left;
    }
    const rows = await raw.$queryRawUnsafe<Record<string, unknown>[]>(
      TEST_EVENT_DEPENDENCY_SQL,
      id,
      new Date(),
    );
    // No `status`: the verdict's blanket "cancelled" refusal is what this replaces.
    left.push(
      ...testEventVerdict(testEventCountsFromRow(rows[0]), { testMarked: true, archived: false })
        .archiveBlockers,
    );
    return left;
  }

  /** Why this event cannot be deleted, in words for the organizer — or null when it can. */
  private async deletionBlocker(
    id: string,
    db: Pick<Prisma.TransactionClient, 'booking' | 'settlement' | 'payout'>,
  ): Promise<string | null> {
    const [bookings, settlements, payouts] = await Promise.all([
      db.booking.count({ where: { eventId: id } }),
      db.settlement.count({ where: { eventId: id } }),
      db.payout.count({ where: { eventId: id } }),
    ]);
    if (bookings > 0) {
      return `This event has ${bookings} booking${bookings === 1 ? '' : 's'}, so it cannot be deleted. Pause it to stop sales instead.`;
    }
    if (settlements > 0 || payouts > 0) {
      return 'This event has settlement records, so it cannot be deleted. Pause it to stop sales instead.';
    }
    return null;
  }

  /**
   * An organizer pausing or resuming their own event.
   *
   * ── RESUMING IS NOT ALWAYS "BACK ON SALE" ──────────────────────────────────────────
   * It used to be, which left two ways around the platform:
   *   · pause, rewrite the reviewed details, resume — the rewrite went live with no reviewer
   *     having seen it. Edits made while paused now send the event to review on resume,
   *     unless the organizer is trusted to auto-publish, the same rule submitting follows;
   *   · an admin pauses an event and the organizer resumes it. A pause by the platform team
   *     is now lifted only by the platform team.
   */
  /**
   * Cancel a whole event, bookings and all: sales stop, every date still to come is cancelled,
   * and every paid booking on those dates is refunded and its buyer told.
   *
   * ── WHY IT IS THE SHOW CANCELLATION, ONCE PER DATE ───────────────────────────────────
   * Cancelling one date already does all of that and has been proven on it: `cancelShow`
   * cancels the session, releases unpaid holds, records the ShowCancelled fact, and from that
   * fact the refunds are opened for every paid booking (`CancellationRefundsService`, with a
   * sweep behind it) and every ticket holder is told (`ShowCancellationFanoutService`). An
   * event-level copy of that would be a second refund path to keep in step with the first, so
   * there is none: this marks the event CANCELLED, which stops every sale at once (booking
   * create sells only PUBLISHED events), and then cancels each date through the same call.
   *
   * Dates that have already started are left alone: their audience came, and nobody is owed a
   * refund for a show they saw. The refunds open as requests, as every cancellation refund
   * does, and the owner approves them (singly or all at once) on the event's refunds page.
   *
   * OWNER only. It refunds everyone and cannot be undone; the same role approves refunds.
   *
   * ── WHO BEARS THE PROCESSING FEE ─────────────────────────────────────────────────────
   * The organizer's own cancellation is rule (a): they bear it, recorded on the event and on
   * every date it cancels (`cancellation-responsibility.ts`). They cannot choose otherwise. A
   * retry on an event that is already CANCELLED keeps that event's recorded decision, or records
   * none (UNDECIDED, an admin decides) on an event cancelled before decisions were recorded.
   */
  async cancelEvent(user: RequestUser, id: string, reason: string) {
    const event = await this.loadOwnedEvent(user, id, [Role.ORGANIZER_OWNER]);
    const decision =
      event.status === EventStatus.CANCELLED
        ? recordedDecision(event)
        : organizerDecision(user.id, reason);
    return this.runEventCancellation(user, event, reason, decision, 'ORGANIZER');
  }

  /**
   * An admin cancelling a whole event: the same cancellation as the organizer's (every date still
   * to come is cancelled, every paid booking gets a 100% refund request, every buyer is told),
   * with the admin's decision of who bears the processing fee: (b) the organizer's fault, (c)
   * ETicketsGo's fault, or (d) another reason with the bearer chosen. Reason mandatory.
   *
   * It replaced `adminSetStatus(CANCELLED)`, which marked the event cancelled and did nothing
   * else: its dates stayed on, nobody was refunded ("Existing bookings were not refunded"), and
   * the buyers were not told. The owner's rule is that in every cancellation the buyer gets 100%.
   *
   * Recent MFA and EVENT_REVIEW at the route. A member of the event's organization may not use it
   * (they cancel in the organizer console, where the cost is theirs): otherwise a member could
   * move their own organization's cost onto ETicketsGo. The refusal is audited.
   */
  async adminCancelEvent(admin: RequestUser, id: string, input: AdminCancelEventInput) {
    const event = await this.prisma.event.findUnique({ where: { id } });
    if (!event)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    await this.assertIndependentOfOrganization(admin, event.organizationId, 'Event', id);
    const decision = adminDecision(input, admin.id);
    await this.assertMayPutCostOnPlatform(admin, decision, event.organizationId, 'Event', id);
    if (event.status === EventStatus.CANCELLED && event.cancellationResponsibility) {
      /*
        Decided once. A retry with the same decision finishes any dates a failed run did not
        reach; a different one is refused rather than re-deciding who pays.
      */
      if (
        event.cancellationResponsibility !== decision.responsibility ||
        event.cancellationCostBearer !== decision.costBearer
      ) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This event was already cancelled with a different decision about who bears the processing fee. It cannot be decided twice.',
          HttpStatus.CONFLICT,
          { responsibility: event.cancellationResponsibility },
        );
      }
    }
    const result = await this.runEventCancellation(
      admin,
      event,
      input.reason.trim(),
      decision,
      'PLATFORM',
    );
    // Told once: on the run that records the decision, not on a retry of the same one.
    if (!event.cancellationResponsibility) {
      await this.notifyAdminCancellation(event.organizationId, {
        eventId: id,
        eventTitle: event.title,
        decision,
      });
    }
    return result;
  }

  /**
   * A member of the organization may not act as the platform on it: they cancel in the organizer
   * console, where the cost is theirs; otherwise a member could move their own organization's
   * cost onto ETicketsGo. The refusal is audited.
   */
  private async assertIndependentOfOrganization(
    admin: RequestUser,
    organizationId: string,
    entityType: string,
    entityId: string,
  ) {
    const memberships = await this.prisma.organizationMember.count({
      where: { organizationId, userId: admin.id },
    });
    const failure = independenceFailure({
      actorUserId: admin.id,
      savedByUserId: null,
      actorIsMember: memberships > 0,
    });
    if (!failure) return;
    await this.audit.record({
      actorUserId: admin.id,
      organizationId,
      action: 'EVENT_CANCEL_REFUSED',
      entityType,
      entityId,
      metadata: { reasonCode: failure },
    });
    throw new AppException(
      ErrorCodes.SEPARATION_OF_DUTIES,
      'You belong to this organization, so cancel the event from the organizer console, or ask another admin.',
      HttpStatus.FORBIDDEN,
      { hold: failure, rule: 'ADMIN_CANCEL_INDEPENDENT', reason: failure },
    );
  }

  /**
   * Putting the processing fee on ETicketsGo spends the platform's money, so it is a finance
   * decision: FINANCE_RESOLVE on top of the route's EVENT_REVIEW (a super admin holds both by
   * role). The organizer-fault choice stays an event-review decision. The check, allowed or
   * refused, is on the audit log (`assertPlatformCapability`).
   */
  private async assertMayPutCostOnPlatform(
    admin: RequestUser,
    decision: CancellationDecision,
    organizationId: string,
    entityType: string,
    entityId: string,
  ) {
    if (decision.costBearer !== 'PLATFORM') return;
    await this.access.assertPlatformCapability(admin, {
      permission: AdminPermission.FINANCE_RESOLVE,
      operation: 'event.cancel.platform_cost',
      organizationId,
      entityType,
      entityId,
      message:
        'Choosing ETicketsGo to pay the processing fee needs the FINANCE_RESOLVE permission. Ask a finance admin, or choose the organizer if the cause was theirs.',
    });
  }

  /** Tell the organization's owners that ETicketsGo cancelled, who bears the fee, and why. */
  private async notifyAdminCancellation(
    organizationId: string,
    facts: { eventId: string; eventTitle: string; decision: CancellationDecision; date?: string },
  ) {
    await this.audience.notifyOrganizationOwners(
      organizationId,
      NotificationType.EVENT_CANCELLED_BY_ADMIN,
      {
        eventId: facts.eventId,
        eventTitle: facts.eventTitle,
        reason: facts.decision.reason ?? '',
        responsibility: facts.decision.responsibility,
        costBearer: facts.decision.costBearer,
        ...(facts.date ? { date: facts.date } : {}),
      },
    );
  }

  /**
   * The dates of a CANCELLED event that were never cancelled themselves, for an admin to decide
   * one by one. The old admin route (`adminSetStatus(CANCELLED)`) marked an event cancelled and
   * cancelled none of its dates, so their buyers were never refunded; the worker then marks the
   * ended ones COMPLETED like any finished show. The cancel route above finishes only dates still
   * to come, so a date that has passed reaches nobody unless an admin says whether it took place.
   *
   * Listed: every date of the event not CANCELLED and not already confirmed as held, past or
   * future, with its paid bookings and their refunds. Empty for an event that is not CANCELLED.
   */
  async remainingDates(id: string) {
    const event = await this.prisma.event.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!event)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    if (event.status !== EventStatus.CANCELLED) return { dates: [] };
    const sessions = await this.prisma.eventSession.findMany({
      where: {
        eventId: id,
        status: { not: SessionStatus.CANCELLED },
        tookPlaceConfirmedAt: null,
      },
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        status: true,
        bookings: {
          where: { status: { in: [...CancellationRefundsService.OWED_STATUSES] } },
          select: {
            totalMinor: true,
            currency: true,
            paymentMethod: true,
            refunds: { select: { status: true, amountMinor: true } },
          },
        },
      },
      orderBy: { startsAt: 'asc' },
    });
    const now = Date.now();
    return {
      dates: sessions.map((s) => {
        const paid = s.bookings;
        const refunds = paid.flatMap((b) => b.refunds);
        const totals = new Map<string, number>();
        for (const b of paid) totals.set(b.currency, (totals.get(b.currency) ?? 0) + b.totalMinor);
        return {
          sessionId: s.id,
          startsAt: s.startsAt,
          endsAt: s.endsAt,
          status: s.status,
          past: s.startsAt.getTime() <= now,
          paidBookings: paid.length,
          cashBookings: paid.filter((b) => b.paymentMethod === 'CASH').length,
          paidTotals: [...totals.entries()].map(([currency, amountMinor]) => ({
            currency,
            amountMinor,
          })),
          refunds: refunds.length,
          refundsOpen: refunds.filter((r) => r.status === 'REQUESTED' || r.status === 'PROCESSING')
            .length,
        };
      }),
    };
  }

  /**
   * An admin's answer for one remaining date of a CANCELLED event (see `remainingDates`):
   *
   * - NOT_HELD: the date is cancelled now and every paid booking gets a 100% refund request,
   *   through the same show cancellation as every other (`cancelShowAsPlatform`, then
   *   `openFor`), with the admin's b/c/d decision of who bears the processing fee recorded on
   *   the date. A finished (COMPLETED) date may be cancelled on this path only.
   * - TOOK_PLACE: the date stands, its bookings with it; recorded on the date with the reason.
   *
   * Never decided automatically. Idempotent: the same answer again changes nothing; the other
   * answer for a date already decided is refused (409). Independence, recent MFA (route) and,
   * for ETicketsGo bearing the fee, FINANCE_RESOLVE, as for an event cancel. Audited.
   */
  async resolveRemainingDate(
    admin: RequestUser,
    eventId: string,
    sessionId: string,
    input: ResolveRemainingDateInput,
  ) {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      include: {
        event: { select: { id: true, title: true, status: true, organizationId: true } },
      },
    });
    if (!session || session.eventId !== eventId)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Date not found.', HttpStatus.NOT_FOUND);
    const { event } = session;
    if (event.status !== EventStatus.CANCELLED) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Only a date of a cancelled event is decided here. Cancel the event first.',
        HttpStatus.CONFLICT,
      );
    }
    await this.assertIndependentOfOrganization(
      admin,
      event.organizationId,
      'EventSession',
      sessionId,
    );
    const reason = input.reason.trim();
    const decidedAlready =
      session.status === SessionStatus.CANCELLED
        ? 'NOT_HELD'
        : session.tookPlaceConfirmedAt
          ? 'TOOK_PLACE'
          : null;
    if (decidedAlready) {
      if (decidedAlready !== input.outcome) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          decidedAlready === 'NOT_HELD'
            ? 'This date is already cancelled and its buyers refunded. It cannot be marked as held.'
            : 'This date was already confirmed as held. It cannot be cancelled now.',
          HttpStatus.CONFLICT,
          { outcome: decidedAlready },
        );
      }
      if (input.outcome === 'NOT_HELD') {
        /*
          Same answer, but who bears the fee was decided with it. A retry with that decision is a
          no-op; any other is refused, not quietly dropped: the admin must see that the first
          decision stands. A date cancelled before decisions were recorded has none to match.
        */
        const asked = adminDecision(input, admin.id);
        if (
          session.cancellationResponsibility !== asked.responsibility ||
          session.cancellationCostBearer !== asked.costBearer
        ) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            session.cancellationResponsibility
              ? 'This date was already cancelled with a different decision about who bears the processing fee. It cannot be decided twice.'
              : 'This date was cancelled before decisions about the processing fee were recorded. It cannot be decided now.',
            HttpStatus.CONFLICT,
            {
              outcome: decidedAlready,
              responsibility: session.cancellationResponsibility,
              costBearer: session.cancellationCostBearer,
            },
          );
        }
      }
      return { sessionId, outcome: decidedAlready, changed: false };
    }

    if (input.outcome === 'TOOK_PLACE') {
      if (session.startsAt.getTime() > Date.now()) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This date has not started yet, so it cannot have taken place.',
          HttpStatus.CONFLICT,
        );
      }
      const claimed = await this.prisma.eventSession.updateMany({
        where: {
          id: sessionId,
          status: { not: SessionStatus.CANCELLED },
          tookPlaceConfirmedAt: null,
        },
        data: {
          tookPlaceConfirmedAt: new Date(),
          tookPlaceConfirmedByUserId: admin.id,
          tookPlaceReason: reason,
        },
      });
      if (claimed.count !== 1) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'Somebody decided this date a moment ago. Reload to see their answer.',
          HttpStatus.CONFLICT,
        );
      }
      await this.audit.record({
        actorUserId: admin.id,
        organizationId: event.organizationId,
        action: 'EVENT_DATE_RESOLVED',
        entityType: 'EventSession',
        entityId: sessionId,
        metadata: { eventId, outcome: 'TOOK_PLACE', reason },
      });
      return { sessionId, outcome: 'TOOK_PLACE' as const, changed: true };
    }

    const decision = adminDecision(input, admin.id);
    await this.assertMayPutCostOnPlatform(
      admin,
      decision,
      event.organizationId,
      'EventSession',
      sessionId,
    );
    const result = await this.shows.cancelShowAsPlatform(admin, sessionId, reason, decision, {
      reopenFinished: true,
    });
    await this.cancellationRefunds?.openFor(sessionId).catch((err: unknown) => {
      new Logger('Events').error(
        `refunds for cancelled date ${sessionId} left to the sweep: ${(err as Error)?.message}`,
      );
    });
    await this.audit.record({
      actorUserId: admin.id,
      organizationId: event.organizationId,
      action: 'EVENT_DATE_RESOLVED',
      entityType: 'EventSession',
      entityId: sessionId,
      metadata: {
        eventId,
        outcome: 'NOT_HELD',
        reason,
        responsibility: decision.responsibility,
        costBearer: decision.costBearer,
        bookingsRequiringRefund: result.bookingsRequiringRefund.length,
      },
    });
    await this.notifyAdminCancellation(event.organizationId, {
      eventId,
      eventTitle: event.title,
      decision,
      date: session.startsAt.toISOString().slice(0, 10),
    });
    return {
      sessionId,
      outcome: 'NOT_HELD' as const,
      changed: true,
      bookingsRequiringRefund: result.bookingsRequiringRefund,
    };
  }

  /** The one cancellation both doors share. See `cancelEvent`. */
  private async runEventCancellation(
    user: RequestUser,
    event: Prisma.EventGetPayload<object>,
    reason: string,
    decision: CancellationDecision,
    by: 'ORGANIZER' | 'PLATFORM',
  ) {
    const id = event.id;
    if (event.status === EventStatus.COMPLETED || event.status === EventStatus.ARCHIVED) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This event has ended, so it cannot be cancelled. Refund a booking from Bookings instead.',
        HttpStatus.CONFLICT,
      );
    }

    const now = new Date();
    if (event.status !== EventStatus.CANCELLED) {
      // Conditional: two cancels racing record one decision, and the loser's is not written.
      await this.prisma.event.updateMany({
        where: { id, status: { not: EventStatus.CANCELLED } },
        data: {
          status: EventStatus.CANCELLED,
          pausedByAdminAt: null,
          pausedByAdminReason: null,
          ...cancellationColumns(decision, now),
        },
      });
    } else if (!event.cancellationResponsibility && decision.responsibility) {
      // An event cancelled before decisions were recorded: the admin's decision covers the dates
      // still to come. Dates cancelled back then stay UNDECIDED, one cost at a time.
      await this.prisma.event.updateMany({
        where: { id, cancellationResponsibility: null },
        data: cancellationColumns(decision, now),
      });
    }

    // Every date still to come. A second run (a retry after a failure part-way) finds only the
    // dates the first did not reach, and `cancelShow` is idempotent for the rest.
    const sessions = await this.prisma.eventSession.findMany({
      where: {
        eventId: id,
        status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
        startsAt: { gt: now },
      },
      select: { id: true },
      orderBy: { startsAt: 'asc' },
    });
    const bookingsRequiringRefund: string[] = [];
    for (const session of sessions) {
      const result =
        by === 'PLATFORM'
          ? await this.shows.cancelShowAsPlatform(user, session.id, reason, decision)
          : await this.shows.cancelShow(user, session.id, reason, decision);
      bookingsRequiringRefund.push(...result.bookingsRequiringRefund);
      /*
        The refunds, opened now rather than on the next sweep: the organizer is about to be
        sent to approve them, and an empty list two minutes long reads as "nothing happened".
        The same call the ShowCancelled handler and the sweep make, so whichever runs first
        opens them and the others find nothing left to open. A failure here is logged, not
        thrown: the event is already cancelled and the sweep is the guarantee.
      */
      await this.cancellationRefunds?.openFor(session.id).catch((err: unknown) => {
        new Logger('Events').error(
          `refunds for cancelled show ${session.id} left to the sweep: ${(err as Error)?.message}`,
        );
      });
    }

    /*
      What the organizer has to do next, in figures: the refund requests waiting for their
      approval, and the cash to hand back. Cash is not refunded by the platform (it never passed
      through it); `openFor` above voided those bookings, and this is the list of whom to pay.
      Read after the cancellation, from the data, so a retry reports the same truth.
    */
    const { refundsAwaiting, cashReturns } = await this.cancelOutcome(id);
    const cashToReturn = cashReturns.length;

    await this.audit.record({
      actorUserId: user.id,
      organizationId: event.organizationId,
      action: 'EVENT_CANCELLED',
      entityType: 'Event',
      entityId: id,
      metadata: {
        from: event.status,
        reason,
        by,
        responsibility: decision.responsibility,
        costBearer: decision.costBearer,
        datesCancelled: sessions.length,
        bookingsRequiringRefund: bookingsRequiringRefund.length,
        cashToReturn,
      },
    });
    // One notice per event, however many dates it cancelled or however often it is retried.
    await this.lifecycleNotices?.notify({
      action: 'CANCELLED',
      eventId: id,
      actorUserId: user.id,
      previousStatus: event.status,
      newStatus: EventStatus.CANCELLED,
      reason,
      occurredAt: now,
      extra: { datesCancelled: sessions.length },
    });

    return {
      eventId: id,
      status: EventStatus.CANCELLED,
      datesCancelled: sessions.length,
      bookingsRequiringRefund,
      cashToReturn,
      refundsAwaiting,
      cashReturns,
      cashTotals: totalsByCurrency(cashReturns),
    };
  }

  /**
   * What cancelling this event will do, before anything is done: the dates it cancels and, per
   * kind of booking on them, how many and how much (per currency). The same split the
   * cancellation makes; see `cancelImpact`. Owner only, like the cancellation itself.
   */
  async cancelPreview(user: RequestUser, id: string) {
    await this.loadOwnedEvent(user, id, [Role.ORGANIZER_OWNER]);
    return this.cancelImpactOf(id);
  }

  /**
   * The same preview for the platform team, before an admin cancels (`adminCancelEvent`). Reads
   * only; the admin route's capability guards it.
   */
  async adminCancelPreview(id: string) {
    const event = await this.prisma.event.findUnique({ where: { id }, select: { id: true } });
    if (!event)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    return this.cancelImpactOf(id);
  }

  private async cancelImpactOf(id: string) {
    const sessions = await this.prisma.eventSession.findMany({
      where: {
        eventId: id,
        status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
        startsAt: { gt: new Date() },
      },
      select: { id: true },
    });
    const bookings = await this.prisma.booking.findMany({
      where: {
        eventSessionId: { in: sessions.map((s) => s.id) },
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
    return cancelImpact(
      sessions.length,
      bookings.map(({ _count, payment, refunds, subtotalMinor, discountMinor, ...b }, i) => ({
        ...b,
        refundCount: _count.refunds,
        provider: payment?.provider ?? null,
        providerCost: costs[i],
        ...feeBackFacts(subtotalMinor, discountMinor, refunds),
      })),
    );
  }

  /** After a cancellation: refunds waiting for approval, and the cash still to hand back. */
  private async cancelOutcome(eventId: string) {
    const [refunds, cash] = await Promise.all([
      this.prisma.refund.findMany({
        where: { booking: { eventId }, status: 'REQUESTED' },
        select: { amountMinor: true, booking: { select: { currency: true } } },
      }),
      this.prisma.booking.findMany({
        where: {
          eventId,
          paymentMethod: 'CASH',
          status: BookingStatus.CANCELLED,
          cashCollectedAt: { not: null },
          cashReturnedAt: null,
        },
        select: {
          id: true,
          reference: true,
          buyerName: true,
          totalMinor: true,
          currency: true,
          // The credit note that reversed the sale's receipt, so the summary can name it.
          Receipt: {
            where: { cancellationForBookingId: { not: null } },
            select: { number: true },
            take: 1,
          },
        },
        orderBy: { createdAt: 'asc' },
        take: 500,
      }),
    ]);
    return {
      refundsAwaiting: {
        count: refunds.length,
        totals: totalsByCurrency(
          refunds.map((r) => ({ currency: r.booking.currency, amountMinor: r.amountMinor })),
        ),
      },
      cashReturns: cash.map((b) => ({
        bookingId: b.id,
        reference: b.reference,
        buyerName: b.buyerName,
        amountMinor: b.totalMinor,
        currency: b.currency,
        creditNoteNumber: b.Receipt[0]?.number ?? null,
      })),
    };
  }

  async setPaused(user: RequestUser, id: string, paused: boolean) {
    const event = await this.loadOwnedEvent(user, id);
    const target = paused ? EventStatus.PAUSED : EventStatus.PUBLISHED;
    const from = paused ? EventStatus.PUBLISHED : EventStatus.PAUSED;
    if (event.status !== from) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Cannot ${paused ? 'pause' : 'resume'} an event in status ${event.status}.`,
        HttpStatus.CONFLICT,
      );
    }
    if (paused) {
      // Never marked as an admin pause: an organizer may always lift a pause they imposed.
      const pausedEvent = await this.prisma.event.update({
        where: { id },
        data: { status: target },
      });
      /*
        The pause itself is history. It was never written, so a timeline read "Approved",
        then "Edited while paused", then "Resume sent for review" - an edit to a paused event
        with no pause anywhere before it.
      */
      /*
        And what it was when paused: resuming compares the event with this, so a change to a
        ticket price or a show date while paused is reviewed like a change to the title.
      */
      const atPause = await this.moderation.current(id);
      await this.audit.record({
        actorUserId: user.id,
        organizationId: event.organizationId,
        action: 'EVENT_PAUSED',
        entityType: 'Event',
        entityId: id,
        metadata: { from, ...(atPause ? this.moderation.pauseMetadata(atPause.version) : {}) },
      });
      // Keyed on the moment of this pause: a second pause after a resume is news, a retry is not.
      await this.lifecycleNotices?.notify({
        action: 'PAUSED',
        eventId: id,
        actorUserId: user.id,
        previousStatus: from,
        newStatus: target,
        occurredAt: pausedEvent.updatedAt,
        discriminator: pausedEvent.updatedAt.toISOString(),
      });
      return pausedEvent;
    }
    if (event.pausedByAdminAt) {
      throw new AppException(ErrorCodes.FORBIDDEN, PAUSED_BY_ADMIN_MESSAGE, HttpStatus.FORBIDDEN);
    }

    /*
      Review if anything reviewable changed since the pause: the event's details (the flag the
      edit path sets) and, where the pause recorded a version, its shows, tickets, add-ons and
      bundles too. A change undone before resuming is no change. See
      EventModerationService.resumeNeedsReview.
    */
    const check = await this.moderation.resumeNeedsReview(id, event.needsReviewOnResume);
    const trust = check.needsReview ? await this.organizationTrust(event.organizationId) : null;
    const sendToReview = trust !== null && !trust.autoApprove;

    let updated;
    try {
      updated = await this.prisma.event.update({
        /*
          Conditional on exactly what was read. An admin pausing it, or an edit marking it,
          between that read and this write would otherwise be overwritten by a decision made
          without knowing about either.
        */
        where: {
          id,
          status: EventStatus.PAUSED,
          pausedByAdminAt: null,
          needsReviewOnResume: event.needsReviewOnResume,
        },
        data: {
          status: sendToReview ? EventStatus.UNDER_REVIEW : EventStatus.PUBLISHED,
          needsReviewOnResume: false,
        },
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2025') {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This event changed while it was being resumed. Reload it and try again.',
          HttpStatus.CONFLICT,
        );
      }
      throw err;
    }

    const resumed = await this.moderation.current(id);
    if (sendToReview) {
      await this.audit.record({
        actorUserId: user.id,
        organizationId: event.organizationId,
        action: 'EVENT_RESUME_SENT_FOR_REVIEW',
        entityType: 'Event',
        entityId: id,
        metadata: {
          reason: 'EDITED_WHILE_PAUSED',
          reviewKind: 'RESUME_WITH_CHANGES',
          previousStatus: 'PAUSED',
          ...(resumed ? { revision: resumed.revision } : {}),
        },
      });
      // Paged exactly as a submission is: to a reviewer it is one, and it cannot sell until seen.
      await this.notifyReviewers({
        eventId: id,
        eventTitle: updated.title,
        organizationId: event.organizationId,
        organizationName: trust?.org?.name ?? 'An organizer',
        submittedByUserId: user.id,
        kind: 'RESUME_WITH_CHANGES',
        previousStatus: 'PAUSED',
        revision: resumed?.revision ?? id,
      });
      // Said outright, so the console never has to infer from the status why it is not live.
      return { ...updated, sentForReview: true };
    }
    // Back on sale. Written before the auto-approval row so the timeline reads in that order.
    await this.audit.record({
      actorUserId: user.id,
      organizationId: event.organizationId,
      action: 'EVENT_RESUMED',
      entityType: 'Event',
      entityId: id,
      metadata: { from: EventStatus.PAUSED, status: updated.status },
    });
    if (trust) {
      // Edited content went live without a reviewer; searchable under the same term as submit.
      await this.audit.record({
        actorUserId: user.id,
        organizationId: event.organizationId,
        action: 'EVENT_AUTO_APPROVED',
        entityType: 'Event',
        entityId: id,
        metadata: {
          via: 'RESUME_AFTER_EDIT',
          ...(resumed ? this.moderation.approvalMetadata(resumed.version) : {}),
        },
      });
    }
    return { ...updated, sentForReview: false };
  }

  /**
   * Where a reviewer goes from "event awaiting review": the event and its organizer in the
   * admin console of THIS deployment (QA links to QA). Never the organizer's own website,
   * which nobody has verified and which may not even resolve. Absent when ADMIN_WEB_URL is
   * unset, which costs the links and never the mail.
   */
  private reviewLinks(eventId: string, organizationId: string) {
    const link = adminConsoleLink(this.config, `/admin/events/${encodeURIComponent(eventId)}`);
    const organizationLink = adminConsoleLink(
      this.config,
      `/admin/organizers/${encodeURIComponent(organizationId)}`,
    );
    return {
      ...(link ? { link } : {}),
      ...(organizationLink ? { organizationLink } : {}),
    };
  }

  // ─── Admin ───

  /**
   * The moderation queue.
   *
   * ── SEARCH REACHES THE DATABASE ────────────────────────────────────────────────────
   * It used to filter the fetched page in the browser, so searching for an event found it only
   * if it was already on screen, under a pager counting every event on the platform.
   *
   * ── AND THE ROW SAYS WHEN THE EVENT IS ────────────────────────────────────────────
   * The list showed the category and the date the ROW was last edited. Neither is what a
   * moderator needs: they are deciding about something that happens on a date, and "updated 19
   * September" says nothing about whether the show has already been and gone. The first and
   * last session come from one grouped query for the page.
   *
   * ── AND IT SCALES PAST A SCREENFUL OF ORGANIZERS ──────────────────────────────────
   * Filtering, ordering and paging happen in one SQL statement that picks the page's ids, built
   * from the same conditions as the grouped summary and the tab counts (`admin-event-list.ts`).
   * Prisma then loads those rows by id and the page is put back in the order SQL chose.
   */
  async adminList(query: AdminEventListQuery) {
    const { page, pageSize } = query;
    const sql = adminEventPageSql(query);
    const [counted, picked] = await this.prisma.$transaction([
      this.prisma.$queryRawUnsafe<{ count: bigint }[]>(sql.countSql, ...sql.countParams),
      this.prisma.$queryRawUnsafe<{ id: string }[]>(sql.pageSql, ...sql.pageParams),
    ]);
    const total = Number(counted[0]?.count ?? 0);
    const pageIds = picked.map((r) => r.id);
    const loaded = pageIds.length
      ? await this.prisma.event.findMany({
          where: { id: { in: pageIds } },
          include: {
            organization: { select: { id: true, name: true, status: true } },
            // The zone, so the console dates a show on the venue's calendar, not the reader's.
            venue: { select: { name: true, city: true, country: true, timezone: true } },
          },
        })
      : [];
    // `IN` returns rows in no particular order; the page is in the order the SQL sorted it.
    const position = new Map(pageIds.map((id, i) => [id, i] as const));
    const data = loaded.sort((a, b) => position.get(a.id)! - position.get(b.id)!);

    const ids = data.map((e) => e.id);
    const schedule = ids.length
      ? await this.prisma.eventSession.groupBy({
          by: ['eventId'],
          where: { eventId: { in: ids } },
          _min: { startsAt: true },
          _max: { startsAt: true },
          _count: { _all: true },
        })
      : [];
    const byEvent = new Map(schedule.map((s) => [s.eventId, s] as const));
    /*
      Price and stock for the page, in two grouped reads (see `admin-event-ticketing.ts` for
      where each figure comes from). Raw because both are two relations from the event, and a
      Prisma groupBy cannot group by a relation's column.
    */
    const [prices, stock] = ids.length
      ? await Promise.all([
          this.prisma.$queryRaw<PriceRow[]>`
            SELECT s."eventId" AS "eventId", t.currency AS currency,
                   MIN(t."priceMinor")::int AS "minMinor", MAX(t."priceMinor")::int AS "maxMinor"
            FROM "TicketType" t
            JOIN "EventSession" s ON s.id = t."eventSessionId"
            WHERE s."eventId" IN (${Prisma.join(ids)})
              AND s.status <> 'CANCELLED' AND t.status = 'ACTIVE'
            GROUP BY s."eventId", t.currency
          `,
          this.prisma.$queryRaw<
            { eventId: string; capacity: bigint | null; sold: bigint | null }[]
          >`
            SELECT s."eventId" AS "eventId",
                   SUM(i."quantityTotal")::bigint AS capacity,
                   SUM(i."quantitySold")::bigint AS sold
            FROM "TicketInventory" i
            JOIN "TicketType" t ON t.id = i."ticketTypeId"
            JOIN "EventSession" s ON s.id = t."eventSessionId"
            WHERE s."eventId" IN (${Prisma.join(ids)})
            GROUP BY s."eventId"
          `,
        ])
      : [[], []];
    const ticketing = assembleAdminTicketing(
      data,
      prices,
      stock.map((r) => ({
        eventId: r.eventId,
        capacity: Number(r.capacity ?? 0),
        sold: Number(r.sold ?? 0),
      })),
    );

    return {
      data: data.map((e) => {
        const s = byEvent.get(e.id);
        return {
          ...e,
          firstSessionAt: s?._min.startsAt ?? null,
          lastSessionAt: s?._max.startsAt ?? null,
          // An event with no session cannot be bought at all, which is worth seeing in a queue.
          sessionCount: s?._count._all ?? 0,
          ticketing: ticketing.get(e.id)!,
        };
      }),
      // The order actually applied, so the console can name it when the default was used.
      meta: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
        sort: sql.sort,
        dir: sql.dir,
      },
    };
  }

  /**
   * How many events match in each status, under every other filter the list has.
   *
   * One grouped statement for all the tabs. It replaced a whole list call per tab, which at five
   * tabs was five counts plus five pages of rows nobody looked at - and it counted only the one
   * tab that had a number at all.
   */
  async adminStatusCounts(filters: AdminEventFilters) {
    const q = adminEventStatusCountSql(filters);
    const rows = await this.prisma.$queryRawUnsafe<{ status: string; count: bigint }[]>(
      q.sql,
      ...q.params,
    );
    return assembleStatusCounts(rows);
  }

  /**
   * Organizers to filter the event list by, found by typing.
   *
   * Under EVENT_REVIEW, like the list, so a moderator who can read every event can also narrow
   * it to one organizer - the organizer queue's own search needs ORGANIZER_REVIEW, a different
   * capability. Only organizers with at least one event: one with none would filter the list to
   * nothing. Ten at most, because this is a type-ahead and not a directory; `id` resolves the
   * one already chosen (from a link) to its name.
   */
  async adminOrganizerLookup(params: { q?: string; id?: string }) {
    const q = params.q?.trim();
    if (!params.id && (!q || q.length < 2)) return [];
    const rows = await this.prisma.organization.findMany({
      where: params.id
        ? { id: params.id }
        : {
            events: { some: {} },
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { slug: { contains: q, mode: 'insensitive' } },
            ],
          },
      select: {
        id: true,
        name: true,
        status: true,
        registeredCountry: true,
        // Archived events are retired: the organizer still appears (the Archived tab filters by
        // it), but its count is of the events an operator still works with.
        _count: { select: { events: { where: { status: { not: EventStatus.ARCHIVED } } } } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: 10,
    });
    return rows.map(({ _count, ...o }) => ({ ...o, eventCount: _count.events }));
  }

  /**
   * One event as an operator needs it: every session's ticket stock, tier by tier, and whether a
   * buyer could complete a purchase right now - the same sellability check the organizer sees,
   * which is where "payments not ready" is answered.
   *
   * Counts only, no money: EVENT_REVIEW is a moderation capability, not a finance one, and what
   * the event has taken is on the finance pages for those who hold FINANCE_READ. Sold, held and
   * total are the inventory's own counters, the same ones checkout decrements.
   */
  async adminOverview(id: string) {
    const event = await this.prisma.event.findUnique({
      where: { id },
      select: {
        id: true,
        isFree: true,
        venue: { select: { timezone: true, country: true } },
        sessions: {
          orderBy: { startsAt: 'asc' },
          select: {
            id: true,
            startsAt: true,
            endsAt: true,
            status: true,
            screen: { select: SHOW_ZONE_SCREEN_SELECT },
            ticketTypes: {
              orderBy: { priceMinor: 'asc' },
              select: {
                id: true,
                name: true,
                priceMinor: true,
                currency: true,
                status: true,
                salesEndAt: true,
                quantityTotal: true,
                inventory: {
                  select: { quantityTotal: true, quantitySold: true, quantityHeld: true },
                },
              },
            },
            _count: { select: { bookings: { where: { confirmedAt: { not: null } } } } },
          },
        },
      },
    });
    if (!event) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }
    const sessions = event.sessions.map((s) => {
      const ticketTypes = s.ticketTypes.map((t) => {
        const total = t.inventory?.quantityTotal ?? t.quantityTotal;
        const sold = t.inventory?.quantitySold ?? 0;
        const held = t.inventory?.quantityHeld ?? 0;
        return {
          id: t.id,
          name: t.name,
          priceMinor: t.priceMinor,
          currency: t.currency,
          status: t.status,
          salesEndAt: t.salesEndAt?.toISOString() ?? null,
          total,
          sold,
          held,
          available: Math.max(0, total - sold - held),
        };
      });
      const sum = (k: 'total' | 'sold' | 'held' | 'available') =>
        ticketTypes.reduce((n, t) => n + t[k], 0);
      return {
        id: s.id,
        startsAt: s.startsAt.toISOString(),
        endsAt: s.endsAt?.toISOString() ?? null,
        status: s.status,
        timeZone: showTimezone(s.screen, event.venue),
        confirmedBookings: s._count.bookings,
        ticketTypes,
        totals: {
          total: sum('total'),
          sold: sum('sold'),
          held: sum('held'),
          available: sum('available'),
        },
      };
    });
    const live = sessions.filter((s) => s.status !== SessionStatus.CANCELLED);
    return {
      eventId: event.id,
      isFree: event.isFree,
      sessions,
      totals: {
        total: live.reduce((n, s) => n + s.totals.total, 0),
        sold: live.reduce((n, s) => n + s.totals.sold, 0),
        held: live.reduce((n, s) => n + s.totals.held, 0),
        available: live.reduce((n, s) => n + s.totals.available, 0),
        confirmedBookings: sessions.reduce((n, s) => n + s.confirmedBookings, 0),
      },
      sellability: await this.sellabilityService.check(event.id),
    };
  }

  /**
   * Every session in a UTC day window, across organizers, for the admin calendar.
   *
   * One more than the cap is read so the response can say it is truncated without a second
   * count query. Ordered by start so a truncated window drops the END of the window, which is
   * the part the operator is least likely to be looking at, rather than a random subset.
   */
  async adminCalendar(q: AdminCalendarQuery) {
    const rows = (await this.prisma.eventSession.findMany({
      where: adminCalendarWhere(q) as Prisma.EventSessionWhereInput,
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      take: CALENDAR_LIMIT + 1,
      select: ADMIN_CALENDAR_SELECT,
    })) as unknown as AdminCalendarDbRow[];
    const truncated = rows.length > CALENDAR_LIMIT;
    return {
      data: rows.slice(0, CALENDAR_LIMIT).map(adminCalendarRow),
      meta: { from: q.from, to: q.to, limit: CALENDAR_LIMIT, truncated },
    };
  }

  /** The organizer's view of where their event stands with review. */
  async organizerReviewStatus(user: RequestUser, id: string, locale?: string) {
    await this.loadOwnedEvent(user, id);
    const state = await this.moderation.reviewState(id, locale);
    if (!state)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    // Who on the platform team decided is not the organizer's business; what they said is.
    return {
      ...state,
      lastDecision: state.lastDecision ? { ...state.lastDecision, by: null } : null,
    };
  }

  /** The reviewer's view: see EventModerationService.reviewState. */
  async adminReviewState(id: string) {
    const state = await this.moderation.reviewState(id, 'en');
    if (!state)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    return state;
  }

  async review(admin: RequestUser, id: string, input: ReviewDecisionInput) {
    const approve = input.decision === 'APPROVE';
    /*
      One transaction, holding the event row, so the decision is about exactly the version the
      reviewer saw:
        - two decisions cannot both pass the "under review" check (a double click approves once
          and notifies once);
        - the version is read, compared with the revision the console showed, and recorded in
          the approval row, with no edit able to land in between and go on sale unreviewed
          (`update` is conditional on the status it saw, so an edit waiting on this lock is
          refused once the event is published).
    */
    const { event, updated } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${id} FOR UPDATE`;
      const event = await tx.event.findUnique({ where: { id } });
      if (!event)
        throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
      if (event.status !== EventStatus.UNDER_REVIEW) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          `Only events under review can be decided (current: ${event.status}).`,
          HttpStatus.CONFLICT,
        );
      }
      const current = await this.moderation.current(id, tx);
      if (input.revision && current && input.revision !== current.revision) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'The organizer changed this event while you were reviewing it. Reload the page to see the latest changes before you decide.',
          HttpStatus.CONFLICT,
          { reason: 'STALE_REVISION', revision: current.revision },
        );
      }
      const updated = await tx.event.update({
        where: { id },
        data: {
          status: approve ? EventStatus.PUBLISHED : EventStatus.DRAFT,
          publishedAt: approve ? new Date() : null,
          reviewedByUserId: admin.id,
          reviewNote: input.note,
        },
      });
      await this.audit.recordInTransaction(tx, {
        actorUserId: admin.id,
        organizationId: event.organizationId,
        action: approve ? 'EVENT_APPROVED' : 'EVENT_REJECTED',
        entityType: 'Event',
        entityId: id,
        metadata: {
          note: input.note,
          // What was approved, in full; what was turned down, by revision.
          ...(current
            ? approve
              ? this.moderation.approvalMetadata(current.version)
              : { revision: current.revision }
            : {}),
        },
      });
      return { event, updated };
    });

    /*
      And tell the organizer the outcome. A rejection carries the reviewer's note, because
      "not approved" on its own gives them nothing to change and turns into a support
      ticket asking what to fix.
    */
    await this.audience.notifyOrganizationOwners(
      event.organizationId,
      approve ? NotificationType.EVENT_APPROVED : NotificationType.EVENT_REJECTED,
      { eventId: id, eventTitle: updated.title, reason: input.note ?? '' },
    );

    return updated;
  }

  async adminSetStatus(admin: RequestUser, id: string, status: EventStatus, reason?: string) {
    const event = await this.prisma.event.findUnique({ where: { id } });
    if (!event)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    const note = reason?.trim() || null;
    /*
      Not a cancellation. Marking an event CANCELLED here used to stop sales and nothing else: its
      dates stayed on, nobody was refunded and nobody was told. A cancellation refunds every buyer
      in full and records who bears the processing fee, so it has its own action
      (`adminCancelEvent`, POST /admin/events/:id/cancel), with the decision and a reason.
    */
    if (status === EventStatus.CANCELLED) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Cancel an event with the Cancel event action: it refunds the buyers and records who bears the processing fee.',
        HttpStatus.BAD_REQUEST,
      );
    }
    /*
      Who paused it decides who may resume it, so an admin pause is recorded. Moving the event
      anywhere else lifts the marker — and settles any edits made while paused, because an
      admin putting it back on sale has looked at it, which is what review was for.

      The reason is stored on the event as well as in the audit log: the organizer's page shows
      it, and the organizer cannot read the audit log.
    */
    const updated = await this.prisma.event.update({
      where: { id },
      data:
        status === EventStatus.PAUSED
          ? { status, pausedByAdminAt: new Date(), pausedByAdminReason: note }
          : {
              status,
              pausedByAdminAt: null,
              pausedByAdminReason: null,
              needsReviewOnResume: false,
            },
    });
    // An admin putting an event on sale has looked at it: that is an approval of this version.
    const published = status === EventStatus.PUBLISHED ? await this.moderation.current(id) : null;
    await this.audit.record({
      actorUserId: admin.id,
      organizationId: event.organizationId,
      action: 'EVENT_STATUS_CHANGED',
      entityType: 'Event',
      entityId: id,
      // The status it left as well as the one it took, and the admin's reason when given: an
      // entry that says only "PAUSED" cannot answer "why did my event stop selling".
      metadata: {
        status,
        from: event.status,
        ...(note ? { reason: note } : {}),
        ...(published ? this.moderation.approvalMetadata(published.version) : {}),
      },
    });

    /*
      And tell the organizer. A pause by the platform team used to change the status and
      nothing else, so sales stopped and the organizer found out from a buyer. Only a real
      change is announced: pausing an event that was already paused by an admin (a second click,
      a corrected reason) is not news, and nor is "putting back on sale" one that was not paused
      by us. Sent after the write, through the owners fan-out, which never throws.
    */
    const pausedNow = status === EventStatus.PAUSED;
    const wasAdminPaused = event.status === EventStatus.PAUSED && event.pausedByAdminAt !== null;
    const resumedNow = wasAdminPaused && status === EventStatus.PUBLISHED;
    if ((pausedNow && !wasAdminPaused) || resumedNow) {
      await this.audience.notifyOrganizationOwners(
        event.organizationId,
        pausedNow
          ? NotificationType.EVENT_PAUSED_BY_ADMIN
          : NotificationType.EVENT_RESUMED_BY_ADMIN,
        { eventId: id, eventTitle: updated.title, reason: pausedNow ? (note ?? '') : '' },
      );
    }
    return updated;
  }

  /**
   * Retires what is over: sessions that have ended, then events whose last one has.
   *
   * Invoked by the worker so the catalogue and reporting reflect reality without manual
   * intervention.
   *
   * ── WHY THE SESSIONS ARE DONE HERE TOO ─────────────────────────────────────────────
   * They were not, and nothing else did it either, so a show that finished last month still
   * said SCHEDULED for ever. An organizer opening a COMPLETED event found its one session
   * marked SCHEDULED underneath — the page contradicting itself about the same show, which
   * is how a console stops being believed.
   *
   * It is not only cosmetic. Two places on the booking path carry comments explaining that
   * "nothing marks a session COMPLETED", and compensate by checking the clock instead. Those
   * checks stay, because a session is unsellable the moment it STARTS while it is only over
   * once it ENDS — but they are no longer the only thing standing between a stale page and a
   * ticket to last Tuesday.
   *
   * Sessions are retired independently of their event, which matters for the multi-date runs
   * theatres and cinemas exist to sell: the dates that have been and gone read COMPLETED
   * while the run itself is still PUBLISHED and still selling the rest.
   */
  async completePastEvents(): Promise<number> {
    const now = new Date();

    /*
      `endsAt`, not `startsAt`: a show is over when it is over. Marking it at the start would
      retire a session while the audience is still inside it and the gate is still scanning
      tickets against it.

      CANCELLED is left alone — it is a different outcome and a permanent one, and rewriting
      it to COMPLETED would erase the reason a refund was owed.
    */
    await this.prisma.eventSession.updateMany({
      where: {
        status: { in: [SessionStatus.SCHEDULED, SessionStatus.PAUSED] },
        endsAt: { lt: now },
      },
      data: { status: SessionStatus.COMPLETED },
    });

    const live: EventStatus[] = [EventStatus.PUBLISHED, EventStatus.PAUSED, EventStatus.SOLD_OUT];
    const candidates = await this.prisma.event.findMany({
      where: { status: { in: live } },
      select: {
        id: true,
        status: true,
        organizationId: true,
        sessions: { select: { endsAt: true }, orderBy: { endsAt: 'desc' }, take: 1 },
      },
    });
    const finished = candidates.filter((e) => e.sessions[0] && e.sessions[0].endsAt < now);
    if (finished.length === 0) return 0;
    await this.prisma.event.updateMany({
      where: { id: { in: finished.map((e) => e.id) } },
      data: { status: EventStatus.COMPLETED },
    });
    /*
      The last step of an event's life, written by the system (no actor). Without it a
      timeline stopped at "Approved" and the event was simply COMPLETED with no say when.
    */
    for (const e of finished) {
      await this.audit.record({
        actorUserId: null,
        organizationId: e.organizationId ?? null,
        action: 'EVENT_COMPLETED',
        entityType: 'Event',
        entityId: e.id,
        metadata: { from: e.status, reason: 'LAST_SESSION_ENDED' },
      });
    }
    return finished.length;
  }
}

/** The decision an already-cancelled event recorded, or none (cancelled before decisions existed). */
function recordedDecision(event: {
  cancellationResponsibility: CancellationDecision['responsibility'];
  cancellationCostBearer: CancellationDecision['costBearer'];
  cancellationReason: string | null;
  cancelledByUserId: string | null;
}): CancellationDecision {
  if (!event.cancellationResponsibility) return UNDECIDED_DECISION;
  return {
    responsibility: event.cancellationResponsibility,
    costBearer: event.cancellationCostBearer,
    reason: event.cancellationReason,
    actorUserId: event.cancelledByUserId,
  };
}
