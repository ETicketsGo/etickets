import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { StripeTreasuryClient, type StripePayoutSnapshot } from './stripe-treasury.client';
import { bankPayoutStateFor, type BankPayoutState } from './platform-earnings-rules';

/** How far back the reconciliation looks for organizer bank payouts. */
const LOOKBACK_DAYS = 45;

interface StripePayoutObject {
  id: string;
  amount?: number;
  currency?: string;
  status?: string | null;
  automatic?: boolean;
  arrival_date?: number | null;
  created?: number;
  failure_code?: string | null;
  failure_message?: string | null;
}

/**
 * The bank step after a transfer: payouts from an organizer's connected Stripe account to the
 * organizer's own bank. A transfer (tr_) is money in the organizer's Stripe account, not in their
 * bank; Stripe then pays it out on the account's own schedule. This records those payouts (Connect
 * webhooks payout.* with event.account, and a reconciliation read for missed webhooks) and works
 * out, per settlement, which payout carried its transfer.
 *
 * Reads Stripe; never moves money. Settlement status is not touched: a settlement is PAID when its
 * transfer is confirmed (#828). The bank step is shown beside it.
 */
@Injectable()
export class ConnectedPayoutsService {
  private readonly logger = new Logger(ConnectedPayoutsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeTreasuryClient,
  ) {}

  /** payout.* webhook for a connected account. */
  async onConnectedPayoutEvent(accountId: string, p: StripePayoutObject): Promise<'processed'> {
    await this.record(accountId, {
      id: p.id,
      amountMinor: p.amount ?? 0,
      currency: (p.currency ?? 'usd').toLowerCase(),
      status: p.status ?? 'pending',
      automatic: p.automatic ?? true,
      arrivalDate: p.arrival_date ? new Date(p.arrival_date * 1000) : null,
      createdAt: p.created ? new Date(p.created * 1000) : new Date(),
      failureCode: p.failure_code ?? null,
      failureMessage: p.failure_message ?? null,
      metadata: {},
    });
    return 'processed';
  }

  /** Upsert one payout and, once it is paid or on its way, read which transfers it carried. */
  async record(accountId: string, p: StripePayoutSnapshot): Promise<void> {
    const account = await this.prisma.organizerPaymentAccount.findFirst({
      where: { provider: 'stripe', providerAccountId: accountId },
      select: { organizationId: true },
    });
    const data = {
      connectedAccountId: accountId,
      organizationId: account?.organizationId ?? null,
      amountMinor: p.amountMinor,
      currency: p.currency.toLowerCase(),
      status: p.status,
      automatic: p.automatic,
      arrivalDate: p.arrivalDate,
      paidAt: p.status === 'paid' ? (p.arrivalDate ?? new Date()) : null,
      failureCode: p.failureCode,
      failureMessage: p.failureMessage?.slice(0, 500) ?? null,
      providerCreatedAt: p.createdAt,
    };
    const row = await this.prisma.connectedAccountPayout.upsert({
      where: { providerPayoutId: p.id },
      create: { providerPayoutId: p.id, ...data },
      update: data,
    });
    if (!row.itemsReadAt && p.amountMinor > 0) {
      try {
        const ids = await this.stripe.connectedPayoutTransferIds(accountId, p.id, p.automatic);
        await this.prisma.connectedAccountPayout.update({
          where: { id: row.id },
          data: { transferIds: ids ?? [], itemsReadAt: new Date() },
        });
      } catch (err) {
        // Retried by the next reconciliation (itemsReadAt stays null).
        this.logger.warn(`payout ${p.id} items not read: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Missed-webhook recovery: for every connected account that received a confirmed transfer in
   * the lookback window and whose transfer no payout carries yet, list its recent payouts.
   */
  async reconcile(now = new Date(), limit = 25): Promise<{ accounts: number; payouts: number }> {
    if (!this.stripe.configured) return { accounts: 0, payouts: 0 };
    const since = new Date(now.getTime() - LOOKBACK_DAYS * 24 * 3600 * 1000);
    const transferred = await this.prisma.settlement.findMany({
      where: {
        provider: 'stripe',
        providerTransferId: { not: null },
        connectedAccountId: { not: null },
        transferConfirmedAt: { gte: since },
      },
      select: { providerTransferId: true, connectedAccountId: true, transferConfirmedAt: true },
    });
    const carried = new Set(
      (
        await this.prisma.connectedAccountPayout.findMany({
          where: {
            status: { in: ['paid'] },
            transferIds: { hasSome: transferred.map((t) => t.providerTransferId!) },
          },
          select: { transferIds: true },
        })
      ).flatMap((p) => p.transferIds),
    );
    const accounts = new Map<string, Date>();
    for (const t of transferred) {
      if (carried.has(t.providerTransferId!)) continue;
      const prev = accounts.get(t.connectedAccountId!);
      if (!prev || t.transferConfirmedAt! < prev) {
        accounts.set(t.connectedAccountId!, t.transferConfirmedAt!);
      }
    }
    let payouts = 0;
    for (const [acct, from] of [...accounts.entries()].slice(0, limit)) {
      try {
        const list = await this.stripe.listConnectedPayouts(acct, from);
        for (const p of list) {
          await this.record(acct, p);
          payouts += 1;
        }
      } catch (err) {
        this.logger.warn(`payouts of ${acct} could not be read: ${(err as Error).message}`);
      }
    }
    // Payouts whose items could not be read before.
    const unread = await this.prisma.connectedAccountPayout.findMany({
      where: { itemsReadAt: null, amountMinor: { gt: 0 } },
      take: limit,
    });
    for (const r of unread) {
      try {
        const ids = await this.stripe.connectedPayoutTransferIds(
          r.connectedAccountId,
          r.providerPayoutId,
          r.automatic,
        );
        await this.prisma.connectedAccountPayout.update({
          where: { id: r.id },
          data: { transferIds: ids ?? [], itemsReadAt: new Date() },
        });
      } catch {
        /* next run */
      }
    }
    return { accounts: accounts.size, payouts };
  }

  /** The bank step of each settlement, keyed by settlement id. */
  async bankStates(
    settlements: Array<{
      id: string;
      providerTransferId: string | null;
      transferConfirmedAt: Date | null;
      connectedAccountId: string | null;
    }>,
  ): Promise<Map<string, BankPayoutState>> {
    const ids = settlements.map((s) => s.providerTransferId).filter((x): x is string => !!x);
    const payouts = ids.length
      ? await this.prisma.connectedAccountPayout.findMany({
          where: { transferIds: { hasSome: ids } },
          select: {
            providerPayoutId: true,
            status: true,
            arrivalDate: true,
            paidAt: true,
            failureCode: true,
            failureMessage: true,
            transferIds: true,
            providerCreatedAt: true,
          },
        })
      : [];
    const out = new Map<string, BankPayoutState>();
    for (const s of settlements) {
      out.set(s.id, bankPayoutStateFor(s.providerTransferId, !!s.transferConfirmedAt, payouts));
    }
    return out;
  }
}
