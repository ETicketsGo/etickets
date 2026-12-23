import { Module } from '@nestjs/common';
import { AdminFeaturedController, OrganizerMarketingController } from './marketing.controller';
import { MarketingService } from './marketing.service';

/** Marketing hub: overview numbers, share-link results and featured-spot requests. */
@Module({
  controllers: [OrganizerMarketingController, AdminFeaturedController],
  providers: [MarketingService],
})
export class MarketingModule {}
