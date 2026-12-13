import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  bulkScheduleShowsSchema,
  cancelShowSchema,
  copyScheduleSchema,
  rescheduleShowSchema,
  retimeSessionSchema,
  type RetimeSessionInput,
  showSalesActionSchema,
  generateSeatMapSchema,
  scheduleShowSchema,
  updateShowPricingSchema,
  type BulkScheduleShowsInput,
  type CancelShowInput,
  type CopyScheduleInput,
  type RescheduleShowInput,
  type ShowSalesActionInput,
  type GenerateSeatMapInput,
  type ScheduleShowInput,
  type UpdateShowPricingInput,
} from '@eticketsgo/validation';
import { ShowsService } from './shows.service';
import { CurrentUser, Public, type RequestUser } from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';

@ApiTags('shows')
@ApiBearerAuth()
@Controller()
export class ShowsController {
  constructor(private readonly shows: ShowsService) {}

  @Post('screens/:screenId/seatmap')
  @ApiOperation({ summary: 'Generate a seat map for a screen.' })
  generateSeatMap(
    @CurrentUser() user: RequestUser,
    @Param('screenId') screenId: string,
    @Body(new ZodValidationPipe(generateSeatMapSchema)) body: GenerateSeatMapInput,
  ) {
    return this.shows.generateSeatMap(user, screenId, body);
  }

  @Get('screens/:screenId/seatmap')
  @ApiOperation({ summary: 'Get a screen’s seat map.' })
  getSeatMap(@CurrentUser() user: RequestUser, @Param('screenId') screenId: string) {
    return this.shows.getSeatMap(user, screenId);
  }

  @Post('movies/:movieId/shows')
  @ApiOperation({ summary: 'Schedule a movie show (session) on a screen.' })
  scheduleShow(
    @CurrentUser() user: RequestUser,
    @Param('movieId') movieId: string,
    @Body(new ZodValidationPipe(scheduleShowSchema)) body: ScheduleShowInput,
  ) {
    return this.shows.scheduleShow(user, movieId, body);
  }

  /**
   * Schedule a day, a week or a run in one request.
   *
   * Extends the existing scheduling surface rather than introducing a competing one: the
   * single-show POST above stays the simple path, and this is the same operation applied to
   * a grid of times. Defaults to a dry run, so a mistaken call previews rather than creates.
   */
  @Post('movies/:movieId/shows/bulk')
  @ApiOperation({
    summary: 'Preview or create many shows at once (dry run by default).',
  })
  bulkScheduleShows(
    @CurrentUser() user: RequestUser,
    @Param('movieId') movieId: string,
    @Body(new ZodValidationPipe(bulkScheduleShowsSchema)) body: BulkScheduleShowsInput,
  ) {
    return this.shows.bulkScheduleShows(user, movieId, body);
  }

  /**
   * Copy a screen's day onto another date and/or another screen. Dry run by default.
   *
   * One endpoint for both, because they are the same operation: the target screen simply
   * defaults to the source. Splitting them would duplicate every compatibility check.
   */
  @Post('movies/:movieId/shows/copy')
  @ApiOperation({ summary: 'Copy a day’s schedule to another date and/or screen.' })
  copySchedule(
    @CurrentUser() user: RequestUser,
    @Param('movieId') movieId: string,
    @Body(new ZodValidationPipe(copyScheduleSchema)) body: CopyScheduleInput,
  ) {
    return this.shows.copySchedule(user, movieId, body);
  }

