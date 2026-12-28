import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';
import {
  AdminPermission,
  EventStatus,
  Role,
  isEventImageVariantName,
} from '@eticketsgo/shared-types';
import {
  createEventSchema,
  createSessionSchema,
  createTicketTypeSchema,
  eventAvailabilitySchema,
  eventSalesWindowSchema,
  type EventAvailabilityInput,
  type EventSalesWindowInput,
  updateSessionSeatingSchema,
  updateSessionStandingSpaceSchema,
  updateTicketTypeSchema,
  paginationSchema,
  reviewDecisionSchema,
  cancelShowSchema,
  type CancelShowInput,
  type CreateSessionInput,
  type CreateTicketTypeInput,
  type UpdateSessionSeatingInput,
  type UpdateSessionStandingSpaceInput,
  type UpdateTicketTypeInput,
  type ReviewDecisionInput,
} from '@eticketsgo/validation';
import { EventsService } from './events.service';
import { EventHistoryService } from './event-history.service';
import { TestEventToolsService } from './test-event-tools.service';
import { PublicEventsService } from './public-events.service';
import {
  EventImageService,
  type ServedEventImage,
  type UploadedImageFile,
} from './event-image.service';
import { EVENT_IMAGE_MAX_BYTES, EVENT_IMAGE_MAX_COUNT, eventImageVersion } from './event-image';
import {
  RequiresAdmin,
  RequiresRecentMfa,
  CurrentUser,
  Public,
  Roles,
  type RequestUser,
} from '../common/decorators';
import {
  adminCancelEventSchema,
  resolveRemainingDateSchema,
  type ResolveRemainingDateInput,
  type AdminCancelEventInput,
} from '../refunds/cancellation-responsibility';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { idField } from '../admin/list-filters';
import {
  adminEventCountsQuerySchema,
  adminEventListQuerySchema,
  type AdminEventFilters,
  type AdminEventListQuery,
} from './admin-event-list';
import { adminCalendarQuerySchema, type AdminCalendarQuery } from './admin-event-calendar';
import { requestKey } from './request-key';

const createEventBody = createEventSchema.extend({ organizationId: z.string().cuid() });
const updateEventBody = createEventSchema.partial();
const reorderImagesBody = z.object({
  imageIds: z.array(z.string().min(1).max(64)).min(1).max(EVENT_IMAGE_MAX_COUNT),
});
const focalPointBody = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
});

/**
 * A stored event image as the HTTP response.
 *
 * Served with `Cross-Origin-Resource-Policy: cross-origin` because the storefront, console and
 * app are other origins, and helmet's default `same-origin` would block every `<img>`. A
 * locked-down CSP and `nosniff` mean the bytes can only ever be rendered as an image. The URL
 * carries a version from the bytes' hash, so a matching `v` is cached forever and anything
 * else — an old link, a hand-typed URL — only briefly.
 */
export function sendEventImage(
  res: Response,
  image: ServedEventImage | null,
  version: string | undefined,
  ifNoneMatch: string | undefined,
): void {
  if (!image) {
    res.status(404).json({ code: 'NOT_FOUND', message: 'This event has no image.' });
    return;
  }
  // A copy names its own version (its crop depends on the focal point as well as the bytes).
  const current = image.version ?? eventImageVersion(image.sha256);
  /*
    Once the object is on a CDN, stop proxying it.

    301 rather than 302: the content hash is in the URL on both sides, so this address will
    always answer with this image, and a permanent redirect lets a browser skip the round trip
    entirely next time. The link a customer already has in an email keeps working either way,
    which is why the old URL is redirected rather than retired.
  */
  /*
    The redirect needs the cross-origin policy too, and that is not obvious.

    `Cross-Origin-Resource-Policy` is checked against EVERY response in the chain, not just the
    one carrying the bytes. This branch set only `Cache-Control`, so helmet's default
    `same-origin` went out on the 301 - and the browser refused the image before it ever
    followed the redirect to the bucket. The object was in R2, the bucket was public, curl
    fetched it happily, and every `<img>` on the storefront was broken.

    `curl` does not enforce CORP, which is why this survived an end-to-end check that looked
    thorough. Only a browser shows it.
  */
  if (image.redirectTo) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.redirect(301, image.redirectTo);
    return;
  }
  const etag = `"${current}"`;
  res.setHeader('ETag', etag);
  res.setHeader(
    'Cache-Control',
    version === current ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
  );
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (ifNoneMatch === etag) {
    res.status(304).end();
    return;
  }
  // Reached only when there is no CDN address, so the bytes are always present here: the
  // resolver returns null rather than a row with neither.
  const bytes = Buffer.from(image.bytes ?? new Uint8Array());
  res.setHeader('Content-Type', image.contentType);
  res.setHeader('Content-Length', String(bytes.length));
  res.status(200).end(bytes);
}

