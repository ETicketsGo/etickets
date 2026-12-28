import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import { OrgAccessService } from '../../tenancy/org-access.service';
import type { RequestUser } from '../../common/decorators';
import {
  organizerPayoutState,
  payoutSetupStatus,
  type OrganizerPayoutState,
  type PayoutSetupStatus,
} from './automatic-payout-rules';
import { ConnectedPayoutsService } from '../treasury/connected-payouts.service';
import type { BankPayoutState } from '../treasury/platform-earnings-rules';

const VIEW_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];

/** One provider's payout setup, for the organizer onboarding checklist. */
export interface PayoutSetupProvider {
  provider: 'stripe' | 'razorpay';
  /** NOT_STARTED | IN_PROGRESS | ACTION_REQUIRED | VERIFIED. */
  status: PayoutSetupStatus;
  /** What is still missing, in provider field names (never personal data). */
  requirementsDue: string[];
  /** Whether automatic payouts are on for this organizer with this provider. */
  automaticPayouts: boolean;
  /**
   * How to start or continue provider onboarding: the API route the organizer console calls.
   * Stripe returns a hosted onboarding URL; Razorpay creates the linked account from the
   * organizer's saved legal and bank details.
   */
  start: { method: 'POST'; path: string };
}

export interface PayoutSetupReadModel {
  organizationId: string;
  /** Platform switch: automatic payouts can run at all in this environment. */
  automaticPayoutsAvailable: boolean;
  providers: PayoutSetupProvider[];
}

export interface OrganizerSettlementRow {
  settlementId: string;
  eventId: string;
  eventTitle: string;
  currency: string;
  mode: 'MANUAL' | 'AUTOMATIC';
  state: OrganizerPayoutState;
  /** Organizer's share of sales, minus refunds and lost disputes. */
  owedMinor: number;
  /** What the provider confirmed reached the organizer's provider account, net of reversals. */
  paidMinor: number;
  /** Paid out, then taken back from the provider account for refunds or lost disputes. */
  takenBackMinor: number;
  /**
   * Below the provider's minimum transfer (Rs 1), so carried: added to the organizer's next
   * below-minimum transfer once the carried total reaches the minimum.
   */
  carriedMinor: number;
  /** A carried amount that has since been paid inside a later transfer. */
  carriedPaidMinor: number;
  paidAt: string | null;
  nextTryAt: string | null;
  /**
   * The bank step, separate from the transfer: a PAID settlement is in the organizer's Stripe
   * account; this says whether Stripe has paid it on to their bank (and when), or that it failed.
   * Stripe only; null for Razorpay.
   */
  bank: BankPayoutState | null;
}

/**
 * The organizer's read-only view of automatic payouts: their provider setup and the state of each
 * event's money. Reads only; tenancy is checked on every call (assertMember).
 */
@Injectable()
export class OrganizerPayoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly config: ConfigService,
    // Optional so a hand-built instance in a unit test needs no Stripe reader.
    @Optional() private readonly bankPayouts?: ConnectedPayoutsService,
  ) {}

  private get available(): boolean {
    const on = (k: string) => {
      const raw = this.config.get<string | boolean>(k);
      return raw === true || raw === 'true';
    };
    return on('PAYOUT_EXECUTION_ENABLED') && on('AUTOMATIC_PAYOUTS_ENABLED');
  }

  async setup(user: RequestUser, organizationId: string): Promise<PayoutSetupReadModel> {
    await this.access.assertMember(user, organizationId, VIEW_ROLES);
    const accounts = await this.prisma.organizerPaymentAccount.findMany({
      where: { organizationId, provider: { in: ['stripe', 'razorpay'] } },
      select: {
        provider: true,
        providerAccountId: true,
        onboardingStatus: true,
        payoutsEnabled: true,
        requirementsDue: true,
        automaticPayoutsAt: true,
      },
    });
    const base = `/api/organizers/${organizationId}/payments`;
    const providers: PayoutSetupProvider[] = (['stripe', 'razorpay'] as const).map((provider) => {
      const a = accounts.find((x) => x.provider === provider) ?? null;
      return {
        provider,
        status: payoutSetupStatus(provider, a),
        requirementsDue: a?.requirementsDue ?? [],
        automaticPayouts: !!a?.automaticPayoutsAt,
        start:
          provider === 'stripe'
            ? { method: 'POST', path: `${base}/stripe/onboarding-link` }
            : { method: 'POST', path: `${base}/razorpay/linked-account` },
      };
    });
    return { organizationId, automaticPayoutsAvailable: this.available, providers };
  }

  async settlements(user: RequestUser, organizationId: string): Promise<OrganizerSettlementRow[]> {
    await this.access.assertMember(user, organizationId, VIEW_ROLES);
    const rows = await this.prisma.settlement.findMany({
      where: { organizationId, payoutMode: 'AUTOMATIC' },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        eventId: true,
        currency: true,
        payoutMode: true,
        status: true,
        grossSalesMinor: true,
        refundsMinor: true,
        disputesMinor: true,
        transferredMinor: true,
        releasedMinor: true,
        transferConfirmedAt: true,
        owedBelowMinimumMinor: true,
        carryPaidAt: true,
        nextAutoAttemptAt: true,
        blockedReason: true,
        releasedAt: true,
        provider: true,
        providerTransferId: true,
        connectedAccountId: true,
        event: { select: { title: true, status: true, cancelledAt: true } },
      },
    });
    const bank = this.bankPayouts
      ? await this.bankPayouts.bankStates(rows.filter((r) => r.provider === 'stripe'))
      : new Map<string, BankPayoutState>();
    return rows.map((s) => {
      const state = organizerPayoutState({
        payoutMode: s.payoutMode,
        status: s.status,
        transferConfirmedAt: s.transferConfirmedAt,
        nextAutoAttemptAt: s.nextAutoAttemptAt,
        eventCancelled: !!s.event?.cancelledAt || s.event?.status === 'CANCELLED',
        blockedReason: s.blockedReason,
      });
      return {
        settlementId: s.id,
        eventId: s.eventId,
        eventTitle: s.event?.title ?? '',
        currency: s.currency.toUpperCase(),
        mode: s.payoutMode,
        state,
        owedMinor: Math.max(0, s.grossSalesMinor - s.refundsMinor - s.disputesMinor),
        paidMinor: state === 'PAID' ? s.transferredMinor : 0,
        takenBackMinor: state === 'PAID' ? Math.max(0, s.releasedMinor - s.transferredMinor) : 0,
        // Still carried (added to a later payout once the carried total reaches Rs 1), or paid.
        carriedMinor: s.carryPaidAt ? 0 : s.owedBelowMinimumMinor,
        carriedPaidMinor: s.carryPaidAt ? s.owedBelowMinimumMinor : 0,
        paidAt: state === 'PAID' ? (s.transferConfirmedAt?.toISOString() ?? null) : null,
        nextTryAt: s.nextAutoAttemptAt?.toISOString() ?? null,
        bank: s.provider === 'stripe' ? (bank.get(s.id) ?? { state: 'NOT_TRANSFERRED' }) : null,
      };
    });
  }
}
