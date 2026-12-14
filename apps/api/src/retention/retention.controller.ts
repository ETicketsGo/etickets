import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { CurrentUser, Public, RequiresAdmin, Roles, type RequestUser } from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { resolveRange } from '../analytics/business-reports.service';
import { EventFeedbackService } from './event-feedback.service';
import { PlatformFeedbackService } from './platform-feedback.service';
import { RetentionReportService } from './retention-report.service';

const idParam = new ZodValidationPipe(z.string().trim().min(1).max(64));
const tokenParam = new ZodValidationPipe(z.string().trim().min(1).max(1024));

const rateSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional(),
});

const platformFeedbackSchema = z
  .object({
    score: z.number().int().min(0).max(10).nullable().optional(),
    comment: z.string().trim().max(2000).optional(),
    dismissed: z.boolean().optional(),
  })
  .strict();

const rangeQuery = z.object({
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
});

/**
 * The rating link in a "How was it?" email. No sign-in: the signed one-time link is the
 * authority. GET shows what is being rated and changes nothing (mail scanners open links);
 * POST records the rating.
 */
@ApiTags('public')
@Controller('public/event-feedback')
export class PublicEventFeedbackController {
  constructor(private readonly feedback: EventFeedbackService) {}

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get(':token')
  @ApiOperation({ summary: 'What this rating link is for. Changes nothing.' })
  preview(@Param('token', tokenParam) token: string) {
    return this.feedback.preview(token);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':token')
  @HttpCode(200)
  @ApiOperation({ summary: 'Rate the event 1-5, with an optional comment. Once per link.' })
  submit(
    @Param('token', tokenParam) token: string,
    @Body(new ZodValidationPipe(rateSchema)) body: z.infer<typeof rateSchema>,
  ) {
    return this.feedback.submit(token, body);
  }
}

/** An event's ratings for its organizer: figures and comments without the author's name. Owners and managers. */
@ApiTags('organizations')
@ApiBearerAuth()
@Controller()
export class OrganizerEventFeedbackController {
  constructor(private readonly feedback: EventFeedbackService) {}

  @Get('events/:id/feedback')
  @ApiOperation({ summary: 'Average, 1-5 spread, count and comments (no author) for one event.' })
  forEvent(@CurrentUser() user: RequestUser, @Param('id', idParam) id: string) {
    return this.feedback.forOrganizer(user, id);
  }

  @Get('organizations/:id/feedback/events')
  @ApiOperation({ summary: 'Average rating and count per event, for the events list.' })
  summary(@CurrentUser() user: RequestUser, @Param('id', idParam) id: string) {
    return this.feedback.summaryForOrganization(user, id);
  }
}

/** "How is ETicketsGo working for you?" in the organizer console. Any team member. */
@ApiTags('organizations')
@ApiBearerAuth()
@Controller('organizations/:id/platform-feedback')
export class OrganizerPlatformFeedbackController {
  constructor(private readonly feedback: PlatformFeedbackService) {}

  @Get('prompt')
  @ApiOperation({ summary: 'Whether to show the platform feedback card now.' })
  prompt(@CurrentUser() user: RequestUser, @Param('id', idParam) id: string) {
    return this.feedback.prompt(user, id);
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'Answer (0-10 and a comment) or dismiss the platform feedback card.' })
  submit(
    @CurrentUser() user: RequestUser,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(platformFeedbackSchema))
    body: z.infer<typeof platformFeedbackSchema>,
  ) {
    return this.feedback.submit(user, id, body);
  }
}

/** The admin Retention report and organizers' platform feedback. Read only, aggregates. */
@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.ORGANIZER_READ)
@Controller('admin/retention')
export class AdminRetentionController {
  constructor(
    private readonly report: RetentionReportService,
    private readonly platform: PlatformFeedbackService,
  ) {}

  @Get('report')
  @ApiOperation({ summary: 'Repeat buyers, returning organizers, feedback requests, ratings.' })
  retention(@Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>) {
    return this.report.report(resolveRange(q.from, q.to));
  }

  @Get('platform-feedback')
  @ApiOperation({ summary: 'Organizer answers to "How is ETicketsGo working for you?".' })
  platformFeedback(@Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>) {
    return this.platform.adminList(resolveRange(q.from, q.to));
  }
}