@ApiTags('events')
@ApiBearerAuth()
@Controller('events')
export class EventsController {
  constructor(
    private readonly events: EventsService,
    private readonly images: EventImageService,
  ) {}

  /*
    An optional `Idempotency-Key` makes a repeat of the same create answer with the event the
    first one made; see EventsService.create.
  */
  @Post()
  @ApiOperation({ summary: 'Create an event (draft).' })
  create(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(createEventBody)) body: z.infer<typeof createEventBody>,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const { organizationId, ...event } = body;
    return this.events.create(user, organizationId, event, requestKey(idempotencyKey));
  }

  @Get()
  @ApiOperation({ summary: 'List an organization’s events.' })
  list(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(z.object({ organizationId: z.string().cuid() })))
    q: { organizationId: string },
  ) {
    return this.events.listForOrg(user, q.organizationId);
  }

  /*
    Declared before `@Get(':id')` on purpose. Nest matches routes in declaration order, so
    the reverse would make 'seating-rooms' arrive as an event id and 404.
  */
  @Get('seating-rooms')
  @ApiOperation({
    summary: 'Rooms an event can be seated in — this org’s rooms with a published seat map.',
  })
  seatingRooms(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(z.object({ organizationId: z.string().cuid() })))
    q: { organizationId: string },
  ) {
    return this.events.listSeatingRooms(user, q.organizationId);
  }

  /*
    Declared before `@Get(':id')` for the same reason as 'seating-rooms'.
  */
  @Get('tax-classification')
  @ApiOperation({
    summary: 'Whether an event at this venue needs a tax classification, and which have a rate.',
  })
  taxClassification(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(z.object({ venueId: z.string().cuid() })))
    q: { venueId: string },
  ) {
    return this.events.taxClassificationFor(user, q.venueId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get an event with sessions and ticket types.' })
  get(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.getForOrg(user, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update an editable event.' })
  update(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateEventBody)) body: z.infer<typeof updateEventBody>,
  ) {
    return this.events.update(user, id, body);
  }

  @Patch(':id/availability-display')
  @ApiOperation({
    summary:
      'Choose whether the event page says "Only N left" and/or "Filling fast", and the thresholds. Allowed while the event is on sale.',
  })
  setAvailabilityDisplay(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(eventAvailabilitySchema)) body: EventAvailabilityInput,
  ) {
    return this.events.setAvailabilityDisplay(user, id, body);
  }

  @Patch(':id/sales-window')
  @ApiOperation({
    summary:
      'Keep selling after a session starts (or not), and how many minutes before the end to stop. Allowed while the event is on sale.',
  })
  setSalesWindow(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(eventSalesWindowSchema)) body: EventSalesWindowInput,
  ) {
    return this.events.setSalesWindow(user, id, body);
  }

  /*
    "Delete" removes only a draft nobody else has seen. An event a reviewer has seen (submitted,
    approved, published) is archived instead, with the reason given here, and the platform team
    is told. `outcome` says which happened. The body is optional so an older console still works.
  */
  /*
    Platform staff deleting or archiving from the admin console also need a fresh second factor,
    the event's exact name and a reason (see EventsService.remove). The step-up applies to staff
    sessions only (MfaGuard), so an organizer deleting their own draft is not asked for a code.
  */
  @Delete(':id')
  @RequiresRecentMfa()
  @ApiOperation({
    summary:
      'Delete a never-submitted draft with no bookings, or archive an event a reviewer has seen (outcome DELETED or ARCHIVED).',
  })
  remove(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z
          .object({
            reason: z.string().trim().max(500).optional(),
            confirmTitle: z.string().max(300).optional(),
          })
          .optional()
          .default({}),
      ),
    )
    body: { reason?: string; confirmTitle?: string },
  ) {
    return this.events.remove(user, id, body?.reason, body?.confirmTitle);
  }

  /*
    The event's images. One file per request, multipart, added after the existing ones. The
    size cap is enforced where multer reads the stream, so an oversized upload is refused with
    413 before it is buffered in full. Allowed while the event is live; see EventImageService.
  */
  @Post(':id/images')
  @ApiOperation({
    summary:
      'Add an image to the event (JPG, PNG or WebP, max 2 MB, up to 10). First is the cover.',
  })
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: EVENT_IMAGE_MAX_BYTES, files: 1 } }),
  )
  addImage(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @UploadedFile() file?: UploadedImageFile,
    // One per picked file: a retried upload answers with the gallery instead of a second copy.
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.images.add(user, id, file, requestKey(idempotencyKey));
  }

  @Put(':id/images/order')
  @ApiOperation({ summary: 'Put every event image in order; the first becomes the cover.' })
  reorderImages(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(reorderImagesBody)) body: z.infer<typeof reorderImagesBody>,
  ) {
    return this.images.reorder(user, id, body.imageIds);
  }

  /*
    The part of the picture every crop keeps in view. Cuts the image's copies again, so the
    response carries their new URLs.
  */
  @Put(':id/images/:imageId/focal-point')
  @ApiOperation({ summary: 'Set where crops of an event image are centred (x, y from 0 to 1).' })
  setImageFocalPoint(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('imageId') imageId: string,
    @Body(new ZodValidationPipe(focalPointBody)) body: z.infer<typeof focalPointBody>,
  ) {
    return this.images.setFocalPoint(user, id, imageId, body);
  }

  @Delete(':id/images/:imageId')
  @ApiOperation({ summary: 'Remove one image from the event.' })
  removeImage(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('imageId') imageId: string,
  ) {
    return this.images.remove(user, id, imageId);
  }

  @Post(':id/sessions')
  @ApiOperation({ summary: 'Add a session to an event.' })
  addSession(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(createSessionSchema)) body: CreateSessionInput,
  ) {
    return this.events.addSession(user, id, body);
  }

  @Patch('sessions/:sessionId/seating')
  @ApiOperation({
    summary: 'Change, add or remove a session’s room. Refused once anything is sold or held.',
  })
  updateSessionSeating(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(updateSessionSeatingSchema)) body: UpdateSessionSeatingInput,
  ) {
    return this.events.updateSessionSeating(user, sessionId, body.screenId, body.seatMapId);
  }

  @Patch('sessions/:sessionId/standing-space')
  @ApiOperation({
    summary:
      'Put a general-admission session in a standing space (its capacity caps the tickets on sale), or take it out.',
  })
  updateSessionStandingSpace(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(updateSessionStandingSpaceSchema))
    body: UpdateSessionStandingSpaceInput,
  ) {
    return this.events.setStandingSpace(user, sessionId, body.standingSpaceId);
  }

  @Post('ticket-types')
  @ApiOperation({ summary: 'Add a ticket type to a session.' })
  addTicketType(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(createTicketTypeSchema)) body: CreateTicketTypeInput,
  ) {
    return this.events.addTicketType(user, body);
  }

  @Patch('ticket-types/:id')
  @ApiOperation({ summary: 'Edit a ticket type (price locked after sale; quantity only rises).' })
  updateTicketType(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateTicketTypeSchema)) body: UpdateTicketTypeInput,
  ) {
    return this.events.updateTicketType(user, id, body);
  }

  @Delete('ticket-types/:id')
  @ApiOperation({ summary: 'Delete a ticket type with no sales/holds.' })
  deleteTicketType(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.deleteTicketType(user, id);
  }

  @Get(':id/orders')
  @ApiOperation({ summary: 'List bookings (orders) for an event.' })
  orders(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Query(
      new ZodValidationPipe(
        paginationSchema.extend({
          status: z.string().optional(),
          q: z.string().optional(),
          hideExpired: z.enum(['true', 'false']).optional(),
        }),
      ),
    )
    q: {
      page: number;
      pageSize: number;
      status?: string;
      q?: string;
      hideExpired?: 'true' | 'false';
    },
  ) {
    return this.events.orders(user, id, { ...q, hideExpired: q.hideExpired === 'true' });
  }

  /**
   * Whether a customer could actually complete a purchase for this event.
   *
   * Read-only, and available at any point in an event's life rather than only at publish.
   * A blocker can appear on a LIVE event -- a price edited above a ceiling, a seat map
   * replaced -- and an organizer needs to be able to ask the question then too, not only
   * once at the moment they submit.
   */
  @Get(':id/sellability')
  @ApiOperation({ summary: 'Blockers and warnings a customer would hit at checkout.' })
  async sellability(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.sellability(user, id);
  }

  /**
   * Where the event stands with review: what kind of review it is in, what changed since it was
   * last approved, what would need review if resumed now, and the last decision with the
   * reviewer's note. Labels and values come formatted in `locale` (en or fr-CA).
   */
  @Get(':id/review-status')
  @ApiOperation({ summary: 'Review status and changes awaiting approval (organizer).' })
  reviewStatus(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Query('locale') locale?: string,
  ) {
    return this.events.organizerReviewStatus(user, id, locale);
  }

  @Post(':id/submit')
  @ApiOperation({ summary: 'Submit an event for admin review.' })
  submit(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.submitForReview(user, id);
  }

  @Post(':id/duplicate')
  @ApiOperation({
    summary: 'Duplicate an event (settings + sessions + ticket types) as a new draft.',
  })
  duplicate(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.duplicate(user, id);
  }

  @Get(':id/promotion')
  @ApiOperation({ summary: 'Marketing assets for an event: public URL and QR code.' })
  promotion(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.promotion(user, id);
  }

  @Post(':id/pause')
  @ApiOperation({ summary: 'Pause a published event.' })
  pause(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.setPaused(user, id, true);
  }

  @Post(':id/resume')
  @ApiOperation({ summary: 'Resume a paused event.' })
  resume(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.setPaused(user, id, false);
  }

  /*
    What cancelling would do, in counts and totals per currency, read before confirming.
    Changes nothing. Owner only, in the service, like the cancellation itself.
  */
  @Get(':id/cancel-preview')
  @ApiOperation({ summary: 'What cancelling this event would refund and what cash is owed.' })
  cancelPreview(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.events.cancelPreview(user, id);
  }

  /*
    Cancel the whole event: every date still to come is cancelled through the show
    cancellation, which opens the refunds and tells the buyers. Owner only, in the service.
  */
  @Post(':id/cancel')
  @ApiOperation({ summary: 'Cancel an event: stop sales, cancel its dates, refund its buyers.' })
  cancel(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(cancelShowSchema)) body: CancelShowInput,
  ) {
    return this.events.cancelEvent(user, id, body.reason);
  }
}

