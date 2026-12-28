import { Injectable } from '@nestjs/common';
import { PaymentsService } from '../payments.service';
import {
  PREVIEW_LOOKUP_TIMEOUT_MS,
  resolveProviderCosts,
  type ProviderCost,
  type ProviderCostBooking,
} from './provider-cost';

/** The payment fields a preview reads; select these on `Booking.payment`. */
export const PROVIDER_COST_PAYMENT_SELECT = {
  provider: true,
  providerRef: true,
  processingFeeMinor: true,
  currency: true,
  amountMinor: true,
} as const;

/**
 * The provider cost of each booking for a cancellation preview: recorded fee, else a READ-ONLY
 * provider lookup (at most a few per preview, each with a short timeout and no retry), else the
 * published-rate estimate. Writes nothing: a looked-up fee is shown, not stored (only the
 * recorder stores fees, and only for payments made from its release on).
 */
@Injectable()
export class ProcessingFeePreviewService {
  constructor(private readonly payments: PaymentsService) {}

  resolve(bookings: ProviderCostBooking[]): Promise<(ProviderCost | null)[]> {
    return resolveProviderCosts(bookings, (ref, provider) =>
      this.payments.providerProcessingFee(ref, provider, {
        timeoutMs: PREVIEW_LOOKUP_TIMEOUT_MS,
        maxRetries: 0,
      }),
    );
  }
}
