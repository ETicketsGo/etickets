import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';

/*
  ── HAS THE PROVIDER ACTUALLY GIVEN US THIS MONEY? ───────────────────────────────────────
  A manual payout is paid from the platform's bank account. The buyers' money reaches that
  account only when the payment provider settles it - Razorpay two working days after capture,
  Stripe when the balance becomes available. Paying an organizer before then pays them out of
  money the platform has not received.

  This answers, for one payout, which of its payments the provider has settled. READ ONLY: GET
  requests to the provider, nothing written anywhere, no key ever logged or returned. It is shown
  on the payout's page before anyone records a transfer; a settlement can be generated (a ledger
  record) before the funds arrive, but it is PAID only by a person, after looking at this.

  Razorpay: the settlement reconciliation report, by day, from the first payment to today, matched
  on payment id. Stripe: each payment's balance transaction (available, or pending until a date).
  An unknown answer (a provider error, a payment with no provider reference) is reported as
  unknown, never as settled.
*/
export interface ProviderFundsItem {
  bookingReference: string | null;
  provider: string;
  providerRef: string | null;
  amountMinor: number;
  state: 'SETTLED' | 'PENDING' | 'UNKNOWN';
  /** Razorpay settlement id, or Stripe's available-on date. */
  detail: string | null;
}

export interface ProviderFundsReport {
  payoutId: string;
  checkedAt: string;
  currency: string;
  settledMinor: number;
  pendingMinor: number;
  unknownMinor: number;
  items: ProviderFundsItem[];
  /** Why some answers are unknown, in words. */
  notes: string[];
}