@ApiTags('public')
@Controller('public/events')
export class PublicEventsController {
  constructor(
    private readonly publicEvents: PublicEventsService,
    private readonly images: EventImageService,
  ) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Browse and search published events.' })
  list(
    @Query(
      new ZodValidationPipe(
        paginationSchema.extend({
          q: z.string().optional(),
          city: z.string().optional(),
          /**
           * Specific events, by id — for a client holding a list of them, such as the
           * "Continue exploring" rail built from what the customer has looked at.
           *
           * Every other rule below still applies, and that is the entire point: an event
           * that has finished, been cancelled or been unpublished simply does not come
           * back, so a caller cannot use this to resurrect something the catalogue has
           * dropped. Capped at 50, the size of the saved list a browser keeps: a shortlist,
           * never a bulk export.
           */
          ids: z
            .union([z.string(), z.array(z.string())])
            .transform((v) => (Array.isArray(v) ? v : v.split(',')))
            .pipe(z.array(z.string().trim().min(1).max(40)).max(50))
            .optional(),
          // Either spelling — `IN` or `India`. Ignored when a city is given.
          country: z.string().trim().min(2).max(60).optional(),
          // The country OF the chosen city, and its state: two places can share a name.
          cityCountry: z.string().trim().min(2).max(60).optional(),
          region: z.string().trim().max(80).optional(),
          // With `country`: everything in the country EXCEPT this city. "More in India" under
          // the selected city's own events, without a busy city crowding the page's quota.
          excludeCity: z.string().trim().min(1).max(80).optional(),
          category: z.string().optional(),
          dateFrom: z.coerce.date().optional(),
          dateTo: z.coerce.date().optional(),
          // A query string carries text, so this stays a string here and is compared
          // below. Coercing it would make `?freeOnly=false` mean true, `'false'` being a
          // perfectly truthy string.
          freeOnly: z.enum(['true', 'false']).optional(),
          // Only events featured right now (the home "Featured" rail). Same text-not-boolean rule.
          featured: z.enum(['true', 'false']).optional(),
        }),
      ),
    )
    q: {
      page: number;
      pageSize: number;
      q?: string;
      city?: string;
      ids?: string[];
      country?: string;
      cityCountry?: string;
      region?: string;
      excludeCity?: string;
      category?: string;
      dateFrom?: Date;
      dateTo?: Date;
      freeOnly?: 'true' | 'false';
      featured?: 'true' | 'false';
    },
  ) {
    return this.publicEvents.list({
      ...q,
      freeOnly: q.freeOnly === 'true',
      featured: q.featured === 'true',
    });
  }

