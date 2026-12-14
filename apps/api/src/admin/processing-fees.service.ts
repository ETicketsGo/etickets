import { HttpStatus, Injectable } from '@nestjs/common';
import { invalidateAdvertisedPrices } from '../pricing/advertised-price-cache';
import { MARKETS } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService, type AuditEntry } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import { DEFAULT_PROCESSING_FEE_RATE, type ProcessingFeeMode } from '../pricing/fee-calculator';
import {
  ProcessingFeeSettingsService,
  providerModelFor,
  providerRateOf,
} from '../pricing/processing-fee-settings.service';
import { PROVIDER_RATES } from '../payments/processing-fee/processing-fee-rates';

/** The bounds an administrator may set: 0% to 10%, a fixed part of 0 to 1,000 minor units. */
export const MAX_PROCESSING_PERCENT_BPS = 1_000;
export const MAX_PROCESSING_FIXED_MINOR = 1_000;
/** Tax on the provider's fee: 0% to 30% (India GST is 18%). */
export const MAX_PROVIDER_TAX_BPS = 3_000;

/** The provider's rates an administrator stores for a market. */
export interface ProviderRatesInput {
  percentBps: number;
  fixedMinor: number;
  taxOnFeeBps: number;
}

/** The markets always shown on the admin page: the two the platform sells in today. */
export const LIVE_PROCESSING_MARKETS = ['INR', 'USD'] as const;

export interface ProcessingFeeChangeView {
  id: string;
  currency: string;
  oldPercentBps: number | null;
  oldFixedMinor: number | null;
  newPercentBps: number;
  newFixedMinor: number;
  oldMode: string | null;
  newMode: string | null;
  oldProvider: ProviderRatesInput | null;
  newProvider: ProviderRatesInput | null;
  reason: string;
  actorUserId: string | null;
  actorName: string | null;
  createdAt: string;
}

export interface ProcessingFeeMarketView {
  currency: string;
  market: string;
  percentBps: number;
  fixedMinor: number;
  /** False when no row is stored and the default (2%, no fixed part) prices this market. */
  configured: boolean;
  /** FLAT prices at percentBps + fixedMinor; COST_RECOVERY at the provider's cost (`providerRates`). */
  mode: ProcessingFeeMode;
  /** The provider's rates stored for this market: what COST_RECOVERY recovers. */
  providerRates: ProviderRatesInput;
  updatedAt: string | null;
  updatedByUserId: string | null;
  updatedByName: string | null;
  /** The provider that serves this currency and its PUBLISHED standard domestic rate. */
  provider: {
    name: string;
    percentBps: number;
    fixedMinor: number;
    taxOnFeeBps: number;
    label: string;
  };
  /**
   * True when an active tax rule taxes the platform's fees in this market (India GST on fees):
   * the buyer then pays that tax on top of the processing fee. A warning only - the rate is
   * never lowered automatically.
   */
  taxOnFeesActive: boolean;
  history: ProcessingFeeChangeView[];
}

export interface UpdateProcessingFeeInput {
  percentBps: number;
  fixedMinor: number;
  /** Omitted: unchanged. */
  mode?: ProcessingFeeMode;
  /** Omitted: unchanged. */
  provider?: ProviderRatesInput;
  reason: string;
  /**
   * What the administrator saw: refused when somebody changed it since. Mode and provider rates
   * are required here whenever the change sets them.
   */
  expected: {
    percentBps: number;
    fixedMinor: number;
    mode?: ProcessingFeeMode;
    provider?: ProviderRatesInput;
  };
}

const sameProvider = (a: ProviderRatesInput, b: ProviderRatesInput) =>
  a.percentBps === b.percentBps && a.fixedMinor === b.fixedMinor && a.taxOnFeeBps === b.taxOnFeeBps;
const providerOnly = (p: ProviderRatesInput): ProviderRatesInput => ({
  percentBps: p.percentBps,
  fixedMinor: p.fixedMinor,
  taxOnFeeBps: p.taxOnFeeBps,
});

