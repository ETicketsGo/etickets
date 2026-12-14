import { Module } from '@nestjs/common';
import { EngagementModule } from '../engagement/engagement.module';
import { ReviewsModule } from '../reviews/reviews.module';
import {
  AdminRetentionController,
  OrganizerEventFeedbackController,
  OrganizerPlatformFeedbackController,
  PublicEventFeedbackController,
} from './retention.controller';
import { EventFeedbackService } from './event-feedback.service';
import { FeedbackRequestService } from './feedback-request.service';
import { PlatformFeedbackService } from './platform-feedback.service';
import { RetentionReportService } from './retention-report.service';

/**
 * Customer and organizer retention and feedback (phase 1): "How was it?" emails and the page
 * behind them, what organizers see of their ratings, organizers' feedback about ETicketsGo, and
 * the admin Retention report. Every part that reaches a customer or an organizer is behind a
 * switch that is off by default (see retention-rules.ts).
 */
@Module({
  imports: [EngagementModule, ReviewsModule],
  controllers: [
    PublicEventFeedbackController,
    OrganizerEventFeedbackController,
    OrganizerPlatformFeedbackController,
    AdminRetentionController,
  ],
  providers: [
    EventFeedbackService,
    FeedbackRequestService,
    PlatformFeedbackService,
    RetentionReportService,
  ],
  exports: [FeedbackRequestService],
})
export class RetentionModule {}
