import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { providerTimeouts } from '../provider/provider-timeouts';
import { stripeTransferFailure } from '../provider/reversal-outcome';

export interface PlatformBalanceLine {
  currency: string;
  availableMinor: number;
  pendingMinor: number;
  /** Available amount per payment source type (card, bank_account, ...). */
  availableBySource: Record<string, number>;
}

export interface StripePayoutSnapshot {
  id: string;
  amountMinor: number;
  currency: string;
  status: string;
  automatic: boolean;
  arrivalDate: Date | null;
  createdAt: Date;
  failureCode: string | null;
  failureMessage: string | null;
  metadata: Record<string, string>;
}

export type PlatformPayoutOutcome =
  | { kind: 'ACCEPTED'; payout: StripePayoutSnapshot }
  | { kind: 'REFUSED'; code: string; message: string }
  | { kind: 'INDETERMINATE' };

/**
 * The Stripe calls the platform earnings sweep and the bank-payout tracking need, and nothing
 * else: the platform balance, the platform payout schedule, payouts from the PLATFORM balance to
 * the company bank, and reads of connected-account payouts. It cannot create a transfer, refund or
 * reversal, so nothing here can move organizer money to anyone.
 *
 * Built lazily from STRIPE_SECRET_KEY; `configured` is false without it.
 */
@Injectable()
export class StripeTreasuryClient {
  private client: Stripe | null = null;

  constructor(private readonly config: ConfigService) {}

  get configured(): boolean {
    return !!this.config.get<string>('STRIPE_SECRET_KEY');
  }

  get testMode(): boolean {
    return (this.config.get<string>('STRIPE_SECRET_KEY') ?? '').startsWith('sk_test_');
  }

  private stripe(): Stripe {
    if (this.client) return this.client;
    const key = this.config.get<string>('STRIPE_SECRET_KEY');
    if (!key) throw new Error('STRIPE_SECRET_KEY is not configured');
    const t = providerTimeouts(this.config);
    const apiVersion = this.config.get<string>('STRIPE_API_VERSION');
    this.client = new Stripe(key, {
      typescript: true,
      timeout: t.moneyMs,
      maxNetworkRetries: t.stripeMaxNetworkRetries,
      ...(apiVersion ? { apiVersion: apiVersion as Stripe.StripeConfig['apiVersion'] } : {}),
    });
    return this.client;
  }

  /** The platform's own balance, per currency. */
  async balance(): Promise<PlatformBalanceLine[]> {
    const b = await this.stripe().balance.retrieve();
    const lines = new Map<string, PlatformBalanceLine>();
    const line = (currency: string) => {
      const c = currency.toLowerCase();
      if (!lines.has(c)) {
        lines.set(c, { currency: c, availableMinor: 0, pendingMinor: 0, availableBySource: {} });
      }
      return lines.get(c)!;
    };
    for (const a of b.available ?? []) {
      const l = line(a.currency);
      l.availableMinor += a.amount;
      for (const [k, v] of Object.entries(a.source_types ?? {})) {
        if (typeof v === 'number') l.availableBySource[k] = (l.availableBySource[k] ?? 0) + v;
      }
    }
    for (const p of b.pending ?? []) line(p.currency).pendingMinor += p.amount;
    return [...lines.values()];
  }

  /** The platform payout schedule interval: manual | daily | weekly | monthly. */
  async platformPayoutInterval(): Promise<string> {
    const s = await this.stripe().balanceSettings.retrieve();
    return s.payments?.payouts?.schedule?.interval ?? 'unknown';
  }