const bad = (message: string, reason: string) =>
  new AppException(ErrorCodes.VALIDATION_FAILED, message, HttpStatus.BAD_REQUEST, { reason });

/**
 * The payment processing fee per market, as administrators set it.
 *
 * Writes need the fee-schedule duties and a fresh second factor (the controller), a reason, and
 * the rate the administrator saw; each change is stored as a row of `ProcessingFeeSettingChange`
 * (append-only) and an audit entry, in the same transaction as the change. A change prices NEW
 * bookings only: every booking stores the fee it was charged and the rate it was priced at.
 */
@Injectable()
export class ProcessingFeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: ProcessingFeeSettingsService,
  ) {}

  private marketName(currency: string): string {
    return MARKETS.find((m) => m.currency === currency)?.name ?? currency;
  }

  private assertMarket(currency: string): string {
    const c = currency.trim().toUpperCase();
    if (!MARKETS.some((m) => m.currency === c)) {
      throw bad(`${c} is not a market currency.`, 'UNKNOWN_MARKET');
    }
    return c;
  }

  /** Whether an active tax rule in force now taxes the platform's fees in this currency. */
  private async taxOnFeesActive(currency: string, now: Date): Promise<boolean> {
    const market = MARKETS.find((m) => m.currency === currency);
    const count = await this.prisma.taxRule.count({
      where: {
        active: true,
        appliesTo: { in: ['FEES', 'TICKETS_AND_FEES'] },
        currency: { in: [currency, '*'] },
        ...(market ? { country: { in: [market.name, market.code, '*'] } } : {}),
        AND: [
          { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
          { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
        ],
      },
    });
    return count > 0;
  }

  async list(now = new Date()): Promise<{ markets: ProcessingFeeMarketView[] }> {
    const rows = await this.prisma.processingFeeSetting.findMany({ orderBy: { currency: 'asc' } });
    const currencies = [
      ...new Set<string>([...LIVE_PROCESSING_MARKETS, ...rows.map((r) => r.currency)]),
    ];
    const history = await this.prisma.processingFeeSettingChange.findMany({
      where: { currency: { in: currencies } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const actorIds = [
      ...new Set(
        [...history.map((h) => h.actorUserId), ...rows.map((r) => r.updatedByUserId)].filter(
          (id): id is string => !!id,
        ),
      ),
    ];
    const people = actorIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, fullName: true },
        })
      : [];
    const nameOf = (id: string | null) =>
      id ? (people.find((p) => p.id === id)?.fullName ?? null) : null;

    const markets: ProcessingFeeMarketView[] = [];
    for (const currency of currencies) {
      const row = rows.find((r) => r.currency === currency) ?? null;
      const providerKey = providerModelFor(currency);
      const p = PROVIDER_RATES[providerKey];
      markets.push({
        currency,
        market: this.marketName(currency),
        percentBps: row?.percentBps ?? DEFAULT_PROCESSING_FEE_RATE.percentBps,
        fixedMinor: row?.fixedMinor ?? DEFAULT_PROCESSING_FEE_RATE.fixedMinor,
        configured: row !== null,
        mode: row?.mode === 'COST_RECOVERY' ? 'COST_RECOVERY' : 'FLAT',
        providerRates: providerOnly(providerRateOf(currency, row)),
        updatedAt: row?.updatedAt.toISOString() ?? null,
        updatedByUserId: row?.updatedByUserId ?? null,
        updatedByName: nameOf(row?.updatedByUserId ?? null),
        provider: {
          name: providerKey === 'razorpay' ? 'Razorpay' : 'Stripe',
          percentBps: p.percentBps,
          fixedMinor: p.fixedMinor,
          taxOnFeeBps: p.taxOnFeeBps,
          label: p.label,
        },
        taxOnFeesActive: await this.taxOnFeesActive(currency, now),
        history: history
          .filter((h) => h.currency === currency)
          .slice(0, 25)
          .map((h) => ({
            id: h.id,
            currency: h.currency,
            oldPercentBps: h.oldPercentBps,
            oldFixedMinor: h.oldFixedMinor,
            newPercentBps: h.newPercentBps,
            newFixedMinor: h.newFixedMinor,
            oldMode: h.oldMode,
            newMode: h.newMode,
            oldProvider:
              h.oldProviderPercentBps === null
                ? null
                : {
                    percentBps: h.oldProviderPercentBps,
                    fixedMinor: h.oldProviderFixedMinor ?? 0,
                    taxOnFeeBps: h.oldProviderTaxOnFeeBps ?? 0,
                  },
            newProvider:
              h.newProviderPercentBps === null
                ? null
                : {
                    percentBps: h.newProviderPercentBps,
                    fixedMinor: h.newProviderFixedMinor ?? 0,
                    taxOnFeeBps: h.newProviderTaxOnFeeBps ?? 0,
                  },
            reason: h.reason,
            actorUserId: h.actorUserId,
            actorName: nameOf(h.actorUserId),
            createdAt: h.createdAt.toISOString(),
          })),
      });
    }
    return { markets };
  }

  /**
   * Set a market's processing fee. Refused when the values are out of bounds, when nothing would
   * change, or when the rate changed since the administrator read it (no lost update).
   */
  async update(actorUserId: string, currencyIn: string, input: UpdateProcessingFeeInput) {
    const currency = this.assertMarket(currencyIn);
    const { percentBps, fixedMinor } = input;
    const reason = input.reason.trim();
    if (
      !Number.isInteger(percentBps) ||
      percentBps < 0 ||
      percentBps > MAX_PROCESSING_PERCENT_BPS
    ) {
      throw bad('The percentage must be between 0% and 10%, to two decimals.', 'PERCENT_RANGE');
    }
    if (
      !Number.isInteger(fixedMinor) ||
      fixedMinor < 0 ||
      fixedMinor > MAX_PROCESSING_FIXED_MINOR
    ) {
      throw bad('The fixed amount must be between 0 and 10.00.', 'FIXED_RANGE');
    }
    if (input.mode !== undefined && input.mode !== 'FLAT' && input.mode !== 'COST_RECOVERY') {
      throw bad('The mode must be FLAT or COST_RECOVERY.', 'MODE');
    }
    if (input.provider) {
      const p = input.provider;
      const ok = (v: number, max: number) => Number.isInteger(v) && v >= 0 && v <= max;
      if (
        !ok(p.percentBps, MAX_PROCESSING_PERCENT_BPS) ||
        !ok(p.fixedMinor, MAX_PROCESSING_FIXED_MINOR) ||
        !ok(p.taxOnFeeBps, MAX_PROVIDER_TAX_BPS)
      ) {
        throw bad(
          "The provider's rates must be 0% to 10%, a fixed part of 0 to 10.00, and tax of 0% to 30%.",
          'PROVIDER_RANGE',
        );
      }
    }
    if (
      (input.mode !== undefined && input.expected.mode === undefined) ||
      (input.provider !== undefined && input.expected.provider === undefined)
    ) {
      throw bad('Send the mode and provider rates you saw with the change.', 'EXPECTED_REQUIRED');
    }
    if (reason.length < 10) {
      throw bad('Say why the fee is changing (10 characters or more).', 'REASON_REQUIRED');
    }

    let entry: AuditEntry | undefined;
    await this.prisma.$transaction(async (tx) => {
      // Locked for the transaction, so two administrators saving at once cannot both pass the
      // "expected" check and each overwrite the other.
      const rows = await tx.$queryRaw<
        {
          percentBps: number;
          fixedMinor: number;
          mode: string;
          providerPercentBps: number | null;
          providerFixedMinor: number | null;
          providerTaxOnFeeBps: number | null;
        }[]
      >`
        SELECT "percentBps", "fixedMinor", "mode", "providerPercentBps", "providerFixedMinor",
          "providerTaxOnFeeBps"
        FROM "ProcessingFeeSetting"
        WHERE "currency" = ${currency} FOR UPDATE`;
      const current = rows[0] ?? null;
      const before = current ?? DEFAULT_PROCESSING_FEE_RATE;
      const beforeMode: ProcessingFeeMode =
        current?.mode === 'COST_RECOVERY' ? 'COST_RECOVERY' : 'FLAT';
      const beforeProvider = providerOnly(providerRateOf(currency, current));
      const afterMode = input.mode ?? beforeMode;
      const afterProvider = input.provider ? providerOnly(input.provider) : beforeProvider;
      if (
        before.percentBps !== input.expected.percentBps ||
        before.fixedMinor !== input.expected.fixedMinor ||
        (input.expected.mode !== undefined && input.expected.mode !== beforeMode) ||
        (input.expected.provider !== undefined &&
          !sameProvider(input.expected.provider, beforeProvider))
      ) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'The processing fee was changed by somebody else. Reload the page and try again.',
          HttpStatus.CONFLICT,
          { reason: 'PROCESSING_FEE_MOVED' },
        );
      }
      if (
        before.percentBps === percentBps &&
        before.fixedMinor === fixedMinor &&
        beforeMode === afterMode &&
        sameProvider(beforeProvider, afterProvider)
      ) {
        throw bad('That is the current processing fee: nothing to change.', 'UNCHANGED');
      }
      const values = {
        percentBps,
        fixedMinor,
        mode: afterMode,
        providerPercentBps: afterProvider.percentBps,
        providerFixedMinor: afterProvider.fixedMinor,
        providerTaxOnFeeBps: afterProvider.taxOnFeeBps,
        updatedByUserId: actorUserId,
        reason,
      };
      await tx.processingFeeSetting.upsert({
        where: { currency },
        create: { currency, ...values },
        update: values,
      });
      await tx.processingFeeSettingChange.create({
        data: {
          currency,
          oldPercentBps: current?.percentBps ?? null,
          oldFixedMinor: current?.fixedMinor ?? null,
          newPercentBps: percentBps,
          newFixedMinor: fixedMinor,
          oldMode: current ? beforeMode : null,
          newMode: afterMode,
          oldProviderPercentBps: current ? beforeProvider.percentBps : null,
          oldProviderFixedMinor: current ? beforeProvider.fixedMinor : null,
          oldProviderTaxOnFeeBps: current ? beforeProvider.taxOnFeeBps : null,
          newProviderPercentBps: afterProvider.percentBps,
          newProviderFixedMinor: afterProvider.fixedMinor,
          newProviderTaxOnFeeBps: afterProvider.taxOnFeeBps,
          reason,
          actorUserId,
        },
      });
      entry = {
        actorUserId,
        action: 'PROCESSING_FEE_UPDATED',
        entityType: 'ProcessingFeeSetting',
        entityId: currency,
        metadata: {
          currency,
          before: {
            percentBps: before.percentBps,
            fixedMinor: before.fixedMinor,
            mode: beforeMode,
            provider: { ...beforeProvider },
          },
          after: { percentBps, fixedMinor, mode: afterMode, provider: { ...afterProvider } },
          modeChanged: beforeMode !== afterMode,
          wasConfigured: current !== null,
          reason,
          appliesTo: 'NEW_BOOKINGS_ONLY',
        },
      };
      await this.audit.recordInTransaction(tx, entry);
    });
    invalidateAdvertisedPrices();
    if (entry) this.audit.afterCommit(entry);
    // This process's listing cache forgets at once; other processes within a minute. Checkout
    // never caches the rate.
    this.settings.forget();
    return (await this.list()).markets.find((m) => m.currency === currency)!;
  }
}