  @Public()
  @Get(':slug')
  @ApiOperation({ summary: 'Get a published event by slug.' })
  getBySlug(@Param('slug') slug: string) {
    return this.publicEvents.getBySlug(slug);
  }

  /**
   * An event's image, for any page that shows the event.
   *
   * Not throttled: a browse page asks for one per card, and the global per-IP limit exists for
   * requests that cost work, not for an immutable image a browser caches after the first load.
   *
   * Served with `Cross-Origin-Resource-Policy: cross-origin` because the storefront, console
   * and app are other origins, and helmet's default `same-origin` would block every `<img>`.
   * A locked-down CSP and `nosniff` mean the bytes can only ever be rendered as an image.
   */
  @Public()
  @SkipThrottle()
  @Get(':id/image')
  @ApiOperation({ summary: 'An event’s cover image (kept for links from before galleries).' })
  async image(
    @Param('id') id: string,
    @Query('v') version: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    sendEventImage(res, await this.images.readCover(id), version, ifNoneMatch);
  }

  /** One of an event's images. Not throttled, for the same reason as the cover above. */
  @Public()
  @SkipThrottle()
  @Get(':id/images/:imageId')
  @ApiOperation({ summary: 'One of an event’s images.' })
  async galleryImage(
    @Param('id') id: string,
    @Param('imageId') imageId: string,
    @Query('v') version: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    sendEventImage(res, await this.images.read(id, imageId), version, ifNoneMatch);
  }

