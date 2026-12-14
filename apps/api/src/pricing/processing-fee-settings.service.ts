import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  DEFAULT_PROCESSING_FEE_RATE,
  type ProcessingFeeMode,
  type ProcessingFeeRate,
} from './fee-calculator';
import type { ProviderCostModel, ProviderCostRate } from './processing-cost';
import { PROVIDER_RATES, rateFor } from '../payments/processing-fee/processing-fee-rates';

/** How long a LISTING (advertised price, public fee page) trusts a read rate. Checkout never caches. */
export const PROCESSING_RATE_CACHE_MS = 60_000;

/** Whether a rate is the one every booking had before the rate was configurable. */
export function isDefaultProcessingRate(rate: ProcessingFeeRate): boolean {
  return (
    (rate.mode ?? 'FLAT') === 'FLAT' &&
    rate.percentBps === DEFAULT_PROCESSING_FEE_RATE.percentBps &&
    rate.fixedMinor === DEFAULT_PROCESSING_FEE_RATE.fixedMinor
  );
}

/**
 * The rate a booking was priced at, from its snapshot. A booking made before the rate was
 * snapshotted has nulls there and was priced at the old constant, so that is its rate.
 */
export function bookingProcessingRate(booking: {
  paymentFeeBps?: number | null;
  paymentFeeFixedMinor?: number | null;
  paymentFeeMode?: string | null;
  providerFeeModel?: string | null;
  providerFeeBps?: number | null;
  providerFeeFixedMinor?: number | null;
  providerFeeTaxBps?: number | null;
}): ProcessingFeeRate {
  const flat =
    booking.paymentFeeBps === null || booking.paymentFeeBps === undefined
      ? { ...DEFAULT_PROCESSING_FEE_RATE }
      : { percentBps: booking.paymentFeeBps, fixedMinor: booking.paymentFeeFixedMinor ?? 0 };
  if (
    booking.paymentFeeMode === 'COST_RECOVERY' &&
    (booking.providerFeeModel === 'razorpay' || booking.providerFeeModel === 'stripe') &&
    typeof booking.providerFeeBps === 'number'
  ) {
    return {
      ...flat,
      mode: 'COST_RECOVERY',
      provider: {
        model: booking.providerFeeModel,
        percentBps: booking.providerFeeBps,
        fixedMinor: booking.providerFeeFixedMinor ?? 0,
        taxOnFeeBps: booking.providerFeeTaxBps ?? 0,
      },
    };
  }
  return flat;
}

/** The columns a booking stores to say what priced its processing fee. */
export function bookingProcessingSnapshot(rate: ProcessingFeeRate | undefined | null) {
  if (!rate) {
    return { paymentFeeBps: null, paymentFeeFixedMinor: null };
  }
  const costRecovery = rate.mode === 'COST_RECOVERY' && !!rate.provider;
  return {
    paymentFeeBps: rate.percentBps,
    paymentFeeFixedMinor: rate.fixedMinor,
    paymentFeeMode: costRecovery ? 'COST_RECOVERY' : 'FLAT',
    providerFeeModel: costRecovery ? rate.provider!.model : null,
    providerFeeBps: costRecovery ? rate.provider!.percentBps : null,
    providerFeeFixedMinor: costRecovery ? rate.provider!.fixedMinor : null,
    providerFeeTaxBps: costRecovery ? rate.provider!.taxOnFeeBps : null,
  };
}

/** The provider and rounding that serve a currency (INR Razorpay, everything else Stripe). */
export function providerModelFor(currency: string): ProviderCostModel {
  return rateFor(null, currency) === 'razorpay' ? 'razorpay' : 'stripe';
}

/** A market's provider rates: as stored, or the provider's published rate where not stored. */
export function providerRateOf(
  currency: string,
  row: {
    providerPercentBps?: number | null;
    providerFixedMinor?: number | null;
    providerTaxOnFeeBps?: number | null;
  } | null,
): ProviderCostRate {
  const model = providerModelFor(currency);
  const published = PROVIDER_RATES[model];
  return {
    model,
    percentBps: row?.providerPercentBps ?? published.percentBps,
    fixedMinor: row?.providerFixedMinor ?? published.fixedMinor,
    taxOnFeeBps: row?.providerTaxOnFeeBps ?? published.taxOnFeeBps,
  };
}

/**
 * The payment processing fee rate of a market (currency), as an administrator set it.
 *
 * One row per currency (`ProcessingFeeSetting`). A currency with no row is priced at the
 * default (2%, no fixed part), which is what every booking was charged before this setting
 * existed - so an empty table, or an older database, prices exactly as before.
 */
@Injectable()
export class ProcessingFeeSettingsService {
  private readonly cache = new Map<string, { at: number; rate: ProcessingFeeRate }>();

  constructor(private readonly prisma: PrismaService) {}

  /** The live rate, read now. What checkout uses. */
  async rateFor(currency: string): Promise<ProcessingFeeRate> {
    const key = currency.trim().toUpperCase();
    const row = await this.prisma.processingFeeSetting.findUnique({
      where: { currency: key },
      select: {
        percentBps: true,
        fixedMinor: true,
        mode: true,
        providerPercentBps: true,
        providerFixedMinor: true,
        providerTaxOnFeeBps: true,
      },
    });
    if (!row) return { ...DEFAULT_PROCESSING_FEE_RATE };
    const flat = { percentBps: row.percentBps, fixedMinor: row.fixedMinor };
    if ((row.mode as ProcessingFeeMode) !== 'COST_RECOVERY') return flat;
    return { ...flat, mode: 'COST_RECOVERY', provider: providerRateOf(key, row) };
  }

  /**
   * The rate for a listing or the public fee page, trusted for a minute so a page of cards is
   * one read. Checkout reads `rateFor` and is always current.
   */
  async cachedRateFor(currency: string, now = Date.now()): Promise<ProcessingFeeRate> {
    const key = currency.trim().toUpperCase();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < PROCESSING_RATE_CACHE_MS) return hit.rate;
    const rate = await this.rateFor(key);
    this.cache.set(key, { at: now, rate });
    return rate;
  }

  /** Forget cached rates, after an administrator changed one in this process. */
  forget(): void {
    this.cache.clear();
  }
}
