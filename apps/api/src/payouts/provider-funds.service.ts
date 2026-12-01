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

  This answers, for one payout, which of its payments the provider has settled. GET requests to
  the provider only, no key ever logged or returned. The ONE thing it writes is the evidence: a
  `PaymentProviderSettlement` row for each payment the provider has just said is settled, so the
  answer is recorded once and not asked again (a settlement is final). Every payout - standard,
  early, manual or automatic - is prepared and recorded only against that evidence: the holding
  period is a policy, not proof that the money has arrived.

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

/** Payments that carry money a payout depends on: captured, whatever happened to them since. */
export const CAPTURED_PAYMENT_STATUSES = ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;

/** What the recorded evidence says about a set of payments, without asking anybody. */
export interface RecordedFunds {
  paymentCount: number;
  settledCount: number;
  requiredMinor: number;
  settledMinor: number;
  /** Not proven settled: pending at the provider, or never answered. */
  waitingMinor: number;
  /** Payments with no recorded settlement, for a refresh to ask about. */
  waitingPaymentIds: string[];
  /** Bookings carrying money with no captured payment on record at all: nothing to prove. */
  unbackedBookingCount: number;
  /** Every booking has a captured payment, and the provider has settled every one of them. */
  proven: boolean;
  /**
   * When the last waiting payment should settle, ESTIMATED from its capture date: two working
   * days (Monday to Friday; bank holidays are not known here). Null when nothing is waiting or no
   * capture date is on record. A guide for a person, never a reason to treat money as received.
   */
  expectedBy: string | null;
}

/** Capture date plus two working days (Mon-Fri), as YYYY-MM-DD. Bank holidays not known. */
export function estimatedSettlementDate(capturedAt: Date): string {
  const d = new Date(capturedAt.getTime());
  let added = 0;
  while (added < 2) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return d.toISOString().slice(0, 10);
}

/** In words, for a person: what is still missing before this money may be paid out. */
export function fundsWaitingMessage(
  currency: string,
  f: Omit<RecordedFunds, 'waitingPaymentIds'>,
): string {
  const cur = currency.toUpperCase();
  const parts: string[] = [];
  if (f.waitingMinor > 0 || f.settledCount < f.paymentCount) {
    parts.push(
      `the payment provider has not yet paid the platform for ${cur} ${(f.waitingMinor / 100).toFixed(2)} of it (${f.settledCount} of ${f.paymentCount} payments settled)`,
    );
  }
  if (f.unbackedBookingCount > 0) {
    parts.push(
      `${f.unbackedBookingCount} booking(s) in it have no captured payment on record to match`,
    );
  }
  if (parts.length === 0) parts.push('no captured payment on record matches it');
  const overdue = !!f.expectedBy && f.expectedBy < new Date().toISOString().slice(0, 10);
  const expected = !f.expectedBy
    ? ''
    : overdue
      ? ` It was expected by about ${f.expectedBy} and is overdue: check with the provider.`
      : ` Expected by about ${f.expectedBy} (estimate).`;
  return `Waiting for provider funds: ${parts.join(', and ')}. Razorpay usually settles two working days after a payment, Stripe when the balance becomes available.${expected}`;
}

/**
 * The recorded evidence alone, for a set of bookings: no provider is asked. Safe inside a
 * transaction (no network) and cheap enough for every page that lists payouts. A refresh
 * (`ProviderFundsService.forBookings` / `forPayout`) is what adds evidence.
 */
export async function recordedFunds(
  client: Pick<PrismaService, 'payment'>,
  bookingIds: string[],
): Promise<RecordedFunds> {
  const payments =
    bookingIds.length === 0
      ? []
      : await client.payment.findMany({
          where: {
            bookingId: { in: bookingIds },
            status: { in: CAPTURED_PAYMENT_STATUSES as unknown as never[] },
          },
          select: {
            id: true,
            bookingId: true,
            amountMinor: true,
            paidAt: true,
            createdAt: true,
            providerSettlement: { select: { paymentId: true } },
          },
        });
  const settled = payments.filter((p) => p.providerSettlement);
  const waiting = payments.filter((p) => !p.providerSettlement);
  const sum = (rows: typeof payments) => rows.reduce((t, p) => t + p.amountMinor, 0);
  const backed = new Set(payments.map((p) => p.bookingId));
  const unbackedBookingCount = new Set(bookingIds.filter((id) => !backed.has(id))).size;
  return {
    paymentCount: payments.length,
    settledCount: settled.length,
    requiredMinor: sum(payments),
    settledMinor: sum(settled),
    waitingMinor: sum(waiting),
    waitingPaymentIds: waiting.map((p) => p.id),
    unbackedBookingCount,
    proven: payments.length > 0 && waiting.length === 0 && unbackedBookingCount === 0,
    expectedBy: latestExpected(waiting),
  };
}