  /**
   * Sales control for one show. Separate verbs rather than a generic status PATCH: each has
   * different preconditions, and "set status to CANCELLED" hides that cancelling is a
   * different kind of act from pausing.
   */
  @Post('shows/:sessionId/pause')
  @ApiOperation({ summary: 'Stop selling a show without cancelling it.' })
  pauseSales(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(showSalesActionSchema)) body: ShowSalesActionInput,
  ) {
    return this.shows.pauseSales(user, sessionId, body.reason);
  }

  @Post('shows/:sessionId/reopen')
  @ApiOperation({ summary: 'Put a paused show back on sale.' })
  reopenSales(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(showSalesActionSchema)) body: ShowSalesActionInput,
  ) {
    return this.shows.reopenSales(user, sessionId, body.reason);
  }

  @Get('shows/:sessionId/cancel-preview')
  @ApiOperation({ summary: 'What cancelling a show costs the organizer in payment processing.' })
  cancelPreview(@CurrentUser() user: RequestUser, @Param('sessionId') sessionId: string) {
    return this.shows.cancelPreview(user, sessionId);
  }

  @Post('shows/:sessionId/cancel')
  @ApiOperation({
    summary: 'Cancel a show. Returns bookings that need the refund workflow.',
  })
  cancelShow(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(cancelShowSchema)) body: CancelShowInput,
  ) {
    return this.shows.cancelShow(user, sessionId, body.reason);
  }

  @Get('shows/:sessionId/pricing')
  @ApiOperation({ summary: 'What one show charges per seat category, and what is locked.' })
  showPricing(@CurrentUser() user: RequestUser, @Param('sessionId') sessionId: string) {
    return this.shows.getShowPricing(user, sessionId);
  }

  @Patch('shows/:sessionId/pricing')
  @ApiOperation({
    summary: 'Reprice a future show. All categories in one transaction; sold ones are fixed.',
  })
  updateShowPricing(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(updateShowPricingSchema)) body: UpdateShowPricingInput,
  ) {
    return this.shows.updateShowPricing(user, sessionId, body);
  }

  @Post('shows/:sessionId/reschedule')
  @ApiOperation({ summary: 'Move a future show to a new start time.' })
  rescheduleShow(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(rescheduleShowSchema)) body: RescheduleShowInput,
  ) {
    return this.shows.rescheduleShow(user, sessionId, body);
  }

  @Post('shows/:sessionId/retime')
  @ApiOperation({
    summary: 'Move a future event date (not a film) to a new start and end, before any sale.',
  })
  retimeEventSession(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body(new ZodValidationPipe(retimeSessionSchema)) body: RetimeSessionInput,
  ) {
    return this.shows.retimeEventSession(user, sessionId, body);
  }

  /**
   * A cinema's schedule for one local day — the organizer's landing view.
   *
   * Additive: the per-movie listing below is unchanged. An operator thinks "what is on
   * Screen 2 today", not "where is this film playing", and assembling that client-side from
   * every film would be slow and let the two views disagree.
   */
  @Get('cinemas/:cinemaId/schedule')
  @ApiOperation({
    summary: 'Shows on a cinema’s screens for one local day, or an inclusive local range.',
  })
  cinemaSchedule(
    @CurrentUser() user: RequestUser,
    @Param('cinemaId') cinemaId: string,
    @Query('date') date?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('timezone') timezone?: string,
  ) {
    return this.shows.cinemaSchedule(user, cinemaId, {
      date,
      from,
      to,
      // Absent means "use the cinema's own zone". Substituting a literal here is how a
      // Sydney venue would silently be scheduled on Indian dates.
      timezone,
    });
  }

  @Get('movies/:movieId/shows')
  @ApiOperation({ summary: 'List a movie’s scheduled shows.' })
  listShows(@CurrentUser() user: RequestUser, @Param('movieId') movieId: string) {
    return this.shows.listShows(user, movieId);
  }
}

@ApiTags('public')
@Controller('public/shows')
export class PublicShowsController {
  constructor(private readonly shows: ShowsService) {}

  @Public()
  @Get(':sessionId')
  @ApiOperation({
    summary:
      'Which show this is: the film or event, cinema, screen and start time in the cinema’s zone.',
  })
  summary(@Param('sessionId') sessionId: string) {
    return this.shows.getPublicShowSummary(sessionId);
  }

  @Public()
  @Get(':sessionId/seats')
  @ApiOperation({
    summary:
      'Seat layout for a show. Sectioned venues return an overview; pass ?section= for one block.',
  })
  seats(
    @Param('sessionId') sessionId: string,
    @Query(new ZodValidationPipe(z.object({ section: z.string().trim().min(1).optional() })))
    q: { section?: string },
  ) {
    return this.shows.getPublicSeatLayout(sessionId, q.section);
  }
}
