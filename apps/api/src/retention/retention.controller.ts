import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import {
  CurrentUser,
  Public,
  RequiresAdmin,
  RequiresRecentMfa,
  Roles,
  type RequestUser,
} from '../common/decorators';
import { requestClientIp } from '../common/client-ip';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { resolveRange } from '../analytics/business-reports.service';
import { EventFeedbackService } from './event-feedback.service';
import { PlatformFeedbackService } from './platform-feedback.service';
import { RetentionReportService } from './retention-report.service';
import { ExitFeedbackService } from './exit-feedback.service';
import { AdminMessageService } from './admin-message.service';
import { FeedbackDashboardService } from './feedback-dashboard.service';
import { EVENT_CHANGE_ACTIONS } from './exit-feedback';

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

const eventChangeSchema = z
  .object({
    eventId: z.string().trim().min(1).max(64),
    action: z.enum(EVENT_CHANGE_ACTIONS),
    reason: z.string().trim().max(40).optional(),
    comment: z.string().trim().max(1000).optional(),
  })
  .strict();

/** Plain text. The subject is one line; the body keeps its paragraphs. */
const adminMessageSchema = z
  .object({
    subject: z
      .string()
      .trim()
      .min(1)
      .max(150)
      .refine((v) => !/[\r\n]/.test(v), 'One line only.'),
    body: z.string().trim().min(1).max(5000),
    /** Set when written from an organizer's page: files it under that organizer. */
    organizationId: z.string().trim().min(1).max(64).optional(),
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
    private readonly dashboard: FeedbackDashboardService,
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

  @Get('feedback-dashboard')
  @ApiOperation({
    summary:
      'Ratings, lowest-rated events, NPS, deletion and event-change reasons, support counts, weekly trend.',
  })
  feedbackDashboard(@Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>) {
    return this.dashboard.dashboard(resolveRange(q.from, q.to));
  }
}

/**
 * The optional "why?" questions: whether they are on (any signed-in person: the account page
 * and the organizer's dialogs ask before showing them), and an organizer's answer after
 * cancelling, deleting or pausing an event (owners and managers, checked in the service).
 */
@ApiTags('feedback')
@ApiBearerAuth()
@Controller()
export class ExitFeedbackController {
  constructor(private readonly exit: ExitFeedbackService) {}

  @Get('feedback/exit-options')
  @ApiOperation({ summary: 'Whether the optional leaving / event-change questions are on.' })
  options() {
    return this.exit.options();
  }

  @Post('organizations/:id/event-change-feedback')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Why an event was cancelled, deleted or paused. Optional.' })
  eventChange(
    @CurrentUser() user: RequestUser,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(eventChangeSchema)) body: z.infer<typeof eventChangeSchema>,
  ) {
    return this.exit.recordEventChange(user, id, body);
  }
}

/**
 * Writing to one person, and what the platform has sent them. Each route names its own
 * capability: reading a customer's messages is the support floor (BOOKING_READ), an
 * organizer's is ORGANIZER_READ, and writing is SUPPORT_MANAGE with a fresh second factor.
 */
@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
// The floor for the whole controller; each route below overrides it with its own capability.
@RequiresAdmin(AdminPermission.BOOKING_READ)
@Controller('admin/communications')
export class AdminCommunicationsController {
  constructor(private readonly messages: AdminMessageService) {}

  @Get('users/:id')
  @RequiresAdmin(AdminPermission.BOOKING_READ)
  @ApiOperation({ summary: "One person's messages: type, subject, date, delivery status." })
  forUser(
    @CurrentUser() admin: RequestUser,
    @Param('id', idParam) id: string,
    @Req() req: Request,
  ) {
    return this.messages.historyForUser(admin, id, { ip: requestClientIp(req) });
  }

  @Get('organizations/:id')
  @RequiresAdmin(AdminPermission.ORGANIZER_READ)
  @ApiOperation({ summary: "An organizer team's messages, and who the console can write to." })
  forOrganization(
    @CurrentUser() admin: RequestUser,
    @Param('id', idParam) id: string,
    @Req() req: Request,
  ) {
    return this.messages.historyForOrganization(admin, id, { ip: requestClientIp(req) });
  }

  @Post('users/:id/messages')
  @HttpCode(200)
  @RequiresAdmin(AdminPermission.SUPPORT_MANAGE)
  @RequiresRecentMfa()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Email one person a personal message (plain text, {name} merged).' })
  send(
    @CurrentUser() admin: RequestUser,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(adminMessageSchema)) body: z.infer<typeof adminMessageSchema>,
    @Req() req: Request,
  ) {
    return this.messages.send(admin, id, body, { ip: requestClientIp(req) });
  }
}