  /**
   * One web-ready copy of an event image: `card`, `banner`, `thumb` or `full`, and the smaller
   * `card-sm` and `banner-sm` for a `srcset`. Not throttled, for the same reason as the above.
   *
   * An unknown name is a 404 rather than the original: a typo in a client should be found, not
   * quietly served a 2 MB picture where it asked for a thumbnail.
   */
  @Public()
  @SkipThrottle()
  @Get(':id/images/:imageId/:variant')
  @ApiOperation({ summary: 'A web-ready copy of one of an event’s images.' })
  async imageVariant(
    @Param('id') id: string,
    @Param('imageId') imageId: string,
    @Param('variant') variant: string,
    @Query('v') version: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    sendEventImage(
      res,
      isEventImageVariantName(variant) ? await this.images.readVariant(id, imageId, variant) : null,
      version,
      ifNoneMatch,
    );
  }
}

@ApiTags('public')
@Controller('public/categories')
export class PublicCategoriesController {
  constructor(private readonly publicEvents: PublicEventsService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Published-event categories with counts.' })
  list() {
    return this.publicEvents.categoriesWithCounts();
  }
}

@ApiTags('public')
@Controller('public/organizers')
export class PublicOrganizersController {
  constructor(private readonly publicEvents: PublicEventsService) {}

  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Public organizer profile with published events.' })
  organizer(@Param('id') id: string) {
    return this.publicEvents.organizer(id);
  }
}

/*
  The test-event tool's bodies. The reason's minimum length is the service's to enforce (one
  message, the same for every caller); here only the shape and an upper bound.
*/
const TEST_MARK_BODY = z.object({
  marked: z.boolean(),
  reason: z.string().max(500).default(''),
});
const TEST_ACTION_BODY = z.object({
  confirmTitle: z.string().max(300).default(''),
  reason: z.string().max(500).default(''),
});

@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.EVENT_REVIEW)
@Controller('admin/events')
export class AdminEventsController {
  constructor(
    private readonly events: EventsService,
    private readonly history: EventHistoryService,
    private readonly testTools: TestEventToolsService,
  ) {}