  /** Pay out from the PLATFORM balance to the platform's default bank account. */
  async createPlatformPayout(input: {
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
    sourceType: string | null;
    metadata: Record<string, string>;
  }): Promise<PlatformPayoutOutcome> {
    try {
      const p = await this.stripe().payouts.create(
        {
          amount: input.amountMinor,
          currency: input.currency,
          description: 'ETicketsGo earnings',
          metadata: input.metadata,
          ...(input.sourceType
            ? { source_type: input.sourceType as Stripe.PayoutCreateParams.SourceType }
            : {}),
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return { kind: 'ACCEPTED', payout: snapshot(p) };
    } catch (err) {
      // Same classification as transfers: only Stripe's own refusals prove nothing moved.
      const o = stripeTransferFailure(err);
      if (o.kind === 'REFUSED') return { kind: 'REFUSED', code: o.code, message: o.message };
      return { kind: 'INDETERMINATE' };
    }
  }

  /**
   * READ ONLY. Where a PaymentIntent stands at Stripe, and how much of it was refunded: what a
   * reviewer compares with our Payment before closing a stuck webhook event about it.
   */
  async paymentIntentState(
    id: string,
  ): Promise<{ status: string; amountReceivedMinor: number; amountRefundedMinor: number }> {
    const pi = await this.stripe().paymentIntents.retrieve(id, { expand: ['latest_charge'] });
    const charge = typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    return {
      status: pi.status,
      amountReceivedMinor: pi.amount_received ?? 0,
      amountRefundedMinor: charge?.amount_refunded ?? 0,
    };
  }

  /** READ ONLY. A transfer's amount and how much of it was reversed. */
  async transferState(id: string): Promise<{ amountMinor: number; amountReversedMinor: number }> {
    const t = await this.stripe().transfers.retrieve(id);
    return { amountMinor: t.amount, amountReversedMinor: t.amount_reversed ?? 0 };
  }

  /** READ ONLY. A dispute's status at Stripe (needs_response, under_review, won, lost, ...). */
  async disputeStatus(id: string): Promise<string> {
    return (await this.stripe().disputes.retrieve(id)).status;
  }

  async getPlatformPayout(id: string): Promise<StripePayoutSnapshot> {
    return snapshot(await this.stripe().payouts.retrieve(id));
  }

  /** Platform payouts created since `since`, to find one whose answer was lost (by metadata key). */
  async findPlatformPayoutByKey(key: string, since: Date): Promise<StripePayoutSnapshot | null> {
    const list = await this.stripe().payouts.list({
      created: { gte: Math.floor(since.getTime() / 1000) - 3600 },
      limit: 100,
    });
    const hit = list.data.find((p) => p.metadata?.etg_sweep_key === key);
    return hit ? snapshot(hit) : null;
  }

  /** Recent payouts of one connected account to its bank. */
  async listConnectedPayouts(accountId: string, since: Date): Promise<StripePayoutSnapshot[]> {
    const list = await this.stripe().payouts.list(
      { created: { gte: Math.floor(since.getTime() / 1000) }, limit: 50 },
      { stripeAccount: accountId },
    );
    return list.data.map(snapshot);
  }

  /**
   * The platform transfers (tr_) one connected-account payout carried. Stripe lists a payout's
   * balance transactions for AUTOMATIC payouts only; for a manual one this returns null (unknown).
   * A transfer arrives in the connected account as a payment (py_) whose `source_transfer` is it.
   */
  async connectedPayoutTransferIds(
    accountId: string,
    payoutId: string,
    automatic: boolean,
  ): Promise<string[] | null> {
    if (!automatic) return null;
    const ids = new Set<string>();
    const iter = this.stripe().balanceTransactions.list(
      { payout: payoutId, limit: 100, expand: ['data.source'] },
      { stripeAccount: accountId },
    );
    let seen = 0;
    for await (const t of iter) {
      if (++seen > 2000) break;
      const src = t.source as unknown;
      if (!src || typeof src !== 'object') continue;
      const o = src as { object?: string; id?: string; source_transfer?: unknown };
      if (o.object === 'transfer' && o.id) ids.add(o.id);
      const st = o.source_transfer;
      if (typeof st === 'string') ids.add(st);
      else if (st && typeof st === 'object' && typeof (st as { id?: unknown }).id === 'string') {
        ids.add((st as { id: string }).id);
      }
    }
    return [...ids];
  }
}

function snapshot(p: Stripe.Payout): StripePayoutSnapshot {
  return {
    id: p.id,
    amountMinor: p.amount,
    currency: p.currency,
    status: p.status,
    automatic: p.automatic,
    arrivalDate: p.arrival_date ? new Date(p.arrival_date * 1000) : null,
    createdAt: new Date(p.created * 1000),
    failureCode: p.failure_code ?? null,
    failureMessage: p.failure_message ?? null,
    metadata: (p.metadata ?? {}) as Record<string, string>,
  };
}