const TIMEOUT_MS = 6_000;
const MAX_DAYS = 45;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class ProviderFundsService {
  private readonly logger = new Logger(ProviderFundsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async forPayout(payoutId: string, now = new Date()): Promise<ProviderFundsReport> {
    const payout = await this.prisma.payout.findUnique({
      where: { id: payoutId },
      select: { id: true, currency: true },
    });
    if (!payout) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Payout not found.', HttpStatus.NOT_FOUND);
    }
    const allocations = await this.prisma.payoutAllocation.findMany({
      where: { payoutId, subtotalMinor: { gt: 0 } },
      select: { bookingId: true },
    });
    return this.forBookings(
      allocations.map((a) => a.bookingId),
      payout.currency,
      now,
      payoutId,
    );
  }

  /**
   * The same question for any set of bookings - an organizer's earnings that are not in a payout
   * yet, before anybody prepares one. Captured payments only: an abandoned or failed attempt on
   * the same booking was never money, and counting it would leave the answer "pending" forever.
   */
  async forBookings(
    bookingIds: string[],
    currency: string,
    now = new Date(),
    payoutId: string | null = null,
  ): Promise<ProviderFundsReport> {
    const payments = await this.prisma.payment.findMany({
      where: {
        bookingId: { in: bookingIds },
        status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as never[] },
      },
      select: {
        provider: true,
        providerRef: true,
        providerPaymentIntentId: true,
        amountMinor: true,
        paidAt: true,
        booking: { select: { reference: true } },
      },
    });

    const notes: string[] = [];
    const items: ProviderFundsItem[] = [];
    const razorpay = payments.filter((p) => p.provider === 'razorpay');
    const stripe = payments.filter((p) => p.provider === 'stripe');
    const other = payments.filter((p) => p.provider !== 'razorpay' && p.provider !== 'stripe');

    if (razorpay.length > 0) items.push(...(await this.razorpay(razorpay, now, notes)));
    if (stripe.length > 0) items.push(...(await this.stripe(stripe, notes)));
    for (const p of other) {
      items.push({
        bookingReference: p.booking?.reference ?? null,
        provider: p.provider,
        providerRef: p.providerRef,
        amountMinor: p.amountMinor,
        state: 'UNKNOWN',
        detail: null,
      });
    }
    if (other.length > 0)
      notes.push(`${other.length} payment(s) through a provider this check does not read.`);

    const sum = (state: ProviderFundsItem['state']) =>
      items.filter((i) => i.state === state).reduce((t, i) => t + i.amountMinor, 0);
    return {
      payoutId: payoutId ?? '',
      checkedAt: now.toISOString(),
      currency,
      settledMinor: sum('SETTLED'),
      pendingMinor: sum('PENDING'),
      unknownMinor: sum('UNKNOWN'),
      items,
      notes,
    };
  }

  private async get(url: string, auth: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: auth, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  private async razorpay(
    payments: Array<{
      providerRef: string | null;
      amountMinor: number;
      paidAt: Date | null;
      provider: string;
      booking: { reference: string | null } | null;
    }>,
    now: Date,
    notes: string[],
  ): Promise<ProviderFundsItem[]> {
    const keyId = this.config.get<string>('RAZORPAY_KEY_ID');
    const secret = this.config.get<string>('RAZORPAY_KEY_SECRET');
    const settled = new Map<string, string>();
    let complete = false;
    if (keyId && secret) {
      const auth = `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}`;
      const first = payments
        .map((p) => p.paidAt?.getTime())
        .filter((t): t is number => typeof t === 'number')
        .reduce((a, b) => Math.min(a, b), now.getTime());
      const start = Math.max(first, now.getTime() - MAX_DAYS * DAY_MS);
      try {
        // A settlement is reported on the day it is made, which is on or after the capture.
        for (let t = start; t <= now.getTime() + DAY_MS; t += DAY_MS) {
          const d = new Date(t);
          const body = (await this.get(
            `https://api.razorpay.com/v1/settlements/recon/combined?year=${d.getUTCFullYear()}&month=${d.getUTCMonth() + 1}&day=${d.getUTCDate()}&count=1000`,
            auth,
          )) as {
            items?: Array<{
              type?: string;
              entity_id?: string;
              settled?: boolean;
              settlement_id?: string;
            }>;
          };
          for (const item of body.items ?? []) {
            if (item.type === 'payment' && item.settled && item.entity_id) {
              settled.set(item.entity_id, item.settlement_id ?? 'settled');
            }
          }
        }
        complete = true;
      } catch (err) {
        this.logger.warn(`razorpay settlement recon unavailable: ${(err as Error).message}`);
        notes.push(
          'Razorpay did not answer the settlement report, so unsettled payments are shown as unknown.',
        );
      }
    } else {
      notes.push('No Razorpay keys are configured here, so its payments cannot be checked.');
    }
    return payments.map((p) => {
      const id = p.providerRef;
      const hit = id ? settled.get(id) : undefined;
      return {
        bookingReference: p.booking?.reference ?? null,
        provider: 'razorpay',
        providerRef: id,
        amountMinor: p.amountMinor,
        state: hit ? 'SETTLED' : complete && id ? 'PENDING' : 'UNKNOWN',
        detail: hit ?? null,
      };
    });
  }

  private async stripe(
    payments: Array<{
      providerRef: string | null;
      providerPaymentIntentId: string | null;
      amountMinor: number;
      provider: string;
      booking: { reference: string | null } | null;
    }>,
    notes: string[],
  ): Promise<ProviderFundsItem[]> {
    const secret = this.config.get<string>('STRIPE_SECRET_KEY');
    if (!secret) notes.push('No Stripe key is configured here, so its payments cannot be checked.');
    const auth = `Bearer ${secret}`;
    let failures = 0;
    const out: ProviderFundsItem[] = [];
    for (const p of payments) {
      const pi =
        p.providerPaymentIntentId ?? (p.providerRef?.startsWith('pi_') ? p.providerRef : null);
      let state: ProviderFundsItem['state'] = 'UNKNOWN';
      let detail: string | null = null;
      if (secret && pi) {
        try {
          const body = (await this.get(
            `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(pi)}?expand[]=latest_charge.balance_transaction`,
            auth,
          )) as {
            latest_charge?: { balance_transaction?: { status?: string; available_on?: number } };
          };
          const bt = body.latest_charge?.balance_transaction;
          if (bt?.status === 'available') state = 'SETTLED';
          else if (bt?.status === 'pending') state = 'PENDING';
          if (bt?.available_on)
            detail = new Date(bt.available_on * 1000).toISOString().slice(0, 10);
        } catch {
          failures += 1;
        }
      }
      out.push({
        bookingReference: p.booking?.reference ?? null,
        provider: 'stripe',
        providerRef: pi ?? p.providerRef,
        amountMinor: p.amountMinor,
        state,
        detail,
      });
    }
    if (failures > 0)
      notes.push(`Stripe did not answer for ${failures} payment(s); those are shown as unknown.`);
    return out;
  }
}
