import { Module } from '@nestjs/common';
import { TaxModule } from '../tax/tax.module';
import { PricingService } from './pricing.service';
import { AdvertisedPriceService } from './advertised-price.service';
import { FeePolicyResolver } from './fee-policy-resolver.service';
import {
  FlatPricingStrategy,
  SeatPricingStrategy,
  TierPricingStrategy,
} from './pricing-strategies';
import { PricingStrategiesService } from './pricing-strategies.service';
import { CinemaPricingPolicyService } from './cinema-policy/cinema-pricing-policy.service';
import { SaleEligibilityService } from './cinema-policy/sale-eligibility.service';
import { PublicFeesService } from './public-fees.service';
import { PublicFeesController } from './public-fees.controller';
import { ProcessingFeeSettingsService } from './processing-fee-settings.service';

@Module({
  imports: [TaxModule],
  // The public Pricing & Fees page: the published schedule and an estimate from it.
  controllers: [PublicFeesController],
  providers: [
    PublicFeesService,
    ProcessingFeeSettingsService, // the payment processing fee rate per market
    PricingService, // fee calculation (unchanged)
    FeePolicyResolver, // platform fee overrides and waivers, for live and advertised prices
    AdvertisedPriceService, // what a LISTING advertises, per PRICE_DISPLAY_MODE
    FlatPricingStrategy,
    TierPricingStrategy,
    SeatPricingStrategy,
    PricingStrategiesService, // line pricing (ADR-019)
    CinemaPricingPolicyService, // regulated cinema rates (ADR-043)
    SaleEligibilityService, // can this show be sold online: checkout, readiness and storefront
  ],
  exports: [
    PricingService,
    ProcessingFeeSettingsService,
    FeePolicyResolver,
    PricingStrategiesService,
    AdvertisedPriceService,
    CinemaPricingPolicyService,
    SaleEligibilityService,
  ],
})
export class PricingModule {}