  /*
    Search (title, organizer, city - in the DATABASE), status, market, organizer, city, a UTC
    day window on the shows, the grouped scope, an order and a page. See `admin-event-list.ts`
    for what each one means and why they are one SQL `WHERE`.
  */
  @Get()
  @ApiOperation({ summary: 'List events for moderation (admin).' })
  list(@Query(new ZodValidationPipe(adminEventListQuerySchema)) q: AdminEventListQuery) {
    return this.events.adminList(q);
  }

  /*
    Static paths, declared before every `:id` route on this controller so neither word can be
    read as an event id. Same class, so the same guard: EVENT_REVIEW, admins only.
  */
  @Get('status-counts')
  @ApiOperation({ summary: 'How many events match in each status, under the other filters.' })
  statusCounts(@Query(new ZodValidationPipe(adminEventCountsQuerySchema)) q: AdminEventFilters) {
    return this.events.adminStatusCounts(q);
  }

  @Get('organizers')
  @ApiOperation({ summary: 'Organizers with events, by name, for the event list filter.' })
  organizers(
    @Query(
      new ZodValidationPipe(z.object({ q: z.string().trim().max(100).optional(), id: idField })),
    )
    q: {
      q?: string;
      id?: string;
    },
  ) {
    return this.events.adminOrganizerLookup(q);
  }

  /*
    Before any `:id` route on this controller, so "calendar" can never be read as an id. Same
    class, so the same guard: EVENT_REVIEW, admins only. See `admin-event-calendar.ts` for why the
    event list could not answer this.
  */
  @Get('calendar')
  @ApiOperation({ summary: 'Sessions across every organizer in a UTC day window (admin).' })
  calendar(@Query(new ZodValidationPipe(adminCalendarQuerySchema)) q: AdminCalendarQuery) {
    return this.events.adminCalendar(q);
  }

  /** Stock per tier and whether a buyer could buy now. Counts only, no money. */
  @Get(':id/overview')
  @ApiOperation({ summary: 'Ticket stock and sellability for one event (admin).' })
  overview(@Param('id') id: string) {
    return this.events.adminOverview(id);
  }

  /**
   * The event's whole life, oldest first: its own audit rows and its dates', with who acted in
   * what role. Answers for an archived or deleted event too (`event` is null once it is gone).
   * Needs the audit log's capability on top of the class's EVENT_REVIEW.
   */
  @Get(':id/history')
  @RequiresAdmin(AdminPermission.EVENT_REVIEW, AdminPermission.AUDIT_READ)
  @ApiOperation({ summary: "An event's lifecycle history from the audit log (admin)." })
  eventHistory(@Param('id') id: string) {
    return this.history.history(id);
  }

