import { Module } from '@nestjs/common';
import { EngagementModule } from '../engagement/engagement.module';
import { ReviewsModule } from '../reviews/reviews.module';
import {
  AdminCommunicationsController,
  AdminRetentionController,
  ExitFeedbackController,
  OrganizerEventFeedbackController,
  OrganizerPlatformFeedbackController,
  PublicEventFeedbackController,
} from './retention.controller';
import { EventFeedbackService } from './event-feedback.service';
import { FeedbackRequestService } from './feedback-request.service';
import { PlatformFeedbackService } from './platform-feedback.service';
import { RetentionReportService } from './retention-report.service';
import { ExitFeedbackService } from './exit-feedback.service';
import { AdminMessageService } from './admin-message.service';
import { FeedbackDashboardService } from './feedback-dashboard.service';

/**
 * Customer and organizer retention and feedback (phase 1): "How was it?" emails and the page
 * behind them, what organizers see of their ratings, organizers' feedback about ETicketsGo, and
 * the admin Retention report; phase 2 adds the optional "why?" when people delete their
 * account or organizers cancel/delete/pause events, administrators' personal emails to one
 * person with each person's message history, and the admin Feedback dashboard. Every part that
 * reaches or writes for a customer or an organizer is behind a switch that is off by default
 * (see retention-rules.ts).
 */
@Module({
  imports: [EngagementModule, ReviewsModule],
  controllers: [
    PublicEventFeedbackController,
    OrganizerEventFeedbackController,
    OrganizerPlatformFeedbackController,
    AdminRetentionController,
    ExitFeedbackController,
    AdminCommunicationsController,
  ],
  providers: [
    ExitFeedbackService,
    AdminMessageService,
    FeedbackDashboardService,
    EventFeedbackService,
    FeedbackRequestService,
    PlatformFeedbackService,
    RetentionReportService,
  ],
  exports: [FeedbackRequestService],
})
export class RetentionModule {}
