import { EventOnlineAccessModule } from './online-access/event-online-access.module';
import { Module } from '@nestjs/common';
import { RefundsModule } from '../refunds/refunds.module';
import { ShowsModule } from '../shows/shows.module';
import { PricingModule } from '../pricing/pricing.module';
import {
  AdminEventsController,
  EventsController,
  PublicCategoriesController,
  PublicEventsController,
  PublicOrganizersController,
} from './events.controller';
import { EventsService } from './events.service';
import { EventHistoryService } from './event-history.service';
import { TestEventToolsService } from './test-event-tools.service';
import { EventModerationService } from './moderation/event-moderation.service';
import { EventSellabilityService } from './event-sellability.service';
import { EventSellabilitySweepService } from './event-sellability-sweep.service';
import { PublicEventsService } from './public-events.service';
import { EventImageService } from './event-image.service';
import { OrganizerCalendarController } from './organizer-calendar.controller';
import { OrganizerCalendarService } from './organizer-calendar.service';
import { OrganizerSaleEligibilityService } from './organizer-sale-eligibility.service';
import { ProcessingFeeModule } from '../payments/processing-fee/processing-fee.module';

@Module({
  // Refunds: cancelling an event opens its buyers' refunds at once (see `cancelEvent`).
  imports: [
    PricingModule,
    ShowsModule,
    RefundsModule,
    ProcessingFeeModule,
    EventOnlineAccessModule,
  ],
  controllers: [
    EventsController,
    PublicEventsController,
    PublicCategoriesController,
    PublicOrganizersController,
    AdminEventsController,
    OrganizerCalendarController,
  ],
  providers: [
    EventsService,
    EventHistoryService,
    TestEventToolsService,
    EventModerationService,
    PublicEventsService,
    EventImageService,
    EventSellabilityService,
    EventSellabilitySweepService,
    OrganizerCalendarService,
    OrganizerSaleEligibilityService,
  ],
  exports: [
    EventsService,
    PublicEventsService,
    EventSellabilityService,
    // Exported so the worker can sweep for listings that became unsellable after publish.
    EventSellabilitySweepService,
  ],
})
export class EventsModule {}