  /*
    ── TEST EVENTS (SUPER ADMIN ONLY) ─────────────────────────────────────────────────
    Flag an event as a test, read what still points at it, archive it or delete it for good.
    SUPER_ADMIN on top of the class's EVENT_REVIEW; the three writes also need a fresh second
    factor (the console's step-up dialog opens by itself). See test-event-tools.service.ts.
  */
  @Get(':id/test-tools')
  @Roles(Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'What still refers to an event, and whether it can be deleted.' })
  testEventReport(@Param('id') id: string) {
    return this.testTools.report(id);
  }

  @Post(':id/test-mark')
  @Roles(Role.SUPER_ADMIN)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Mark or unmark an event as a test event (super admin).' })
  testEventMark(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(TEST_MARK_BODY)) body: z.infer<typeof TEST_MARK_BODY>,
  ) {
    return this.testTools.setTestMark(admin, id, body.marked, body.reason);
  }

  @Post(':id/test-archive')
  @Roles(Role.SUPER_ADMIN)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Archive a test event: hidden from operations, kept in finance.' })
  testEventArchive(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(TEST_ACTION_BODY)) body: z.infer<typeof TEST_ACTION_BODY>,
  ) {
    return this.testTools.archive(admin, id, body);
  }

  @Post(':id/test-delete')
  @Roles(Role.SUPER_ADMIN)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Permanently delete a test event nothing refers to (super admin).' })
  testEventDelete(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(TEST_ACTION_BODY)) body: z.infer<typeof TEST_ACTION_BODY>,
  ) {
    return this.testTools.permanentlyDelete(admin, id, body);
  }

  /**
   * The "Changes awaiting approval" panel: the version last approved, the one proposed, and
   * every change between them, with the revision the decision must name.
   */
  @Get(':id/changes')
  @ApiOperation({ summary: 'Changes since the last approval, for review (admin).' })
  changes(@Param('id') id: string) {
    return this.events.adminReviewState(id);
  }

  @Post(':id/review')
  @ApiOperation({ summary: 'Approve or reject an event under review (admin).' })
  review(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(reviewDecisionSchema)) body: ReviewDecisionInput,
  ) {
    return this.events.review(admin, id, body);
  }

  @Post(':id/status')
  @ApiOperation({ summary: 'Pause or cancel an event (admin).' })
  setStatus(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          status: z.nativeEnum(EventStatus),
          // Why, in the admin's words. Optional so an older console still works; recorded in the
          // audit log beside the change, where support looks when the organizer asks.
          reason: z.string().trim().max(500).optional(),
        }),
      ),
    )
    body: { status: EventStatus; reason?: string },
  ) {
    return this.events.adminSetStatus(admin, id, body.status, body.reason);
  }

  /*
    Cancel an event as the platform team: every date still to come is cancelled, every buyer gets
    a 100% refund request and is told, and the admin records who bears the payment processing fee
    the provider keeps - (b) the organizer's fault, (c) ETicketsGo's fault, (d) another reason with
    the bearer chosen - with a mandatory reason. It decides money, so a fresh second factor.
  */
  @Post(':id/cancel')
  @RequiresRecentMfa()
  @ApiOperation({
    summary: 'Cancel an event, refund its buyers, decide who bears the fee (admin).',
  })
  cancel(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(adminCancelEventSchema)) body: AdminCancelEventInput,
  ) {
    return this.events.adminCancelEvent(admin, id, body);
  }

  /*
    What cancelling would do, read before the admin confirms: refunds, cash, and the processing
    fees the provider keeps (actual where known, otherwise estimated). Changes nothing.
  */
  @Get(':id/cancel-preview')
  @ApiOperation({ summary: 'What cancelling this event would refund and cost (admin).' })
  cancelPreview(@Param('id') id: string) {
    return this.events.adminCancelPreview(id);
  }

  /*
    The dates of a CANCELLED event that were never cancelled themselves (the old admin route
    cancelled none), past ones included, with their paid bookings and refunds: each waits for an
    admin to say whether it took place. Read-only.
  */
  @Get(':id/remaining-dates')
  @ApiOperation({ summary: 'Dates of a cancelled event still to be decided (admin).' })
  remainingDates(@Param('id') id: string) {
    return this.events.remainingDates(id);
  }

  /*
    One remaining date decided: NOT_HELD cancels it and refunds every buyer 100% with the b/c/d
    decision of who bears the fee; TOOK_PLACE keeps it. Decides money, so a fresh second factor.
  */
  @Post(':id/dates/:sessionId/resolve')
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Decide a remaining date of a cancelled event (admin).' })
  resolveRemainingDate(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(resolveRemainingDateSchema)) body: ResolveRemainingDateInput,
  ) {
    return this.events.resolveRemainingDate(admin, id, sessionId, body);
  }
}
