import { Module } from '@nestjs/common';
import { PricingModule } from '../pricing/pricing.module';
import { AdminFeaturedController, OrganizerMarketingController } from './marketing.controller';
import { MarketingService } from './marketing.service';
import { FollowerAnnouncementService } from './follower-announcement.service';

/**
 * Marketing hub: overview numbers, share-link results, featured-spot requests and "Tell your
 * followers" pushes (FollowerAnnouncementService, exported for the worker).
 */
@Module({
  imports: [PricingModule],
  controllers: [OrganizerMarketingController, AdminFeaturedController],
  providers: [MarketingService, FollowerAnnouncementService],
  exports: [FollowerAnnouncementService],
})
export class MarketingModule {}
