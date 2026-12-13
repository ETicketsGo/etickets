import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DEFAULT_PROCESSING_FEE_RATE, type ProcessingFeeRate } from './fee-calculator';

/** How long a LISTING (advertised price, public fee page) trusts a read rate. Checkout never caches. */
export const PROCESSING_RATE_CACHE_MS = 60_000;

/** Whether a rate is the one every booking had before the rate was configurable. */
export function isDefaultProcessingRate(rate: ProcessingFeeRate): boolean {
  return (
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
}): ProcessingFeeRate {
  if (booking.paymentFeeBps === null || booking.paymentFeeBps === undefined) {
    return { ...DEFAULT_PROCESSING_FEE_RATE };
  }
  return { percentBps: booking.paymentFeeBps, fixedMinor: booking.paymentFeeFixedMinor ?? 0 };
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
    const row = await this.prisma.processingFeeSetting.findUnique({
      where: { currency: currency.trim().toUpperCase() },
      select: { percentBps: true, fixedMinor: true },
    });
    return row
      ? { percentBps: row.percentBps, fixedMinor: row.fixedMinor }
      : { ...DEFAULT_PROCESSING_FEE_RATE };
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