function latestExpected(waiting: Array<{ paidAt?: Date | null; createdAt?: Date | null }>) {
  let latest: Date | null = null;
  for (const p of waiting) {
    const at = p.paidAt ?? p.createdAt ?? null;
    if (at && (!latest || at > latest)) latest = at;
  }
  return latest ? estimatedSettlementDate(latest) : null;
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
        status: { in: CAPTURED_PAYMENT_STATUSES as unknown as never[] },
      },
      select: {
        id: true,
        provider: true,
        providerRef: true,
        providerPaymentIntentId: true,
        amountMinor: true,
        paidAt: true,
        booking: { select: { reference: true } },
        providerSettlement: { select: { settlementRef: true } },
      },
    });

    const notes: string[] = [];
    const items: ProviderFundsItem[] = [];
    // Already proven: a settlement is final, so the provider is not asked again.
    for (const p of payments.filter((x) => x.providerSettlement)) {
      items.push({
        bookingReference: p.booking?.reference ?? null,
        provider: p.provider,
        providerRef: p.providerRef,
        amountMinor: p.amountMinor,
        state: 'SETTLED',
        detail: p.providerSettlement?.settlementRef ?? null,
      });
    }
    const unproven = payments.filter((x) => !x.providerSettlement);
    const razorpay = unproven.filter((p) => p.provider === 'razorpay');
    const stripe = unproven.filter((p) => p.provider === 'stripe');
    const other = unproven.filter((p) => p.provider !== 'razorpay' && p.provider !== 'stripe');

    if (razorpay.length > 0) {
      const answers = await this.razorpay(razorpay, now, notes);
      items.push(...answers);
      await this.record(razorpay, answers, 'RAZORPAY_RECON');
    }
    if (stripe.length > 0) {
      const answers = await this.stripe(stripe, notes);
      items.push(...answers);
      await this.record(stripe, answers, 'STRIPE_BALANCE');
    }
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

  /** Ask the providers about exactly these payments, recording whatever they call settled. */
  async refreshPayments(paymentIds: string[], now = new Date()): Promise<void> {
    if (paymentIds.length === 0) return;
    const rows = await this.prisma.payment.findMany({
      where: { id: { in: paymentIds } },
      select: { bookingId: true, currency: true },
    });
    if (rows.length === 0) return;
    await this.forBookings(
      rows.map((r) => r.bookingId),
      rows[0].currency,
      now,
    );
  }

  /*
    Write the evidence for what a provider has just called settled. `answers[i]` is the answer for
    `payments[i]` (both provider readers keep the order). Insert-only and idempotent on the payment
    id, so two refreshes racing write one row. A failure to record is logged and swallowed: the
    answer shown is still right, and the next check simply asks again.
  */
  private async record(
    payments: Array<{ id: string; provider: string }>,
    answers: ProviderFundsItem[],
    source: 'RAZORPAY_RECON' | 'STRIPE_BALANCE',
  ): Promise<void> {
    const data = payments
      .map((p, i) => ({ p, a: answers[i] }))
      .filter(({ a }) => a?.state === 'SETTLED')
      .map(({ p, a }) => ({
        paymentId: p.id,
        provider: p.provider,
        settlementRef: a.detail,
        amountMinor: a.amountMinor,
        source,
      }));
    if (data.length === 0) return;
    try {
      await this.prisma.paymentProviderSettlement.createMany({ data, skipDuplicates: true });
    } catch (err) {
      this.logger.warn(`provider settlement evidence not recorded: ${(err as Error).message}`);
    }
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
