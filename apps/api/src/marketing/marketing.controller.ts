import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import {
  CurrentUser,
  RequiresAdmin,
  RequiresRecentMfa,
  Roles,
  type RequestUser,
} from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { OrganizerOnly } from '../tenancy/organizer-only.guard';
import { MarketingService } from './marketing.service';
import { FollowerAnnouncementService } from './follower-announcement.service';

const date = z.coerce.date();
const requestSchema = z.object({
  preferredFrom: date.nullable().optional(),
  preferredUntil: date.nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});
const approveSchema = z.object({
  from: date,
  until: date,
  note: z.string().trim().max(500).nullable().optional(),
});
const rejectSchema = z.object({ reason: z.string().trim().max(500) });
const listSchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'ALL']).optional(),
});
const resultsSchema = z.object({ eventId: z.string().trim().min(1).max(64).optional() });

/** Marketing for an organization. Owners and managers of THIS organization only. */
@ApiTags('organizations')
@ApiBearerAuth()
@Controller('organizations/:id')
export class OrganizerMarketingController {
  constructor(
    private readonly marketing: MarketingService,
    private readonly announcements: FollowerAnnouncementService,
  ) {}

  @Get('events/:eventId/follower-push')
  @ApiOperation({
    summary: 'Tell your followers: how many followers would get the push, and whether it can go.',
  })
  followerPushPreview(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('eventId') eventId: string,
  ) {
    return this.announcements.preview(user, id, eventId);
  }

  @Post('events/:eventId/follower-push')
  @OrganizerOnly('marketing.follower-push')
  @HttpCode(200)
  @ApiOperation({ summary: 'Confirm the follower push for this event (once per event).' })
  followerPushConfirm(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('eventId') eventId: string,
  ) {
    return this.announcements.confirm(user, id, eventId);
  }

  @Get('marketing/follower-pushes')
  @ApiOperation({ summary: 'Follower pushes sent, with delivery counts and confirmed sales.' })
  followerPushResults(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.announcements.results(user, id);
  }

  @Get('marketing/overview')
  @ApiOperation({ summary: 'Active coupons, followers and campaigns sent in the last 30 days.' })
  overview(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.marketing.overview(user, id);
  }

  @Get('marketing/share-results')
  @ApiOperation({ summary: 'Confirmed sales by tracked share link. Aggregates only.' })
  shareResults(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Query(new ZodValidationPipe(resultsSchema)) q: { eventId?: string },
  ) {
    return this.marketing.shareResults(user, id, q.eventId);
  }

  @Get('events/:eventId/featured-requests')
  @ApiOperation({ summary: 'Featured-spot requests for an event, and its current window.' })
  featured(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('eventId') eventId: string,
  ) {
    return this.marketing.featuredForEvent(user, id, eventId);
  }

  @Post('events/:eventId/featured-requests')
  @ApiOperation({ summary: 'Ask for a featured spot on the storefront home.' })
  request(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('eventId') eventId: string,
    @Body(new ZodValidationPipe(requestSchema)) body: z.infer<typeof requestSchema>,
  ) {
    return this.marketing.requestFeatured(user, id, eventId, body);
  }

  @Delete('events/:eventId/featured-requests/:requestId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Withdraw an open featured-spot request.' })
  withdraw(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('eventId') eventId: string,
    @Param('requestId') requestId: string,
  ) {
    return this.marketing.withdrawFeatured(user, id, eventId, requestId);
  }
}

/** The featured queue: Super Admin only (the role is re-read from the database in the service). */
@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
@Controller('admin/featured-requests')
export class AdminFeaturedController {
  constructor(private readonly marketing: MarketingService) {}

  @Get()
  @ApiOperation({ summary: 'Featured-spot requests, oldest first when pending.' })
  list(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(listSchema)) q: { status?: 'PENDING' },
  ) {
    return this.marketing.adminList(user, q.status);
  }

  @RequiresRecentMfa()
  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve with a date range.' })
  approve(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(approveSchema)) body: z.infer<typeof approveSchema>,
  ) {
    return this.marketing.approve(user, id, body);
  }

  @RequiresRecentMfa()
  @Post(':id/end')
  @HttpCode(200)
  @ApiOperation({ summary: 'End an approved, running featured spot now.' })
  end(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.marketing.endNow(user, id);
  }

  @RequiresRecentMfa()
  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject, with a reason the organizer sees.' })
  reject(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(rejectSchema)) body: z.infer<typeof rejectSchema>,
  ) {
    return this.marketing.reject(user, id, body.reason);
  }
}
