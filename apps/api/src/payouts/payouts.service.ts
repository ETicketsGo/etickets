import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import {
  BookingStatus,
  buildProviderEntries,
  currencyForCountry,
  DisputeStatus,
  EventStatus,
  marketFor,
  NotificationType,
  PayoutStatus,
  RefundStatus,
  Role,
  summarizeProviderEntries,
  type PayoutProviderEntry,
  type PayoutProviderSummary,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import { AdminAudienceService } from '../notifications/admin-audience.service';
import {
  SUSPENDED_PAYOUT_MESSAGE,
  assertOrganizationMayMoveMoney,
} from './organization-money-gate';
import type { RequestUser } from '../common/decorators';
import { PayoutSettingsService } from './payout-settings.service';
import { derivePayoutAccountState, type PayoutAccountState } from './payout-account-state';
import {
  SOLE_OPERATOR_UNMET_MESSAGES,
  payoutDestinationVerdict,
  soleOperatorUnmet,
  verifierMayNotPay,
  type SoleOperatorUnmet,
} from './payout-account-safety';
import { OpsAlertService } from '../ops/alerts/ops-alert.service';
import { lockPayoutGeneration } from './payout-generate-lock';
import {
  ProviderFundsService,
  fundsWaitingMessage,
  recordedFunds,
  type RecordedFunds,
} from './provider-funds.service';
import {
  EXTERNAL_METHOD_LABEL,
  RECEIPT_MAX_BYTES,
  detectReceiptType,
  maskBeneficiaryAccount,
  referenceKey,
  safeFileName,
  sha256Hex,
  type ExternalPayoutInput,
} from './external-payout';

/** `RecordedFunds` as it leaves the server: totals, no payment ids. */
export type PayoutFunds = Omit<RecordedFunds, 'waitingPaymentIds'>;

/** Inside a preparation: some payments are unproven; ask the provider once, then try again. */
class FundsRefreshNeeded extends Error {
  constructor(readonly paymentIds: string[]) {
    super('provider funds need a refresh');
  }
}
import { HOLDS_BOOKING_WHERE } from '../refunds/cancellation-cost-rules';
import {
  calculateCurrencySettlement,
  organizerShareOfLostDispute,
  organizerShareOfRefund,
  organizerCostOf,
  REFUND_ORGANIZER_COST_SELECT,
  type CurrencySettlement,
} from './currency-settlement.calculator';
import {
  allocateCurrencySettlement,
  allocatedNet,
  type AllocationDraft,
} from './payout-allocation';

/*
  Re-exported from here because this is where it has always been imported from. The definition
  moved to the calculator so the arithmetic and its result shape live together.
*/
export type { CurrencySettlement } from './currency-settlement.calculator';

/**
 * Payouts that still stand, and so mark revenue as settled.
 *
 * A FAILED payout paid nothing, so the revenue it covered is still owed and must be picked up
 * by the next one. Counting it here would move the cursor past money nobody received.
 */
/** A dispute still being decided: the booking is held until it is. */
const OPEN_DISPUTE_STATUSES = [DisputeStatus.NEEDS_RESPONSE, DisputeStatus.UNDER_REVIEW] as const;

const STANDING_PAYOUT_STATUSES = [
  PayoutStatus.PENDING,
  PayoutStatus.SCHEDULED,
  PayoutStatus.PAID,
] as const;

/** Where an event's own payouts stopped, for one currency — revenue an org-wide payout skips. */
interface EventSettled {
  eventId: string;
  currency: string;
  until: Date;
}

/**
 * An event whose revenue is finished but not yet releasable, and when it will be.
 *
 * Reported rather than silently dropped: "there is no new revenue to settle" is a lie when
 * the organizer can see the sales on their dashboard, and an organizer who is not told why
 * opens a support ticket instead.
 */
export interface HeldRevenue {
  eventId: string;
  eventTitle: string;
  currency: string;
  /** Held after refunds: sold minus the COMPLETED refunds against it. See `heldRevenue()`. */
  grossMinor: number;
  /** The COMPLETED refunds already netted off `grossMinor`, so the two can be reconciled. */
  refundedMinor: number;
  /** When the hold expires: the last session's end plus the event's holding period. */
  payableFrom: Date;
  /** The holding period that applies to this event, in days. */
  holdDays: number;
  /** Where it came from: the event's own override, or the organizer's terms. */
  holdSource: 'event' | 'terms';
  /** Why an admin set the event's own holding period, when it has one. */
  holdReason: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Every value an event's own holding period may take (0-30 days). Mirrors the DB CHECK. */
export const EVENT_HOLD_DAYS = Array.from({ length: 31 }, (_, d) => d);

/** One currency's finance picture. Currencies never combine. */
export interface PayoutSummaryCurrency {
  currency: string;
  gross: number;
  discount: number;
  bookingFee: number;
  paymentFee: number;
  organizerFee: number;
  refund: number;
  /** What a payout raised right now would come to. May be negative. */
  net: number;
  /**
   * Whether the payment provider has paid the platform for the money in `net` (recorded
   * evidence only; nothing is asked). Null when `net` sends nothing.
   */
  funds: PayoutFunds | null;
  /**
   * What may actually be prepared now: `net` once the provider has settled every payment in it,
   * otherwise 0. Earned, past the holding period and READY are three different things.
   */
  ready: number;
  /** Of `paid`, what was paid outside the console and recorded afterwards. */
  paidExternally: number;
  /** Already paid out, from Payout rows in PAID. */
  paid: number;
  /** Committed but not yet paid, from Payout rows in PENDING or SCHEDULED. */
  pending: number;
  /** Revenue that exists and is not yet eligible. */
  held: number;
  /**
   * Sold online for events that were CANCELLED, after completed refunds: owed back to buyers and
   * never paid out. The Overview counts it in gross sales, so without it the two screens cannot be
   * reconciled. See `notPaidOut()`.
   */
  cancelled: number;
  /**
   * Cash taken at the venue for bookings that still stand, after completed refunds. The organizer
   * already holds it. A cancelled cash booking is never in here: see `cashToReturn`.
   */
  cash: number;
  /**
   * Cash taken at the venue for bookings cancelled since and not yet handed back. The organizer
   * holds it, but it is the buyer's. Once handed back it is in no Finance figure, and the
   * Overview's net leaves it out too (`OrganizerCurrencyRevenue.cashGivenBackMinor`).
   */
  cashToReturn: number;
  /**
   * The organizer fee on the bookings behind `held`, `cancelled`, `cash` and `cashToReturn`, and on
   * cash already handed back, which are all stated before it (the Overview's fee total counts every
   * confirmed booking). Taking it off is what makes them add up with the after-fee figures.
   */
  feeNotDeducted: number;
}

/** The organizer's money, read only. See `PayoutsService.summary`. */
export interface PayoutSummary {
  organizationId: string;
  eventId: string | null;
  asOf: string;
  holdDays: number;
  currencies: PayoutSummaryCurrency[];
  /**
   * Money this summary deliberately does NOT account for.
   *
   * ── WHY A FINANCE SCREEN HAS TO SAY THIS ───────────────────────────────────────
   * Events whose money a provider transfer has already claimed are excluded from every figure
   * here, which is correct - counting them would pay the same revenue twice. But for an
   * organization settled mainly through a connected provider, the honest consequence is that
   * these totals understate what they have earned, possibly to zero.
   *
   * A finance page showing a confident zero to somebody who has been paid thousands is worse
   * than showing nothing. So the exclusion is reported rather than left to be inferred, and the
   * console says so in words.
   */
  excluded: {
    /** Events settled on the provider-transfer path and therefore absent from the figures. */
    providerSettledEvents: number;
  };
  /**
   * Payment processing on cancelled bookings, per currency: the provider's actual fee on payments
   * whose cancellation THIS organizer bears (they cancelled, or an admin cancelled because of
   * them). `chargedMinor` is already inside `refund` and the payouts (one rule,
   * `organizerShareOfRefund`); `pending` bookings are held out of payouts until the provider's
   * figure arrives or an admin decides who bears it.
   */
  cancellationCosts: { currency: string; chargedMinor: number; pending: number }[];
  heldRevenue: {
    eventId: string;
    eventTitle: string;
    currency: string;
    /** Held after refunds (sold minus `refundedMinor`). */
    grossMinor: number;
    refundedMinor: number;
    payableFrom: string;
    /** The holding period that applies, where it came from, and an admin's reason for it. */
    holdDays: number;
    holdSource: 'event' | 'terms';
    holdReason: string | null;
  }[];
}

/**
 * Settlement statuses that have CLAIMED an event's money on the provider-transfer path.
 *
 * ── WHY THE TWO SYSTEMS HAVE TO KNOW ABOUT EACH OTHER ──────────────────────────────
 * This platform can pay an organizer two ways: this ledger, which records what is owed and
 * is settled by a bank transfer somebody makes by hand, and `Settlement`, which moves money
 * through Stripe or Razorpay Route. Nothing connected them. With both live, an event's
 * revenue could be transferred by the provider AND recorded as owed here, and the second
 * payment would look exactly like the first.
 *
 * Route is off by default, so today only this ledger runs — which is precisely when the
 * guard is cheap to add. Once money has moved through a provider, it is off the table here.
 *
 * ── WHY `REVERSED` IS HERE, WHICH LOOKS WRONG ──────────────────────────────────────
 * A reversed transfer means money went to the organizer and came back. The tempting reading is
 * that the organizer is now unpaid, so this ledger should pay them — and that reading is how an
 * ordinary partial refund could pay the same revenue twice.
 *
 * `REVERSED` says money came back. It does NOT say WHY. An administrative correction leaves the
 * organizer genuinely unpaid; a customer refund means the revenue no longer exists and nobody
 * should pay it again. The status cannot tell those apart, and the difference decides whether a
 * payment is owed or duplicated.
 *
 * So the default is the conservative one: a reversed event stays claimed, this ledger will not
 * pay it, and nobody is paid twice. The cost is that a genuinely unpaid organizer waits for a
 * person to say so — which is the right way round when the alternative is paying twice by
 * accident. Releasing it will require an explicit recorded disposition, never an inference from
 * provider status.
 */
export const SETTLEMENT_CLAIMED_STATUSES = [
  'TRANSFER_PROCESSING',
  'TRANSFERRED',
  'PARTIALLY_REFUNDED',
  'REVERSED',
];

/**
 * The settlements whose event a provider path owns, as a Prisma condition.
 *
 * A settlement in AUTOMATIC mode owns its event from the moment it is created - while the money
 * is still held, not only once a transfer was made. Otherwise the manual ledger could raise a
 * payout for an automatic event during the hold and the provider would then pay it again. One
 * definition, used by the payout generator, `markPaid` and `eventMembership`, so the two paths
 * can never disagree about who pays an event.
 */
export function providerClaimedSettlementWhere(): Prisma.SettlementWhereInput {
  return {
    OR: [{ status: { in: SETTLEMENT_CLAIMED_STATUSES as never[] } }, { payoutMode: 'AUTOMATIC' }],
  };
}

/**
 * What one settlement pass produced: the money, and which bookings it is made of.
 *
 * Returned together deliberately. If a caller could obtain the totals without the allocations it
 * would be able to write a payout with no explanation, which is the state this work exists to
 * end.
 */
interface SettleResult {
  settlements: CurrencySettlement[];
  /** Keyed by the payout currency, case already folded as the calculator folds it. */
  allocations: Map<string, AllocationDraft[]>;
}

/**
 * Which events' revenue may be paid out at `until`: finished (COMPLETED/ARCHIVED, never
 * cancelled) and past the holding period - the event's own override (0-30 days) or the
 * organizer's terms. Shared by the payout ledger and the automatic provider release, so both
 * paths wait for exactly the same rule.
 */
export function payableEventWhere(until: Date, holdDays: number): Prisma.EventWhereInput {
  const cutoff = (days: number) => new Date(until.getTime() - days * 24 * 60 * 60 * 1000);
  return {
    status: { in: [EventStatus.COMPLETED, EventStatus.ARCHIVED] },
    /*
      A CANCELLED event that was later archived is still a show that never ran: its money is
      owed back, never paid out. Archiving records cancelledAt (when an old cancellation had
      none), so this one clause keeps it out of totals, allocations and the held list alike.
    */
    cancelledAt: null,
    /*
      No session ending after the cutoff: the run is over AND the hold has expired. Written
      as `none` rather than comparing a stored "last session" so an added date extends the
      hold by itself.

      An event can carry its own holding period (`payoutHoldDays`, 0-30, set by an admin with
      a reason). It is one clause per possible value rather than a second query, so this stays
      ONE filter that the totals, the allocations, the refunds and the held list all share.
    */
    OR: [
      { payoutHoldDays: null, sessions: { none: { endsAt: { gt: cutoff(holdDays) } } } },
      /*
        `not: null` is load-bearing. This filter is also used under NOT (the held list), and in
        SQL `NULL = 0` is unknown, not false: without the explicit IS NOT NULL an event with no
        override of its own made the whole clause unknown, NOT of unknown is unknown, and the
        event vanished from the held list for the first two days after its show.
      */
      ...EVENT_HOLD_DAYS.map((days) => ({
        payoutHoldDays: { equals: days, not: null },
        sessions: { none: { endsAt: { gt: cutoff(days) } } },
      })),
    ],
  };
}

/**
 * The ONE `eventId` condition for a payout query: the event asked for, minus any event a provider
 * transfer has claimed.
 *
 * These two rules used to be separate object spreads, `...(eventId ? { eventId } : {})` and
 * `...(claimed.length ? { eventId: { notIn: claimed } } : {})`. Both write the key `eventId`, so
 * when both applied the second replaced the first. `settlementScope` narrows the claimed list to
 * the requested event, so an event-scoped request for a claimed event became "every event EXCEPT
 * that one": a payout labelled with the claimed event, built from the organization's other
 * events, which were then paid again by their own payouts.
 *
 * Prisma accepts `equals` and `notIn` together on one filter, and both must hold.
 */
export function eventIdFilter(
  eventId: string | undefined,
  transferredEventIds: string[],
): { eventId?: string | Prisma.StringFilter } {
  if (eventId) {
    return {
      eventId:
        transferredEventIds.length > 0 ? { equals: eventId, notIn: transferredEventIds } : eventId,
    };
  }
  return transferredEventIds.length > 0 ? { eventId: { notIn: transferredEventIds } } : {};
}

/** Everything `payableBookingWhere` needs, so the predicate has one definition. */
export interface PayableBookingScope {
  organizationId: string;
  eventId: string | undefined;
  eventFilter: Prisma.EventWhereInput;
  /** Events whose money a provider transfer has already claimed. */
  transferredEventIds: string[];
  /** Per-currency confirmation windows, already built by the caller. */
  bookingWindows: Prisma.BookingWhereInput[];
  eventSettled: EventSettled[];
}

/**
 * Which bookings a payout may settle.
 *
 * ── WHY THIS IS A FUNCTION AND NOT AN INLINE OBJECT ────────────────────────────────
 * It was written once, inline, inside the aggregate query - which was fine while only one query
 * needed it. Allocations need the SAME population read booking by booking, and the obvious way
 * to get there is a second query with the predicate written out again.
 *
 * That is the bug this project keeps finding: two expressions of one rule, edited in one place.
 * An eligibility predicate that drifts does not fail loudly; it quietly pays somebody for a
 * booking the aggregate never counted, or omits one it did.
 *
 * So there is one definition, and every reader of "which bookings settle" goes through it.
 * Extracting it changes no behaviour - the object produced is identical - and that is exactly
 * what makes a differential proof against the old path meaningful rather than circular.
 */
export function payableBookingWhere(scope: PayableBookingScope): Prisma.BookingWhereInput {
  return {
    organizationId: scope.organizationId,
    paymentMethod: 'ONLINE',
    // The requested event (if any) AND not claimed by a provider transfer: one condition, so
    // neither rule can overwrite the other. See `eventIdFilter`.
    ...eventIdFilter(scope.eventId, scope.transferredEventIds),
    // The show has happened and the hold has expired. Both rules are on the BOOKING's event, so
    // an org-wide payout leaves out the events that are not ready and settles the ones that are.
    event: scope.eventFilter,
    OR: scope.bookingWindows,
    ...(scope.eventSettled.length > 0
      ? {
          NOT: scope.eventSettled.map((s) => ({
            eventId: s.eventId,
            currency: s.currency,
            confirmedAt: { lte: s.until },
          })),
        }
      : {}),
  };
}

/**
 * `providers` is the representation: one entry per provider/market the organizer uses, worst
 * first. The flat PayoutAccountState fields are the old single-row reading, kept for older
 * clients only and not to be used by new screens.
 */
export type PayoutAccountStateResponse = PayoutAccountState & {
  organizationId: string;
  providers: PayoutProviderEntry[];
  providerSummary: PayoutProviderSummary;
};

/** One currency's sales outside the payout ledger. See `PayoutsService.notPaidOut`. */
interface NotPaidOutTotals {
  cancelled: number;
  cash: number;
  cashToReturn: number;
  feeBefore: number;
}

/** The organization facts the destination rule reads. */
interface IdentityForPayout {
  legalIdentityStatus: string | null;
  approvedLegalName: string | null;
  approvedLegalEntityType: string | null;
  legalName: string | null;
  legalEntityType: string | null;
}

/*
  Judged against the APPROVED identity (only an independent staff decision writes it), never the
  editable fields: an organizer cannot rename itself into its own bank account. A change waiting
  for review (or refused) holds the payout. UNREVIEWED is an organization that never went through
  review - only seeds and direct database writes produce it, since approval writes the snapshot -
  and is judged on the identity on file. One function, so `markPaid` and the admin list agree.
*/
export function payoutOwnerFacts(org: IdentityForPayout | null) {
  if (!org) return null;
  const held =
    org.legalIdentityStatus === 'PENDING_REVIEW' || org.legalIdentityStatus === 'CHANGES_REQUESTED';
  const useApproved = org.legalIdentityStatus === 'APPROVED';
  return {
    approved: !held,
    legalName: useApproved ? org.approvedLegalName : org.legalName,
    legalEntityType: useApproved ? org.approvedLegalEntityType : org.legalEntityType,
  };
}

export type PayoutHoldReason =
  | 'NO_ACCOUNT'
  | 'PENDING_VERIFICATION'
  | 'REJECTED'
  | 'OWNERSHIP_MISMATCH'
  | 'IDENTITY_NOT_APPROVED'
  | 'DISPUTED';

/** The words staff see for a held payout: the refusal of "mark paid", and the admin list. */
export function payoutHoldMessage(held: PayoutHoldReason, currency: string): string {
  return held === 'NO_ACCOUNT'
    ? `This payout is on hold: there is no ${currency} bank account on file for the organizer.`
    : held === 'DISPUTED'
      ? `This payout is on hold: an owner of the organization reported that the ${currency} bank account is not theirs or is wrong. Nothing can be paid into it until an owner saves the details again and they are checked from the start.`
      : held === 'IDENTITY_NOT_APPROVED'
        ? `This payout is on hold: the organizer's legal details changed and have not been approved yet. Approve them on the organizer's page first.`
        : held === 'OWNERSHIP_MISMATCH'
          ? `This payout is on hold: the ${currency} bank account is not in the organizer's registered business name. A business is paid only into an account in its own name. The organizer must add the business account, and another staff member must verify it.`
          : `This payout is on hold: the ${currency} bank account has not been verified${
              held === 'REJECTED' ? ' (it was turned down)' : ''
            }. Another staff member must verify it on Bank accounts first.`;
}

const OPEN_PAYOUT_STATUSES = new Set(['PENDING', 'SCHEDULED']);

@Injectable()
export class PayoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
    private readonly settings: PayoutSettingsService,
    // Read only for the Razorpay Route switch the Razorpay status endpoint reports; optional so
    // the many hand-built instances in specs keep working (absent means "off", as in config).
    @Optional() private readonly config?: ConfigService,
    // Founder-operated payouts: every use of the sole-operator exception is mailed to the ops inbox.
    @Optional() private readonly alerts?: OpsAlertService,
    // The organizer's notices: a settlement is ready, and it was paid. Optional for hand-built specs.
    @Optional() private readonly audience?: AdminAudienceService,
    // Whether the provider has settled a payout's payments; asked before an EARLY release is paid.
    @Optional() private readonly funds?: ProviderFundsService,
  ) {}

  /**
   * The events in a payout whose money was released early: the hold that let them be settled
   * (the event's own, else the organizer's) is shorter than the platform's. Empty when nothing
   * was released early, which is every payout made on standard terms.
   */
  private async earlyReleasedEvents(payout: {
    id: string;
    organizationId: string;
  }): Promise<Array<{ id: string; title: string; holdDays: number }>> {
    if (typeof this.settings?.platformHoldDays !== 'function') return [];
    const allocations = await this.prisma.payoutAllocation.findMany({
      where: { payoutId: payout.id },
      select: { bookingId: true },
    });
    if (allocations.length === 0) return [];
    const [platformHold, terms, events] = await Promise.all([
      this.settings.platformHoldDays(),
      this.settings.effectiveFor(payout.organizationId),
      this.prisma.event.findMany({
        where: { bookings: { some: { id: { in: allocations.map((a) => a.bookingId) } } } },
        select: { id: true, title: true, payoutHoldDays: true },
      }),
    ]);
    return events
      .map((e) => ({ id: e.id, title: e.title, holdDays: e.payoutHoldDays ?? terms.holdDays }))
      .filter((e) => e.holdDays < platformHold);
  }

  /**
   * The recorded provider evidence for one payout's money (bookings it allocates with a
   * subtotal). With `refresh`, payments still unproven are asked about first, which records any
   * new settlement; without it nothing leaves the database.
   */
  private async fundsForPayout(
    payoutId: string,
    opts: { refresh: boolean } = { refresh: false },
  ): Promise<RecordedFunds> {
    const allocations = await this.prisma.payoutAllocation.findMany({
      where: { payoutId, subtotalMinor: { gt: 0 } },
      select: { bookingId: true },
    });
    const bookingIds = allocations.map((a) => a.bookingId);
    const first = await recordedFunds(this.prisma, bookingIds);
    if (!opts.refresh || first.proven || first.waitingPaymentIds.length === 0 || !this.funds) {
      return first;
    }
    await this.funds.refreshPayments(first.waitingPaymentIds);
    return recordedFunds(this.prisma, bookingIds);
  }

  /**
   * Each open payout that sends money, with what the recorded evidence says about its funds.
   * Totals only: the payment ids behind them stay on the server.
   */
  private async withFunds<
    P extends { id: string; status: string; netMinor: number; origin?: string },
  >(payouts: P[]): Promise<Array<P & { funds: PayoutFunds | null }>> {
    return Promise.all(
      payouts.map(async (p) => {
        /*
          An EXTERNAL payout was paid before (or regardless of) the provider settling: its funds
          say how much of that money the provider still owes the platform, tracked until it lands.
        */
        const tracked =
          OPEN_PAYOUT_STATUSES.has(p.status) || (p.origin === 'EXTERNAL' && p.status === 'PAID');
        if (!tracked || p.netMinor <= 0) return { ...p, funds: null };
        const { waitingPaymentIds: _ids, ...funds } = await this.fundsForPayout(p.id);
        return { ...p, funds };
      }),
    );
  }

  /** The funds verdict for open payouts by id, for the desk. Recorded evidence only. */
  async openPayoutFunds(payouts: Array<{ id: string; status: string; netMinor: number }>) {
    const rows = await this.withFunds(payouts);
    return new Map(rows.map((r) => [r.id, r.funds]));
  }

  /*
    An open payout whose money the provider has not settled is ON HOLD on the admin list, in the
    words the refusal uses, so nobody presses "Record transfer" only to be told no. Any other
    hold (bank account, identity, who may record it) is named first: it has to be fixed too.

    For a Super Admin it is a WARNING, not a hold (owner policy 2026-12-15): they may pay from
    company funds before the provider settles, so the button stays and `fundsWarning` says how
    much is not settled yet. See `mayUseCompanyFunds`.
  */
  private async withFundsHold<
    P extends {
      id: string;
      status: string;
      netMinor: number;
      currency: string;
      hold: unknown;
      origin?: string;
    },
  >(payouts: P[], viewer?: Pick<RequestUser, 'id' | 'roles'>) {
    const funded = await this.withFunds(payouts);
    const waiting = (p: (typeof funded)[number]) =>
      !p.hold && !!p.funds && !p.funds.proven && OPEN_PAYOUT_STATUSES.has(p.status);
    const companyFunds = new Map<string, boolean>();
    if (viewer) {
      for (const p of funded.filter(waiting)) {
        const org = (p as { organizationId?: string }).organizationId ?? '';
        if (!companyFunds.has(org)) {
          companyFunds.set(org, await this.mayUseCompanyFunds(viewer, org || undefined));
        }
      }
    }
    return funded.map((p) =>
      !waiting(p)
        ? { ...p, fundsWarning: null }
        : companyFunds.get((p as { organizationId?: string }).organizationId ?? '') &&
            advanceable(p.funds!)
          ? { ...p, fundsWarning: fundsWaitingMessage(p.currency, p.funds!) }
          : {
              ...p,
              hold: {
                code: 'PROVIDER_FUNDS_PENDING',
                message: fundsWaitingMessage(p.currency, p.funds!),
              } as unknown as P['hold'],
              fundsWarning: null,
            },
    );
  }

  /**
   * Whether this person may prepare or record a payout before the provider has settled the
   * money, paying it from company funds. Only an ACTIVE Super Admin, read from the database now
   * (not the session token). Everyone else still waits for settlement evidence.
   */
  private async mayUseCompanyFunds(
    viewer: Pick<RequestUser, 'id' | 'roles'>,
    organizationId?: string,
  ): Promise<boolean> {
    if (!viewer.roles.includes(Role.SUPER_ADMIN)) return false;
    const user = await this.prisma.user.findUnique({
      where: { id: viewer.id },
      select: { roles: true, status: true },
    });
    if (!(user && user.status === 'ACTIVE' && user.roles.includes(Role.SUPER_ADMIN))) return false;
    // Never for an organization they belong to: that refusal stands for everyone.
    if (organizationId) {
      const seats = await this.prisma.organizationMember.count({
        where: { organizationId, userId: viewer.id },
      });
      if (seats > 0) return false;
    }
    return true;
  }

  /** SOLE_OPERATOR_MODE: off unless exactly "on". */
  private soleOperatorModeOn(): boolean {
    return this.config?.get<string>('SOLE_OPERATOR_MODE') === 'on';
  }

  /**
   * Which events' revenue may be paid out at `until`, as a Prisma filter.
   *
   * ── WHY MONEY WAITS FOR THE SHOW ───────────────────────────────────────────────────
   * The ledger had no time rule of any kind: revenue was settleable the moment a booking
   * was confirmed. An organizer could take the gate money for a festival three months out
   * and then not hold it, and a customer refunded after a payout is money the platform has
   * to chase back from somebody who already spent it. The provider-transfer path has always
   * held funds until the event completed; this makes the ledger agree with it, plus a few
   * days for refunds and disputes to surface.
   *
   * CANCELLED is excluded on purpose, and not because it is unfinished: that money is owed
   * back to customers, and paying it to the organizer is the one outcome nobody can undo.
   */
  /**
   * The show is over, whatever the holding period says: every event an EXTERNAL payment may be
   * recorded against. Never used to prepare a payout - the hold still decides those.
   */
  private finishedEventFilter(until: Date): Prisma.EventWhereInput {
    return {
      status: { in: [EventStatus.COMPLETED, EventStatus.ARCHIVED] },
      // A cancelled event stays unpayable once archived: see payableEventFilter.
      cancelledAt: null,
      sessions: { none: { endsAt: { gt: until } } },
    };
  }

  private payableEventFilter(until: Date, holdDays: number): Prisma.EventWhereInput {
    return payableEventWhere(until, holdDays);
  }

  /**
   * Settlement figures for an org (optionally a single event), per currency, for the period
   * each currency has not yet been paid out for.
   *
   * ── WHY PER CURRENCY ───────────────────────────────────────────────────────────────
   * This summed every booking the organization ever took, whatever it was sold in, and the
   * payout it produced was stored in the schema's default currency. An organizer selling in
   * India and the US was shown — and would have been paid — rupees plus dollars as one number
   * of rupees. Money in different currencies cannot be added; each is settled on its own.
   *
   * ── WHY ONLINE ONLY, AND WHY THE DISCOUNT ─────────────────────────────────────────
   * A cash booking was paid across the venue's counter: the organizer already holds that money,
   * and paying it out again would pay them twice. And `subtotalMinor` is the price BEFORE any
   * coupon — the customer paid subtotal − discount for the tickets, so the discount has to come
   * off, exactly as `computeMarketplaceSplit` takes it off the organizer's net on each payment.
   *
   * ── WHY A PERIOD ──────────────────────────────────────────────────────────────────
   * This used to sum every confirmed booking ever, so once a payout was marked PAID the next
   * one paid the same revenue again. `settledUntil` says, per currency, where the last standing
   * payout stopped: bookings count if they were confirmed after that and up to `until`, and a
   * currency never paid out before counts from the beginning.
   *
   * Refunds count in the period they COMPLETED in, not the period of the booking they return.
   * A refund of revenue already paid out therefore comes off the next payout — which is the only
   * place left to recover it from. The Refund row has no completion timestamp of its own, so
   * `updatedAt` stands in for one: nothing writes to a refund after it becomes COMPLETED except
   * to move it to FAILED, which takes it out of this sum anyway. A later change that edits
   * completed refunds in place would silently move them between periods, and must add a
   * `completedAt` column instead.
   *
   * `eventSettled` is only non-empty for an org-wide payout: each event's revenue up to where
   * that event's own payouts stopped has been paid already, and is left out. See `generate`.
   *
   * Both queries go through Prisma's query API rather than raw SQL so that each currency's
   * window is one plain `where`, and the unit tests can hold the service to it.
   */
  /**
   * Which revenue is eligible to settle right now, and on what terms.
   *
   * ── WHY THIS IS SHARED ─────────────────────────────────────────────────────────────
   * Eligibility is four separate rules: where each currency's last payout stopped, where each
   * EVENT's own payouts stopped, which events a provider transfer has already claimed, and the
   * organization's hold terms. A read model that re-derived them would agree with the payout
   * ledger only until one of the four changed in one place and not the other - and the first
   * anybody would know is an organizer being told two different numbers by two screens.
   *
   * So the payout writer and the read-only summary both call this. It READS ONLY: no lock, no
   * writes, nothing claimed. The advisory lock stays in `raise`, because serialising generates is
   * a property of writing, not of asking.
   */
  private async settlementScope(
    client: Prisma.TransactionClient,
    organizationId: string,
    eventId: string | undefined,
  ): Promise<{
    /** Kept because `raise` needs it again for its duplicate-payout guard. */
    standing: {
      id: string;
      currency: string;
      status: PayoutStatus;
      eventId: string | null;
      periodEnd: Date | null;
      createdAt: Date;
      allocatedFrom: Date | null;
    }[];
    /**
     * Revenue windows from LEGACY payouts only (raised before allocations existed). A payout with
     * allocations says exactly which bookings it paid, so its period end is not a cursor: see
     * `ledgerByBooking`. Using it as one skipped every event still held when it was raised.
     */
    settledUntil: Map<string, Date>;
    /** Where the latest standing payout stopped, per currency: the next payout's `periodStart`. */
    periodFrom: Map<string, Date>;
    eventSettled: EventSettled[];
    transferredEventIds: string[];
    terms: Awaited<ReturnType<PayoutSettingsService['effectiveFor']>>;
  }> {
    const standing = await client.payout.findMany({
      where: {
        organizationId,
        status: { in: [...STANDING_PAYOUT_STATUSES] },
        // An event's revenue is covered by its own payouts and by org-wide ones; org-wide
        // revenue by every payout the organization has.
        ...(eventId ? { OR: [{ eventId }, { eventId: null }] } : {}),
      },
      select: {
        id: true,
        currency: true,
        status: true,
        eventId: true,
        periodEnd: true,
        createdAt: true,
        allocatedFrom: true,
      },
    });

    const periodFrom = new Map<string, Date>();
    for (const payout of standing) {
      const end = payout.periodEnd ?? payout.createdAt;
      const currency = payout.currency.toUpperCase();
      const previous = periodFrom.get(currency);
      if (!previous || end > previous) periodFrom.set(currency, end);
    }

    // Where each currency's settled revenue ends: the latest standing payout's period end.
    // A payout from before periods were recorded summed everything up to the moment it was
    // created, so its creation time is where it stopped.
    const settledUntil = new Map<string, Date>();
    const byEvent = new Map<string, EventSettled>();
    for (const payout of standing) {
      // Allocated payouts name their bookings; only legacy ones are windows.
      if (payout.allocatedFrom) continue;
      const end = payout.periodEnd ?? payout.createdAt;
      if (!end) continue;
      const currency = payout.currency.toUpperCase();
      if (eventId || payout.eventId === null) {
        const previous = settledUntil.get(currency);
        if (!previous || end > previous) settledUntil.set(currency, end);
      } else {
        const key = `${payout.eventId}|${currency}`;
        const previous = byEvent.get(key);
        if (!previous || end > previous.until) {
          byEvent.set(key, { eventId: payout.eventId, currency, until: end });
        }
      }
    }
    // An event payout that stopped before the last org-wide one is already inside its window.
    const eventSettled = [...byEvent.values()].filter((s) => {
      const orgWide = settledUntil.get(s.currency);
      return !orgWide || s.until > orgWide;
    });

    /*
      A period with neither revenue nor refunds produces no payout — a row of zeros is noise an
      admin has to open to discover it means nothing. A period whose refunds exceed its revenue
      DOES produce one, with a negative net: that is money to claw back from the organizer, and
      dropping it would quietly forgive the deduction rather than recover it.
    */
    /*
      Events whose money a provider transfer has already claimed. Read inside the same
      transaction as the sums, so a release that lands mid-generate cannot slip past it.
    */
    const transferred = await client.settlement.findMany({
      where: {
        organizationId,
        ...(eventId ? { eventId } : {}),
        ...providerClaimedSettlementWhere(),
      },
      select: { eventId: true },
    });
    const transferredEventIds = [...new Set(transferred.map((row) => row.eventId))];

    // The terms this organization settles on, read inside the transaction so a change made
    // while a generate is in flight cannot apply to half of it.
    const terms = await this.settings.effectiveFor(organizationId, client);

    return { standing, settledUntil, periodFrom, eventSettled, transferredEventIds, terms };
  }

  private async settle(
    client: Prisma.TransactionClient,
    organizationId: string,
    eventId: string | undefined,
    settledUntil: Map<string, Date>,
    eventSettled: EventSettled[],
    until: Date,
    /** Events whose money a provider transfer has already claimed. See the constant. */
    transferredEventIds: string[],
    holdDays: number,
    /**
     * Only for recording a payment already made outside the console (`recordExternal`):
     * `ignoreHold` counts every FINISHED event whatever its holding period (an advance), and
     * `onlyBookingIds` keeps the bookings the payment was for. Every other rule - paid once,
     * deductions once, open disputes held, provider transfers excluded - is unchanged.
     */
    opts: { ignoreHold?: boolean; onlyBookingIds?: ReadonlySet<string> } = {},
  ): Promise<SettleResult> {
    const eventFilter = opts.ignoreHold
      ? this.finishedEventFilter(until)
      : this.payableEventFilter(until, holdDays);
    const settledCurrencies = [...settledUntil.keys()];
    const bookingWindows: Prisma.BookingWhereInput[] = [
      ...[...settledUntil].map(([currency, after]) => ({
        currency,
        confirmedAt: { gt: after, lte: until },
      })),
      {
        ...(settledCurrencies.length > 0 ? { currency: { notIn: settledCurrencies } } : {}),
        confirmedAt: { lte: until },
      },
    ];
    const refundWindows: Prisma.RefundWhereInput[] = [
      ...[...settledUntil].map(([currency, after]) => ({
        booking: { currency },
        updatedAt: { gt: after, lte: until },
      })),
      {
        ...(settledCurrencies.length > 0
          ? { booking: { currency: { notIn: settledCurrencies } } }
          : {}),
        updatedAt: { lte: until },
      },
    ];

    const [paid, refunds, chargedCosts] = await Promise.all([
      /*
        Read booking by booking, NOT as a database aggregate.

        The sums used to come back from `groupBy`, which was cheaper and told us nothing about
        WHICH bookings produced them - so a payout could not be explained afterwards. Allocations
        need those rows, and the tempting way to get them is a second query. That would be two
        expressions of one eligibility rule, and two expressions of one rule eventually disagree:
        somebody is paid for a booking the totals never counted.

        So there is one query, `payableBookingWhere`, and both the totals and the allocations are
        derived from its result. Proven equivalent to the aggregate it replaces in
        `booking-level-equivalence.integration-postgres.spec.ts` before this change was made.
      */
      client.booking.findMany({
        where: payableBookingWhere({
          organizationId,
          eventId,
          eventFilter,
          transferredEventIds,
          bookingWindows,
          eventSettled,
        }),
        select: {
          id: true,
          eventId: true,
          currency: true,
          subtotalMinor: true,
          discountMinor: true,
          bookingFeeMinor: true,
          paymentFeeMinor: true,
          organizerFeeMinor: true,
        },
      }),
      // A refund has no currency of its own; it is in the currency of the booking it returns.
      client.refund.findMany({
        where: {
          organizationId,
          status: RefundStatus.COMPLETED,
          /*
            The same population as the revenue above. Deducting a refund for an event whose
            money is still held would claw back revenue this payout never included, leaving
            the organizer short by the refund and the ledger unable to explain why.
          */
          booking: {
            paymentMethod: 'ONLINE',
            ...eventIdFilter(eventId, transferredEventIds),
            event: eventFilter,
          },
          OR: refundWindows,
          ...(eventSettled.length > 0
            ? {
                NOT: eventSettled.map((s) => ({
                  booking: { eventId: s.eventId, currency: s.currency },
                  updatedAt: { lte: s.until },
                })),
              }
            : {}),
        },
        /*
          ── WHOSE MONEY A REFUND RETURNS ──────────────────────────────────────────────
          The ledger used to deduct the WHOLE refund from the organizer. A refund returns
          the ticket money - which was the organizer's revenue - plus any tax that was ADDED
          on top of the price, which the platform collected and kept to remit. Charging that
          tax back to the organizer takes money they never received.

          Zero for an inclusive-tax market like India, where tax sits inside the ticket price
          and the whole refund really is the organizer's. That is why the old sum was right
          here and wrong everywhere the platform adds tax on top.
        */
        select: {
          id: true,
          amountMinor: true,
          taxAddedMinor: true,
          /*
            The booking and payment fees a cancellation gave back to the buyer. They were never in
            the organizer's gross, so `organizerShareOfRefund` takes them off the deduction. Left
            out of this select, the payout charged the organizer the whole refund, fees included,
            while every read model (`heldRevenue`, `notPaidOut`, the Overview) charged only their
            share - a cancelled DATE of an event that later completes paid the buyer's fees out of
            the organizer's money (#417).
          */
          platformFeeRefundedMinor: true,
          // The organizer's processing cost on a cancellation; see `organizerShareOfRefund`.
          ...REFUND_ORGANIZER_COST_SELECT,
          /*
            The booking's id and event, not only its currency: a refund has to be attributable to
            the booking it returns, or the allocation sum cannot account for it. Note the refund
            window is NOT the booking window - refunds are selected on `updatedAt` and revenue on
            `confirmedAt` - so this booking may legitimately be absent from `paid` above, and is
            then allocated as a pure clawback.
          */
          booking: { select: { id: true, eventId: true, currency: true, confirmedAt: true } },
        },
      }),
      /*
        Every CHARGED organizer-cancellation processing cost of this organization, whatever its
        refund's date or its event's state. The refund query above misses two kinds, and the cost
        is owed for both:
        - a CANCELLED event is never payable, so its refunds never settle (rightly: its revenue
          never did either), but the cost of the organizer's own cancellation is still theirs;
        - a cost charged AFTER a payout already took its refund, when that payout was a legacy
          one whose cursor (`settledUntil` / `eventSettled`) now hides the refund for good.
        Below, any of these whose refund is not in `refunds` is added to its booking on its own.
        Taken once: the ledger's deductions for the booking are subtracted as for any refund.
      */
      client.cancellationProcessingCost.findMany({
        where: {
          organizationId,
          status: 'CHARGED',
          refund: { status: RefundStatus.COMPLETED, updatedAt: { lte: until } },
          booking: { paymentMethod: 'ONLINE', ...eventIdFilter(eventId, transferredEventIds) },
        },
        select: {
          refundId: true,
          amountMinor: true,
          booking: { select: { id: true, eventId: true, currency: true, confirmedAt: true } },
        },
      }),
    ]);

    /*
      The queries above decided WHICH rows settle; the arithmetic is `calculateCurrencySettlement`
      and the split is `allocateCurrencySettlement`. Both are given THE SAME rows, which is the
      only reason the allocation sum can be trusted to equal the payout - it is not a second
      derivation that happens to agree, it is the same numbers added up two ways.
    */
    /*
      ── BOOKING BY BOOKING, EXACTLY ONCE ─────────────────────────────────────────────────
      The time windows above are only the LEGACY rule (payouts raised before allocations). A
      payout with allocations records which bookings it paid, and that record - not when it was
      raised - decides what is still owed:

      - REVENUE is payable once: a booking an allocated standing payout already paid is left out.
        Using the period end as a cursor left out every event still HELD when an org-wide payout
        was raised, for good: its bookings were confirmed before the period end
        (held-event-cursor.integration-postgres.spec.ts).
      - DEDUCTIONS (the organizer's share of completed refunds, and of lost chargebacks) are taken
        once: what is owed less what allocations already took. One landing after the booking was
        paid comes off the next payout; one landing before is taken with the revenue. Only
        against revenue paid or being paid now - never against a sale the organizer never got.
      - An OPEN dispute holds the booking (revenue and deductions) until it is resolved.

      The rows handed to the calculator and the allocator are still one list each, so the gate in
      `raise` (allocations sum to the payout exactly) holds unchanged.
    */
    const ledger = await this.ledgerByBooking(client, organizationId);
    const disputes = await this.disputesByBooking(client, organizationId);
    const costPending = await this.pendingCancellationCosts(client, organizationId);
    /*
      Held out of this payout, revenue and deductions alike, exactly as an open dispute is: the
      booking whose organizer-cancellation processing cost is still PENDING. The organizer owes
      the provider's actual fee on it, and we do not know it yet. Paying the booking now and
      charging the cost later would work while the organizer keeps selling; holding it means a
      payout never goes out on a figure we know to be incomplete. For a cancelled booking the
      revenue and the refund cancel out, so what is held is about the cost itself.
    */
    const held = (id: string) => disputes.open.has(id) || costPending.has(id);

    const coveredByLegacy = (b: {
      eventId: string;
      currency: string;
      confirmedAt: Date | null;
    }) => {
      const at = b.confirmedAt;
      if (!at) return false;
      const currency = b.currency.toUpperCase();
      const until = settledUntil.get(currency);
      if (until && at <= until) return true;
      return eventSettled.some(
        (e) => e.eventId === b.eventId && e.currency === currency && at <= e.until,
      );
    };

    const only = opts.onlyBookingIds;
    const revenue = paid.filter(
      (b) => !ledger.revenuePaid.has(b.id) && !held(b.id) && (!only || only.has(b.id)),
    );
    const revenueNow = new Map(revenue.map((b) => [b.id, b]));

    // Each booking's deductions, from the refunds above and its lost disputes.
    const refundShareBy = new Map<string, number>();
    /** The organizer processing cost inside `refundShareBy`, per booking. */
    const costShareBy = new Map<string, number>();
    /** Bookings with a refund that handed the organizer's own fee back (see the loop below). */
    const feeReturned = new Set<string>();
    const where = new Map<string, { eventId: string; currency: string; paidBefore: boolean }>();
    for (const row of refunds) {
      const id = row.booking.id;
      const organizerCostMinor = organizerCostOf(row);
      refundShareBy.set(
        id,
        (refundShareBy.get(id) ?? 0) +
          organizerShareOfRefund({ ...row, organizerCostMinor, currency: row.booking.currency }),
      );
      if (organizerCostMinor > 0) {
        costShareBy.set(id, (costShareBy.get(id) ?? 0) + organizerCostMinor);
      }
      if ((row.organizerFeeReturnedMinor ?? 0) > 0) feeReturned.add(id);
      where.set(id, {
        eventId: row.booking.eventId,
        currency: row.booking.currency,
        paidBefore: ledger.revenuePaid.has(id) || coveredByLegacy(row.booking),
      });
    }
    /*
      Costs whose refund the query above did not return (a cancelled event, or a legacy cursor
      that already passed the refund): the cost alone is added to the booking's deduction.
    */
    const refundsRead = new Set(refunds.map((r) => r.id));
    for (const cost of chargedCosts) {
      if (refundsRead.has(cost.refundId)) continue;
      const amount = Math.max(0, cost.amountMinor ?? 0);
      if (amount === 0) continue;
      const id = cost.booking.id;
      refundShareBy.set(id, (refundShareBy.get(id) ?? 0) + amount);
      costShareBy.set(id, (costShareBy.get(id) ?? 0) + amount);
      if (!where.has(id)) {
        where.set(id, {
          eventId: cost.booking.eventId,
          currency: cost.booking.currency,
          paidBefore: ledger.revenuePaid.has(id) || coveredByLegacy(cost.booking),
        });
      }
    }
    for (const id of disputes.lost.keys()) {
      if (where.has(id)) continue;
      const before = ledger.byBooking.get(id);
      const now = revenueNow.get(id);
      if (before && ledger.revenuePaid.has(id)) {
        where.set(id, { eventId: before.eventId, currency: before.currency, paidBefore: true });
      } else if (now) {
        where.set(id, { eventId: now.eventId, currency: now.currency, paidBefore: false });
      }
    }

    // A refund has no currency of its own; it is in the currency of the booking it returns.
    const refundRows: Array<{
      bookingId: string;
      eventId: string;
      currency: string;
      amountMinor: number;
      taxAddedMinor: number;
      platformFeeRefundedMinor: number;
      organizerFeeReturnedMinor: number;
    }> = [];
    for (const [id, info] of where) {
      if (held(id)) continue;
      if (only && !only.has(id)) continue;
      const now = revenueNow.get(id);
      const costShare = costShareBy.get(id) ?? 0;
      /*
        A deduction is taken only against revenue paid before or being paid now - never against
        a sale the organizer never got. The one exception is the processing cost of THEIR
        cancellation: it is owed whether or not the sale was ever paid (a cancelled event never
        pays out), so for such a booking the cost alone is taken.
      */
      const revenueSettles = info.paidBefore || Boolean(now);
      if (!revenueSettles && costShare === 0) continue;
      const before = ledger.byBooking.get(id);
      // What the organizer was owed for the sale before any deduction.
      const saleNet = now
        ? now.subtotalMinor - now.discountMinor - now.organizerFeeMinor
        : (before?.paidNetMinor ?? 0) + (before?.deductedMinor ?? 0);
      const refundShare = revenueSettles ? (refundShareBy.get(id) ?? 0) : costShare;
      const lostShare = organizerShareOfLostDispute(
        saleNet,
        refundShare,
        disputes.lost.get(id) ?? 0,
      );
      const outstanding = refundShare + lostShare - (before?.deductedMinor ?? 0);
      /*
        Nothing more to take. The one negative figure let through is on a booking whose
        organizer-cancellation refund handed the organizer's own fee back: that refund's share can
        be below zero (a fee larger than the ticket, `organizerShareOfRefund`), and the credit is
        owed. Given once - the ledger then holds it as a negative deduction and the next run finds
        nothing outstanding. Any other negative is never paid back here.
      */
      if (outstanding === 0 || (outstanding < 0 && !feeReturned.has(id))) continue;
      /*
        One row carrying exactly the organizer's share still to take: nothing to subtract again.
        A credit (negative outstanding) is carried as a returned organizer fee, because the rule
        clamps the amount at zero but takes the returned fee outside the clamp.
      */
      refundRows.push({
        bookingId: id,
        eventId: info.eventId,
        currency: info.currency,
        amountMinor: Math.max(0, outstanding),
        taxAddedMinor: 0,
        platformFeeRefundedMinor: 0,
        organizerFeeReturnedMinor: Math.max(0, -outstanding),
      });
    }

    return {
      settlements: calculateCurrencySettlement({ revenue, refunds: refundRows }),
      allocations: allocateCurrencySettlement({ bookings: revenue, refunds: refundRows }),
    };
  }

  /**
   * What allocated standing payouts already did for each booking of this organization: whether
   * they paid its revenue, how much of its deductions they took, and what it came to net.
   * FAILED payouts are not standing, so what they covered is owed again.
   *
   * A refund-only (clawback) allocation is the one with no sale and a positive refund share;
   * every other allocation paid the booking's revenue, a free booking's included.
   */
  private async ledgerByBooking(client: Prisma.TransactionClient, organizationId: string) {
    const rows = await client.payoutAllocation.findMany({
      where: {
        payout: {
          organizationId,
          status: { in: [...STANDING_PAYOUT_STATUSES] },
          allocatedFrom: { not: null },
        },
      },
      select: {
        bookingId: true,
        eventId: true,
        currency: true,
        subtotalMinor: true,
        refundShareMinor: true,
        allocatedNetMinor: true,
      },
    });
    const revenuePaid = new Set<string>();
    const byBooking = new Map<
      string,
      { eventId: string; currency: string; deductedMinor: number; paidNetMinor: number }
    >();
    for (const r of rows) {
      if (!(r.subtotalMinor === 0 && r.refundShareMinor > 0)) revenuePaid.add(r.bookingId);
      const cur = byBooking.get(r.bookingId) ?? {
        eventId: r.eventId,
        currency: r.currency,
        deductedMinor: 0,
        paidNetMinor: 0,
      };
      cur.deductedMinor += r.refundShareMinor;
      cur.paidNetMinor += r.allocatedNetMinor;
      byBooking.set(r.bookingId, cur);
    }
    return { revenuePaid, byBooking };
  }

  /**
   * Chargebacks against this organization's bookings: OPEN ones hold the booking, LOST ones are
   * money the buyer took back (up to what the organizer was owed for the sale). WON and closed
   * disputes change nothing.
   */
  private async disputesByBooking(client: Prisma.TransactionClient, organizationId: string) {
    const rows = await client.dispute.findMany({
      where: {
        status: { in: [...OPEN_DISPUTE_STATUSES, DisputeStatus.LOST] },
        OR: [{ organizationId }, { payment: { booking: { organizationId } } }],
      },
      select: {
        status: true,
        amountMinor: true,
        bookingId: true,
        payment: { select: { bookingId: true } },
      },
    });
    const open = new Set<string>();
    const lost = new Map<string, number>();
    for (const d of rows) {
      const bookingId = d.bookingId ?? d.payment?.bookingId;
      if (!bookingId) continue;
      if (d.status === DisputeStatus.LOST) {
        lost.set(bookingId, (lost.get(bookingId) ?? 0) + d.amountMinor);
      } else {
        open.add(bookingId);
      }
    }
    return { open, lost };
  }

  /**
   * Payment processing on cancelled bookings, per currency: what has been charged to this
   * organizer (already inside `refund` and the payouts above, through `organizerShareOfRefund`)
   * and how many are held (the provider's fee not known yet, or nobody decided who bears it).
   * Costs ETicketsGo absorbs are not the organizer's and are not counted. Stated on its own so
   * the Finance page can name it.
   */
  private async cancellationCostTotals(
    client: Prisma.TransactionClient,
    organizationId: string,
    eventId: string | undefined,
  ): Promise<PayoutSummary['cancellationCosts']> {
    const rows = await client.cancellationProcessingCost.groupBy({
      by: ['currency', 'status', 'costBearer'],
      where: {
        organizationId,
        OR: [{ status: 'CHARGED' }, ...HOLDS_BOOKING_WHERE.OR],
        ...(eventId ? { booking: { eventId } } : {}),
      },
      _count: { _all: true },
      _sum: { amountMinor: true },
    });
    const by = new Map<string, { currency: string; chargedMinor: number; pending: number }>();
    for (const r of rows) {
      const currency = r.currency.toUpperCase();
      const cur = by.get(currency) ?? { currency, chargedMinor: 0, pending: 0 };
      // Only the organizer's charged costs; a held one is PENDING on them or UNDECIDED.
      if (r.status === 'CHARGED') cur.chargedMinor += r._sum.amountMinor ?? 0;
      else cur.pending += r._count._all;
      by.set(currency, cur);
    }
    return [...by.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  }

  /**
   * Bookings whose cancellation processing cost may still be the organizer's and is not settled:
   * PENDING on the organizer (the provider has not told us its fee yet) or UNDECIDED (nobody has
   * decided who bears it). `settle` holds them out of a payout until it is. A cost ETicketsGo
   * bears never holds the organizer's money (`holdsBooking`).
   */
  private async pendingCancellationCosts(
    client: Prisma.TransactionClient,
    organizationId: string,
  ): Promise<Set<string>> {
    const rows = await client.cancellationProcessingCost.findMany({
      where: { organizationId, ...HOLDS_BOOKING_WHERE },
      select: { bookingId: true },
    });
    return new Set(rows.map((r) => r.bookingId));
  }

  /**
   * Revenue that exists, is not yet payable, and when it will be.
   *
   * Only reached when a generate found nothing, so it costs nothing on the normal path. It
   * answers the organizer's actual question - "where is my money" - with the event, the
   * amount and a date, rather than a refusal they have to ask somebody about.
   */
  private async heldRevenue(
    client: Prisma.TransactionClient,
    organizationId: string,
    eventId: string | undefined,
    until: Date,
    transferredEventIds: string[],
    holdDays: number,
  ): Promise<HeldRevenue[]> {
    const holdMs = holdDays * 24 * 60 * 60 * 1000;
    const { revenuePaid } = await this.ledgerByBooking(client, organizationId);
    const heldBookings = this.heldBookingWhere(
      organizationId,
      eventId,
      until,
      transferredEventIds,
      holdDays,
      revenuePaid,
    );
    const [rows, refunds] = await Promise.all([
      client.booking.groupBy({
        by: ['eventId', 'currency'],
        where: heldBookings,
        _sum: { subtotalMinor: true },
      }),
      /*
        ── HELD IS WHAT IS LEFT AFTER REFUNDS ────────────────────────────────────────
        This used to sum `subtotalMinor` and stop, so a refunded booking stayed in "held" until
        its event became payable - while the payout that finally settles it deducts the refund
        (`settle` reads the same COMPLETED refunds). An organizer was shown money the ledger had
        already given back. The refunds are read here with the SAME arithmetic the payout uses:
        the refund less any tax that was added on top, which was never the organizer's.

        No refund window, unlike `settle`: nothing in a held event has been settled, so every
        completed refund against it belongs in the figure.
      */
      client.refund.findMany({
        where: { organizationId, status: RefundStatus.COMPLETED, booking: heldBookings },
        select: {
          amountMinor: true,
          taxAddedMinor: true,
          platformFeeRefundedMinor: true,
          ...REFUND_ORGANIZER_COST_SELECT,
          booking: { select: { eventId: true, currency: true } },
        },
      }),
    ]);
    if (rows.length === 0) return [];

    /*
      The organizer's share of each refund, by the calculator's own rule. A cancellation also
      returns the booking and payment fees, which were never in `subtotalMinor`; taking the whole
      refund off took those fees off the organizer's held sales as well.
    */
    const refundedBy = new Map<string, number>();
    for (const refund of refunds) {
      const key = `${refund.booking.eventId}|${refund.booking.currency}`;
      refundedBy.set(
        key,
        (refundedBy.get(key) ?? 0) +
          organizerShareOfRefund({
            ...refund,
            organizerCostMinor: organizerCostOf(refund),
            currency: refund.booking.currency,
          }),
      );
    }

    const events = await client.event.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.eventId))] } },
      select: {
        id: true,
        title: true,
        payoutHoldDays: true,
        payoutHoldReason: true,
        sessions: { select: { endsAt: true }, orderBy: { endsAt: 'desc' }, take: 1 },
      },
    });
    const byId = new Map(events.map((event) => [event.id, event]));

    return rows
      .map((row) => {
        const event = byId.get(row.eventId);
        const lastEnd = event?.sessions[0]?.endsAt;
        const sold = row._sum.subtotalMinor ?? 0;
        // Never more than was sold: a refund that exceeds the sale is a clawback for the payout
        // to settle, not negative money held.
        const refunded = Math.min(
          Math.max(refundedBy.get(`${row.eventId}|${row.currency}`) ?? 0, 0),
          sold,
        );
        return {
          eventId: row.eventId,
          eventTitle: event?.title ?? row.eventId,
          currency: row.currency.toUpperCase(),
          grossMinor: sold - refunded,
          refundedMinor: refunded,
          // No session at all should not be possible for a booked event; treated as "not yet"
          // rather than "payable now", because the safe answer to an unknown end is to wait.
          payableFrom: new Date(
            (lastEnd ? lastEnd.getTime() : until.getTime()) +
              (event?.payoutHoldDays != null ? event.payoutHoldDays * DAY_MS : holdMs),
          ),
          holdDays: event?.payoutHoldDays ?? holdDays,
          holdSource: event?.payoutHoldDays != null ? ('event' as const) : ('terms' as const),
          holdReason: event?.payoutHoldDays != null ? (event.payoutHoldReason ?? null) : null,
        };
      })
      .filter((row) => row.grossMinor !== 0)
      .sort((a, b) => a.payableFrom.getTime() - b.payableFrom.getTime());
  }

  /** The bookings `held` is made of. One definition, read by `heldRevenue` and `notPaidOut`. */
  private heldBookingWhere(
    organizationId: string,
    eventId: string | undefined,
    until: Date,
    transferredEventIds: string[],
    holdDays: number,
    alreadyPaid: Iterable<string> = [],
  ): Prisma.BookingWhereInput {
    const paid = [...alreadyPaid];
    return {
      organizationId,
      paymentMethod: 'ONLINE',
      ...eventIdFilter(eventId, transferredEventIds),
      confirmedAt: { lte: until },
      // Everything the payable filter above leaves out, minus the events that are simply
      // not going ahead: a cancelled show owes refunds, not a payout, and listing it as
      // "held" would promise money that is never coming.
      NOT: { event: this.payableEventFilter(until, holdDays) },
      event: { status: { not: EventStatus.CANCELLED }, cancelledAt: null },
      /*
        Not a booking whose revenue a standing payout already carries. An event can become
        "not yet payable" again after it was paid - a session added, or an early release taken
        back - and its money was then listed as held while it sat in a payout too.
      */
      ...(paid.length > 0 ? { id: { notIn: paid } } : {}),
    };
  }

  /**
   * Sales the Overview counts and this ledger never pays out, per currency.
   *
   * ── WHY A READ SCREEN NEEDS THEM ───────────────────────────────────────────────────
   * The Overview's gross sales is every confirmed booking. The ledger above pays ONLINE bookings
   * of events that are not cancelled, so two kinds of sale are in one screen and in neither of the
   * other's figures: online sales of a cancelled event (`heldRevenue` and the payable filter both
   * leave them out - that money is owed back to buyers) and cash taken at the venue (the organizer
   * already holds it). QA's seed organizer had Rs 1,000 of the first, and Overview and Finance
   * could not be reconciled by anybody reading them.
   *
   * Same refund arithmetic as `heldRevenue` and the calculator (`organizerShareOfRefund`: the
   * refund less tax added on top and the platform fees it returned), and the same per-event clamp,
   * so the figures are stated on the ledger's own basis. Read only.
   *
   * Cash is split by whether the booking still stands. A cash booking cancelled with its show
   * keeps `confirmedAt` but writes no `Refund` (the money only crossed a counter), so counting it
   * as "cash you took" reported money the organizer owes back, or has already given back, as
   * theirs. Owed back is `cashToReturn`. Handed back is in no figure here; only its fee is
   * counted, because the Overview's fee total still includes it.
   *
   * `heldFee` is the organizer fee inside the held, cancelled and cash figures. All three are
   * stated BEFORE the fee (`held` by its own contract), while the Overview's figure is after it,
   * so without this the bridge between the two screens is off by exactly that fee.
   */
  private async notPaidOut(
    client: Prisma.TransactionClient,
    organizationId: string,
    eventId: string | undefined,
    until: Date,
    transferredEventIds: string[],
    holdDays: number,
  ): Promise<Map<string, NotPaidOutTotals>> {
    const cashWhere: Prisma.BookingWhereInput = {
      organizationId,
      paymentMethod: 'CASH',
      ...(eventId ? { eventId } : {}),
      confirmedAt: { lte: until },
    };
    const populations: Array<{
      // `held` and `cashReturned` are read only for their fee.
      key: 'held' | 'cancelled' | 'cash' | 'cashToReturn' | 'cashReturned';
      where: Prisma.BookingWhereInput;
    }> = [
      {
        // Only for its fee: the amount itself is `heldRevenue`'s.
        key: 'held',
        where: this.heldBookingWhere(
          organizationId,
          eventId,
          until,
          transferredEventIds,
          holdDays,
          (await this.ledgerByBooking(client, organizationId)).revenuePaid,
        ),
      },
      {
        key: 'cancelled',
        where: {
          organizationId,
          paymentMethod: 'ONLINE',
          // A provider transfer that claimed the event reports it on the provider route instead.
          ...eventIdFilter(eventId, transferredEventIds),
          confirmedAt: { lte: until },
          // Cancelled, or cancelled and then archived (it keeps cancelledAt and stays unpayable).
          event: { OR: [{ status: EventStatus.CANCELLED }, { cancelledAt: { not: null } }] },
        },
      },
      { key: 'cash', where: { ...cashWhere, status: { not: BookingStatus.CANCELLED } } },
      {
        key: 'cashToReturn',
        where: { ...cashWhere, status: BookingStatus.CANCELLED, cashReturnedAt: null },
      },
      {
        key: 'cashReturned',
        where: { ...cashWhere, status: BookingStatus.CANCELLED, cashReturnedAt: { not: null } },
      },
    ];

    const out = new Map<string, NotPaidOutTotals>();
    for (const { key, where } of populations) {
      const [rows, refunds] = await Promise.all([
        client.booking.groupBy({
          by: ['eventId', 'currency'],
          where,
          _sum: { subtotalMinor: true, organizerFeeMinor: true },
        }),
        client.refund.findMany({
          where: { organizationId, status: RefundStatus.COMPLETED, booking: where },
          select: {
            amountMinor: true,
            taxAddedMinor: true,
            platformFeeRefundedMinor: true,
            ...REFUND_ORGANIZER_COST_SELECT,
            booking: { select: { eventId: true, currency: true } },
          },
        }),
      ]);
      const refundedBy = new Map<string, number>();
      for (const refund of refunds) {
        const k = `${refund.booking.eventId}|${refund.booking.currency}`;
        refundedBy.set(
          k,
          (refundedBy.get(k) ?? 0) +
            organizerShareOfRefund({
              ...refund,
              organizerCostMinor: organizerCostOf(refund),
              currency: refund.booking.currency,
            }),
        );
      }
      for (const row of rows) {
        const sold = row._sum.subtotalMinor ?? 0;
        const refunded = Math.min(
          Math.max(refundedBy.get(`${row.eventId}|${row.currency}`) ?? 0, 0),
          sold,
        );
        const currency = row.currency.toUpperCase();
        const totals = out.get(currency) ?? {
          cancelled: 0,
          cash: 0,
          cashToReturn: 0,
          feeBefore: 0,
        };
        if (key !== 'held' && key !== 'cashReturned') totals[key] += sold - refunded;
        // On every booking, refunded or not: the Overview's fee total is summed the same way.
        totals.feeBefore += row._sum.organizerFeeMinor ?? 0;
        out.set(currency, totals);
      }
    }
    return out;
  }

  /**
   * One payout per currency the scope has unsettled money in.
   *
   * Returns the payouts created — none when there is nothing to settle, or when every
   * currency in scope already has an open payout. The duplicate guard is per currency: an
   * open rupee payout does not stop the dollar revenue from being settled.
   */
  async generate(user: RequestUser, organizationId: string, eventId?: string) {
    // The same people who may read payouts (see listForOrg). The route's @Roles only checks a
    // global role, so without this any member of the organization — check-in staff included —
    // could raise a payout and read the revenue figures it returns.
    await this.access.assertMember(user, organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    return this.raise(organizationId, eventId, { actorUserId: user.id, scheduledFor: null });
  }

  /**
   * Staff prepare an organizer's settlement themselves - no signing in as the organizer, no
   * asking them to press Generate. The SAME `raise` as the organizer's button and the automatic
   * run: one lock, the same eligibility, holds, minimum, suspension check and duplicate refusal.
   * It prepares a payout and sends nothing; money moves only when somebody transfers it at the
   * bank and records it.
   */
  async adminGenerate(
    admin: RequestUser,
    organizationId: string,
    eventId?: string,
    options: { companyFunds?: boolean } = {},
  ) {
    // Owner policy 2026-12-15: the Super Admin may prepare a payout before the provider has
    // settled the money, to pay it from company funds. The desk shows the unsettled amount as a
    // warning; the choice is explicit (`companyFunds`) and audited here and on the payment.
    const companyFunds =
      options.companyFunds === true && (await this.mayUseCompanyFunds(admin, organizationId));
    const written = await this.raise(organizationId, eventId, {
      actorUserId: admin.id,
      scheduledFor: null,
      companyFunds,
    });
    await this.audit.record({
      actorUserId: admin.id,
      organizationId,
      action: 'PAYOUT_PREPARED_BY_ADMIN',
      entityType: 'Organization',
      entityId: organizationId,
      metadata: {
        eventId: eventId ?? null,
        payouts: written.map((p) => ({ id: p.id, currency: p.currency, netMinor: p.netMinor })),
        ...(companyFunds ? { companyFunds: true } : {}),
      },
    });
    return written;
  }

  /**
   * Why money for these organizer/currency positions could not be paid right now - the same
   * verdict an open payout gets (bank account, identity, disputes, who may record it).
   */
  async holdsFor(
    rows: Array<{ id: string; organizationId: string; currency: string; netMinor: number }>,
    viewer?: Pick<RequestUser, 'id' | 'roles'>,
  ) {
    return this.withHolds(
      rows.map((r) => ({ ...r, status: 'PENDING' })),
      viewer,
    );
  }

  /**
   * What this organization is owed, has been paid, and is still waiting on - read only.
   *
   * ── WHY THIS CANNOT JUST SUM BOOKINGS ──────────────────────────────────────────────
   * "What am I owed" is not a sum over bookings. It is a sum over the bookings that are ELIGIBLE,
   * and eligibility is four rules: where each currency's last payout stopped, where each event's
   * own payouts stopped, which events a provider transfer has already claimed, and the hold
   * terms. Re-deriving those for a read screen is how a finance page ends up disagreeing with the
   * payout ledger. This calls `settlementScope` and `settle` - the same two the payout writer
   * calls - and then `calculateCurrencySettlement`, which is the only settlement arithmetic there
   * is.
   *
   * ── IT IS OBSERVATIONAL, AND THAT IS A GUARANTEE ───────────────────────────────────
   * Opening a finance screen must not move money. Nothing here writes: no payout is created, no
   * status changes, no revenue is claimed, no provider is contacted, no hold is altered. It takes
   * no advisory lock either - serialising is a property of writing. The transaction is read-only
   * and exists so the four eligibility reads and the sums see one consistent snapshot.
   *
   * ── WHAT EACH NUMBER MEANS ─────────────────────────────────────────────────────────
   *   gross/discount/bookingFee/paymentFee/organizerFee/refund/net
   *       `calculateCurrencySettlement` over the eligible, not-yet-settled window. This is what a
   *       payout raised right now would contain.
   *   paid
   *       Payout rows already PAID. Historical fact, not a projection.
   *   pending
   *       Payout rows standing but not yet paid (PENDING/SCHEDULED): money committed to the
   *       organizer that has not left yet.
   *   held
   *       Revenue that exists and is not yet eligible, with the date it becomes so. Excludes
   *       cancelled events, which owe refunds rather than a payout.
   *   cancelled / cash / cashToReturn
   *       Sales this ledger never pays out: online sales of cancelled events (owed back to
   *       buyers), cash taken at the venue for bookings that stand, and cash taken for bookings
   *       cancelled since and not yet handed back. Reported so the Overview can be traced.
   *
   * `net` can be negative when a period's refunds exceed its sales. That is a real balance owed
   * back and is reported as it stands rather than clamped.
   */
  async summary(
    user: RequestUser,
    organizationId: string,
    eventId?: string,
  ): Promise<PayoutSummary> {
    // The same membership rule as reading payouts and generating them. Check-in staff are not
    // shown an organization's money.
    await this.access.assertMember(user, organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    return this.summaryFor(organizationId, eventId);
  }

  /**
   * The same figures, for staff: the admin payout desk reads every organizer's position without
   * being a member. Membership is the caller's to check (the organizer route above, or the
   * admin controller's PAYOUT_MANAGE).
   */
  async summaryFor(organizationId: string, eventId?: string): Promise<PayoutSummary> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const scope = await this.settlementScope(tx, organizationId, eventId);
      const [eligible, held, payouts, outside] = await Promise.all([
        // The summary reads money; allocations are only written when a payout is.
        this.settle(
          tx,
          organizationId,
          eventId,
          scope.settledUntil,
          scope.eventSettled,
          now,
          scope.transferredEventIds,
          scope.terms.holdDays,
        ),
        this.heldRevenue(
          tx,
          organizationId,
          eventId,
          now,
          scope.transferredEventIds,
          scope.terms.holdDays,
        ),
        tx.payout.findMany({
          where: {
            organizationId,
            ...(eventId ? { OR: [{ eventId }, { eventId: null }] } : {}),
            status: { in: [...STANDING_PAYOUT_STATUSES] },
          },
          select: { currency: true, netMinor: true, status: true, origin: true },
        }),
        this.notPaidOut(
          tx,
          organizationId,
          eventId,
          now,
          scope.transferredEventIds,
          scope.terms.holdDays,
        ),
      ]);

      /*
        Every currency any of the sources mentions, so a currency that is only paid, only held, or
        only sold for cash is not silently dropped from a finance screen.
      */
      // The provider evidence behind each currency's payable money (recorded rows, no network).
      const fundsBy = new Map<string, PayoutFunds>();
      for (const s of eligible.settlements) {
        if (s.net <= 0) continue;
        const ids = (eligible.allocations.get(s.currency) ?? [])
          .filter((d: AllocationDraft) => d.subtotalMinor > 0)
          .map((d: AllocationDraft) => d.bookingId);
        const { waitingPaymentIds: _ids, ...funds } = await recordedFunds(tx, ids);
        fundsBy.set(s.currency, funds);
      }
      const codes = new Set<string>([
        ...eligible.settlements.map((e) => e.currency),
        ...held.map((h) => h.currency.toUpperCase()),
        ...payouts.map((p) => p.currency.toUpperCase()),
        ...[...outside]
          .filter(([, v]) => v.cancelled !== 0 || v.cash !== 0 || v.cashToReturn !== 0)
          .map(([currency]) => currency),
      ]);

      const currencies = [...codes].sort().map((currency) => {
        const settlement = eligible.settlements.find((e) => e.currency === currency);
        const funds = fundsBy.get(currency) ?? null;
        const net = settlement?.net ?? 0;
        const mine = payouts.filter((p) => p.currency.toUpperCase() === currency);
        const sumWhere = (match: (status: PayoutStatus) => boolean) =>
          mine.filter((p) => match(p.status)).reduce((total, p) => total + p.netMinor, 0);
        return {
          currency,
          gross: settlement?.gross ?? 0,
          discount: settlement?.discount ?? 0,
          bookingFee: settlement?.bookingFee ?? 0,
          paymentFee: settlement?.paymentFee ?? 0,
          organizerFee: settlement?.organizerFee ?? 0,
          refund: settlement?.refund ?? 0,
          net,
          funds,
          ready: net > 0 && funds?.proven ? net : 0,
          paid: sumWhere((status) => status === PayoutStatus.PAID),
          paidExternally: mine
            .filter((p) => p.status === PayoutStatus.PAID && p.origin === 'EXTERNAL')
            .reduce((total, p) => total + p.netMinor, 0),
          pending: sumWhere(
            (status) => status === PayoutStatus.PENDING || status === PayoutStatus.SCHEDULED,
          ),
          held: held
            .filter((h) => h.currency.toUpperCase() === currency)
            .reduce((total, h) => total + h.grossMinor, 0),
          cancelled: outside.get(currency)?.cancelled ?? 0,
          cash: outside.get(currency)?.cash ?? 0,
          cashToReturn: outside.get(currency)?.cashToReturn ?? 0,
          feeNotDeducted: outside.get(currency)?.feeBefore ?? 0,
        };
      });

      return {
        organizationId,
        eventId: eventId ?? null,
        asOf: now.toISOString(),
        holdDays: scope.terms.holdDays,
        currencies,
        // Counted, not described: "3 events are settled elsewhere" is something a person can go
        // and check, and "some activity is excluded" is not.
        excluded: { providerSettledEvents: scope.transferredEventIds.length },
        cancellationCosts: await this.cancellationCostTotals(tx, organizationId, eventId),
        heldRevenue: held.map((h) => ({
          eventId: h.eventId,
          eventTitle: h.eventTitle,
          currency: h.currency.toUpperCase(),
          grossMinor: h.grossMinor,
          refundedMinor: h.refundedMinor,
          payableFrom: h.payableFrom.toISOString(),
          holdDays: h.holdDays,
          holdSource: h.holdSource,
          holdReason: h.holdReason,
        })),
      };
    });
  }

  /**
   * Where this organization's payout setup stands, as one state.
   *
   * The facts are read here and interpreted by `derivePayoutAccountState`, which is the only
   * place that decides what a combination MEANS. The connect row is read directly rather than
   * through the payments module: these are six raw columns, not a second derivation, and the
   * interpretation they feed lives in exactly one function.
   *
   * Read only. Nothing about asking changes an account.
   */
  async accountState(
    user: RequestUser,
    organizationId: string,
  ): Promise<PayoutAccountStateResponse> {
    await this.access.assertMember(user, organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);

    const [bankAccounts, paymentRows, org, soldCurrencies, venueCountries] = await Promise.all([
      this.prisma.organizerPayoutAccount.findMany({
        where: { organizationId },
        select: { currency: true, verifiedAt: true, rejectedAt: true },
      }),
      this.prisma.organizerPaymentAccount.findMany({
        where: { organizationId },
        // A stable order, so the legacy single-state fields below never depend on row order.
        orderBy: { provider: 'asc' },
        select: {
          provider: true,
          providerAccountId: true,
          onboardingStatus: true,
          detailsSubmitted: true,
          chargesEnabled: true,
          payoutsEnabled: true,
          requirementsDue: true,
          disabledReason: true,
        },
      }),
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { registeredCountry: true },
      }),
      // The same evidence the dashboard's market list uses: what they have been asked to sell in.
      this.prisma.booking.groupBy({ by: ['currency'], where: { organizationId } }),
      this.prisma.venue.findMany({
        where: { organizationId },
        distinct: ['country'],
        select: { country: true },
      }),
    ]);

    /*
      PER PROVIDER, NOT "WHICHEVER ROW CAME FIRST". The summary used to be derived from one
      arbitrary payment-account row of any provider, so it could contradict the Stripe or Razorpay
      panel below it. Each provider now reports its own row, in the markets the organizer trades
      in, through the same rules the panels use (shared-types payout-provider-readiness).
    */
    const stripeRow = paymentRows.find((r) => r.provider === 'stripe');
    const razorpayRow = paymentRows.find((r) => r.provider === 'razorpay');
    const currencies = [
      ...soldCurrencies.map((b) => b.currency),
      ...venueCountries.map((v) => currencyForCountry(v.country)),
    ]
      .map((c) => c?.trim().toUpperCase())
      .filter((c): c is string => Boolean(c));
    const home = marketFor(org?.registeredCountry ?? '');
    const homeIsIndia = home?.code === 'IN';
    /*
      Money reaches an organizer through a provider only when the platform sends a transfer, and
      the settlement release refuses every transfer unless PAYOUT_EXECUTION_ENABLED is on (see
      SettlementService.payoutExecutionEnabled). Read with the same rule, so this screen cannot
      call a Stripe account "active" while no transfer can be sent: the organizer is then paid
      by manual settlement, which needs a bank account on file.
    */
    const execution = this.config?.get<string | boolean>('PAYOUT_EXECUTION_ENABLED');
    const transfersEnabled = execution === true || execution === 'true';
    const routeEnabled =
      (this.config?.get<boolean>('RAZORPAY_ROUTE_ENABLED') ?? false) && transfersEnabled;
    const providers = buildProviderEntries({
      markets: {
        inr: homeIsIndia || currencies.includes('INR'),
        card: (!!home && !homeIsIndia) || currencies.some((c) => c !== 'INR'),
      },
      stripe: stripeRow
        ? {
            hasAccount: Boolean(stripeRow.providerAccountId),
            chargesEnabled: stripeRow.chargesEnabled,
            payoutsEnabled: stripeRow.payoutsEnabled,
            canSellPaidTickets: stripeRow.chargesEnabled,
            transfersEnabled,
          }
        : null,
      razorpay: razorpayRow
        ? {
            hasAccount: Boolean(razorpayRow.providerAccountId),
            payoutsEnabled: razorpayRow.payoutsEnabled,
            routeEnabled,
            payoutReady: routeEnabled && razorpayRow.payoutsEnabled,
          }
        : { hasAccount: false, payoutsEnabled: false, routeEnabled, payoutReady: false },
      bankAccounts,
    });

    // Deprecated single state, kept for older clients. Prefers the stripe row (it can gate sales).
    const connectRow = stripeRow ?? paymentRows[0] ?? null;
    const state = derivePayoutAccountState({
      bankAccounts,
      connect: connectRow
        ? {
            hasAccount: Boolean(connectRow.providerAccountId),
            onboardingStatus: connectRow.onboardingStatus,
            detailsSubmitted: connectRow.detailsSubmitted,
            chargesEnabled: connectRow.chargesEnabled,
            payoutsEnabled: connectRow.payoutsEnabled,
            requirementsDue: connectRow.requirementsDue,
            disabledReason: connectRow.disabledReason,
          }
        : null,
    });
    return {
      organizationId,
      ...state,
      providers,
      providerSummary: summarizeProviderEntries(providers),
    };
  }

  /**
   * The settlement run raising a payout with nobody at a keyboard.
   *
   * ── WHY IT SHARES EVERY LINE WITH THE MANUAL PATH ──────────────────────────────────
   * An automatic settlement that computed money differently from the one an organizer
   * raises by hand would be two ledgers wearing one name. The only differences are that
   * there is no member to check (the platform is acting, and it is audited as the platform)
   * and that what it writes is SCHEDULED with the date of the payment run it belongs to.
   *
   * PENDING means "somebody raised this and is dealing with it". SCHEDULED means "the
   * platform raised this and it is queued for the run on `scheduledAt`". Finance reads the
   * difference; the status has been in the schema since the beginning with nothing writing it.
   */
  async generateAutomatically(organizationId: string, scheduledFor: Date) {
    return this.raise(organizationId, undefined, { actorUserId: null, scheduledFor });
  }

  /*
    ── ONLY MONEY THE PROVIDER HAS PAID US ────────────────────────────────────────────
    Every payout - the organizer's button, staff on the desk, the automatic run - is prepared
    only from money the payment provider has settled to the platform, proven by a recorded
    `PaymentProviderSettlement` per payment. The holding period is a policy, not evidence: a
    short hold, a slow provider or a payment that never settled must not produce a payout that
    looks ready to send.

    The proof is read inside the payout transaction from the database alone (no network under
    the lock). When something is unproven, the transaction writes nothing and says which payments
    to ask about; they are asked about once, outside it, and the whole preparation runs again on
    whatever evidence that produced.
  */
  private async raise(
    organizationId: string,
    eventId: string | undefined,
    run: { actorUserId: string | null; scheduledFor: Date | null; companyFunds?: boolean },
  ) {
    try {
      return await this.raiseOnce(organizationId, eventId, run, false);
    } catch (err) {
      if (!(err instanceof FundsRefreshNeeded)) throw err;
      if (this.funds) await this.funds.refreshPayments(err.paymentIds);
      return this.raiseOnce(organizationId, eventId, run, true);
    }
  }

  private async raiseOnce(
    organizationId: string,
    eventId: string | undefined,
    run: { actorUserId: string | null; scheduledFor: Date | null; companyFunds?: boolean },
    fundsRefreshed: boolean,
  ) {
    /*
      ── ONE GENERATE AT A TIME, AND BOTH SCOPES READ TOGETHER ──────────────────────────
      Two requests arriving together each read "no open payout" and each created one: the same
      revenue twice. The advisory lock serialises generates for the organization, whichever
      scope they are for, until the payouts are written.

      An org-wide payout and an event's own payout overlap — the org-wide one covers every event.
      Each scope's cursor used to ignore the other, so an org-wide payout followed by an event
      payout (or the reverse) paid that event's revenue twice. Now an event's cursor starts after
      whichever of the two stopped later; an org-wide payout leaves out each event's revenue up to
      where that event's own payouts stopped; and an open payout in either scope blocks the other,
      so a payout that fails is dealt with before an overlapping one can be raised on top of it.
    */
    const written = await this.prisma.$transaction(async (tx) => {
      await lockPayoutGeneration(tx, organizationId);
      // Both the organizer's own generate and the automatic run come through here, so a
      // suspended organizer is held in both. Read after the lock, so a payout cannot be raised
      // by a generate that started before the suspension and waited behind another.
      await assertOrganizationMayMoveMoney(tx, organizationId, SUSPENDED_PAYOUT_MESSAGE);
      // Taken after the lock, so a generate that waited starts where the one before it stopped.
      const now = new Date();
      // Eligibility is four rules and both the writer and the read model must use the same four.
      const { standing, settledUntil, periodFrom, eventSettled, transferredEventIds, terms } =
        await this.settlementScope(tx, organizationId, eventId);
      const settled = await this.settle(
        tx,
        organizationId,
        eventId,
        settledUntil,
        eventSettled,
        now,
        transferredEventIds,
        terms.holdDays,
      );
      const { allocations } = settled;
      const settlements = settled.settlements.filter((s) => s.gross !== 0 || s.refund !== 0);
      if (settlements.length === 0) {
        /*
          "No new revenue" is the wrong answer when there IS revenue and it is simply not due
          yet. The organizer can see those sales on their dashboard, so a flat refusal reads
          as a bug and arrives as a support ticket. Name the events and the date instead.
        */
        const held = await this.heldRevenue(
          tx,
          organizationId,
          eventId,
          now,
          transferredEventIds,
          terms.holdDays,
        );
        if (held.length > 0) {
          const soonest = held.reduce((a, b) => (a.payableFrom <= b.payableFrom ? a : b));
          throw new AppException(
            ErrorCodes.CONFLICT,
            `This revenue is held until each event has finished. The next ${
              held.length === 1 ? 'event becomes' : 'of them becomes'
            } payable on ${soonest.payableFrom.toISOString().slice(0, 10)}.`,
            HttpStatus.CONFLICT,
            { held },
          );
        }
        throw new AppException(
          ErrorCodes.CONFLICT,
          'There is no new paid revenue to settle.',
          HttpStatus.CONFLICT,
        );
      }

      /*
        ── TOO SMALL TO BANK ──────────────────────────────────────────────────────────────
        A minimum stops the ledger raising a payout whose bank charge costs more than the
        money in it. It applies only to a POSITIVE net: a period that owes money back to the
        platform is recorded whatever its size, because a clawback nobody recorded is a
        clawback nobody collects.

        The revenue is not lost. Nothing marks it settled, so it rolls into the next payout.
      */
      const belowMinimum = settlements.filter((s) => {
        const minimum = terms.minPayoutMinor[s.currency] ?? 0;
        return s.net > 0 && s.net < minimum;
      });
      const overMinimum = settlements.filter((s) => !belowMinimum.includes(s));
      if (overMinimum.length === 0) {
        const smallest = belowMinimum[0];
        throw new AppException(
          ErrorCodes.CONFLICT,
          `This settlement is below the minimum payout for ${smallest.currency}. It stays with the next one.`,
          HttpStatus.CONFLICT,
          {
            belowMinimum: belowMinimum.map((s) => ({
              currency: s.currency,
              netMinor: s.net,
              minimumMinor: terms.minPayoutMinor[s.currency] ?? 0,
            })),
          },
        );
      }

      // Guard against duplicate payouts: only one open (PENDING/SCHEDULED) payout may cover a
      // currency's revenue at a time, in this scope or an overlapping one. Together with the
      // settled cursor above and the atomic markPaid guard below, the same revenue is never paid
      // out twice.
      const open = standing.filter(
        (payout) =>
          payout.status === PayoutStatus.PENDING || payout.status === PayoutStatus.SCHEDULED,
      );
      const openCurrencies = new Set(open.map((payout) => payout.currency.toUpperCase()));
      const unblocked = overMinimum.filter((s) => !openCurrencies.has(s.currency));
      if (unblocked.length === 0) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'An open payout already covers every currency in this scope; finalize it before generating another.',
          HttpStatus.CONFLICT,
          { payoutIds: open.map((payout) => payout.id) },
        );
      }

      // Provider funds (see `raise`). A clawback (net at or below zero) sends nothing, so it
      // needs no funds and is always recorded.
      const waiting: Array<{ currency: string; funds: RecordedFunds }> = [];
      for (const s of unblocked) {
        if (s.net <= 0) continue;
        const bookingIds = (allocations.get(s.currency) ?? [])
          .filter((d: AllocationDraft) => d.subtotalMinor > 0)
          .map((d: AllocationDraft) => d.bookingId);
        const funds = await recordedFunds(tx, bookingIds);
        if (!funds.proven) waiting.push({ currency: s.currency, funds });
      }
      const askable = waiting.flatMap((w) => w.funds.waitingPaymentIds);
      if (!fundsRefreshed && askable.length > 0) throw new FundsRefreshNeeded(askable);
      // Paying from company funds (Super Admin, explicit): unsettled money does not hold it back.
      // Only money the provider captured and has yet to settle: never bookings with no payment.
      const due = unblocked.filter((s) => {
        const w = waiting.find((x) => x.currency === s.currency);
        return !w || (run.companyFunds === true && advanceable(w.funds));
      });
      if (due.length === 0) {
        const first = waiting[0];
        throw new AppException(
          ErrorCodes.CONFLICT,
          `Nothing was prepared. ${fundsWaitingMessage(first.currency, first.funds)}`,
          HttpStatus.CONFLICT,
          {
            reason: 'PROVIDER_FUNDS_PENDING',
            waiting: waiting.map((w) => ({
              currency: w.currency,
              paymentCount: w.funds.paymentCount,
              settledCount: w.funds.settledCount,
              requiredMinor: w.funds.requiredMinor,
              settledMinor: w.funds.settledMinor,
              waitingMinor: w.funds.waitingMinor,
              unbackedBookingCount: w.funds.unbackedBookingCount,
            })),
          },
        );
      }

      const rows = [];
      for (const s of due) {
        const periodStart = periodFrom.get(s.currency) ?? null;

        /*
          ── THE GATE ────────────────────────────────────────────────────────────────────
          The allocations must account for the payout EXACTLY. Integer minor units on both
          sides, so there is nothing to round and no tolerance to justify.

          A mismatch means our own ledger disagreed with itself. The only safe response is to
          write nothing: a payout whose explanation does not add up is worse than one with no
          explanation, because it looks like evidence. The throw rolls the transaction back, so
          neither the payout nor its allocations survive.
        */
        const drafts = allocations.get(s.currency) ?? [];
        const allocated = allocatedNet(drafts);
        if (allocated !== s.net) {
          throw new AppException(
            ErrorCodes.PAYOUT_ALLOCATION_MISMATCH,
            'This payout could not be explained by the bookings it was built from, so it was not created.',
            HttpStatus.INTERNAL_SERVER_ERROR,
            {
              organizationId,
              currency: s.currency,
              netMinor: s.net,
              allocatedNetMinor: allocated,
              allocationCount: drafts.length,
            },
          );
        }

        const payout = await tx.payout.create({
          data: {
            organizationId,
            eventId,
            currency: s.currency,
            periodStart,
            periodEnd: now,
            grossMinor: s.gross,
            bookingFeeMinor: s.bookingFee,
            paymentFeeMinor: s.paymentFee,
            refundMinor: s.refund,
            netMinor: s.net,
            /*
              A settlement run writes SCHEDULED with the date of the payment run it belongs
              to; a person raising one by hand writes PENDING. That is the whole distinction
              the status was carrying, and until the run existed nothing ever wrote it.
            */
            status: run.scheduledFor ? PayoutStatus.SCHEDULED : PayoutStatus.PENDING,
            scheduledAt: run.scheduledFor,
            /*
              Stamped as this payout is written, which is what separates "no allocations because
              it predates them" from "no allocations because something went wrong". Never read the
              absence of allocations as proof that no payout covers an event.
            */
            allocatedFrom: now,
          },
        });

        // Same transaction as the payout: there is no state where one exists without the other.
        if (drafts.length > 0) {
          await tx.payoutAllocation.createMany({
            data: drafts.map((draft: AllocationDraft) => ({
              payoutId: payout.id,
              bookingId: draft.bookingId,
              eventId: draft.eventId,
              currency: draft.currency,
              allocatedNetMinor: draft.allocatedNetMinor,
              subtotalMinor: draft.subtotalMinor,
              discountMinor: draft.discountMinor,
              organizerFeeMinor: draft.organizerFeeMinor,
              refundShareMinor: draft.refundShareMinor,
              bookingFeeMinor: draft.bookingFeeMinor,
              paymentFeeMinor: draft.paymentFeeMinor,
            })),
          });
        }
        rows.push({ payout, settlement: s, periodStart, periodEnd: now });
      }
      return rows;
    });

    // Recorded once the payouts are committed, so the log never names a payout that rolled back.
    for (const { payout, settlement, periodStart, periodEnd } of written) {
      await this.audit.record({
        // Null for a settlement run: nobody pressed anything, and naming a person would be
        // a lie the next time somebody reads the log to find out who decided this.
        actorUserId: run.actorUserId,
        organizationId,
        action: 'PAYOUT_GENERATED',
        entityType: 'Payout',
        entityId: payout.id,
        metadata: {
          netMinor: settlement.net,
          currency: settlement.currency,
          periodStart: periodStart?.toISOString() ?? null,
          periodEnd: periodEnd.toISOString(),
        },
      });
    }
    // After the commit: a notice must never announce a payout that was rolled back.
    for (const { payout } of written) void this.announceReady(payout.id);
    return written.map(({ payout }) => payout);
  }

  /*
    Tell the organization's owners a settlement is ready: what it comes to, how many bookings and
    which events. Best effort and after the commit - a failed email must never undo a payout, and
    the payout is on their Payouts page either way. A zero or negative settlement (refunds
    exceeding sales) is not announced as money coming to them.
  */
  private async announceReady(payoutId: string): Promise<void> {
    try {
      const payout = await this.prisma.payout.findUnique({ where: { id: payoutId } });
      if (!payout || payout.netMinor <= 0 || !this.audience) return;
      const allocations = await this.prisma.payoutAllocation.findMany({
        where: { payoutId, subtotalMinor: { gt: 0 } },
        select: { bookingId: true, eventId: true },
      });
      const eventIds = [...new Set(allocations.map((a) => a.eventId))];
      const events = await this.prisma.event.findMany({
        where: { id: { in: eventIds } },
        select: { title: true },
        take: 5,
      });
      const titles = events.map((e) => e.title);
      const more = eventIds.length - titles.length;
      await this.audience.notifyOrganizationOwners(
        payout.organizationId,
        NotificationType.PAYOUT_READY,
        {
          payoutId,
          amountMinor: payout.netMinor,
          currency: payout.currency,
          bookingCount: new Set(allocations.map((a) => a.bookingId)).size,
          eventTitles: more > 0 ? `${titles.join(', ')} and ${more} more` : titles.join(', '),
          automatic: payout.status === PayoutStatus.SCHEDULED,
        },
      );
    } catch {
      // The audience service logs its own failures; the payout stands regardless.
    }
  }

  async listForOrg(user: RequestUser, organizationId: string) {
    // Settlement figures are financial data: restrict to org owners/managers. CHECKIN_STAFF,
    // other members and platform staff who are not members must not read revenue/payout
    // amounts here; staff read payouts through /admin/payouts.
    await this.access.assertMember(user, organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    // Each open payout says whether the provider has settled its money yet, so the organizer
    // reads "waiting for the payment provider" instead of wondering why nothing has arrived.
    const rows = await this.withFunds(
      await this.prisma.payout.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'desc' },
        include: { external: { select: { method: true, methodDetail: true, paidAt: true } } },
      }),
    );
    // Provider funds of a payment already made are the platform's business, not the organizer's.
    return rows.map((p) => (p.origin === 'EXTERNAL' ? { ...p, funds: null } : p));
  }

  /*
    ── WHY AN OPEN PAYOUT IS HELD, BEFORE ANYONE CLICKS ───────────────────────────────
    The list showed every open payout as "Pending" with a "Mark paid" button. Staff learned that
    one was held (no verified account, a changed legal identity waiting for review, an account
    not in the business's name) only by trying, which recorded a refusal each time. Each open
    payout now carries the hold `markPaid` would apply, from the same rule and in the same words.

    Read only and advisory: `markPaid` re-reads everything under its lock and stays the only
    authority. A provider transfer claiming an event is rare and checked at payment only.

    ── THE VIEWER'S OWN VERIFICATION ─────────────────────────────────────────────────
    Who verified the account depends on who is looking. When `viewer` verified it, the row says
    what still stands between them and recording it (the sole-operator conditions known before
    the dialog opens: switch, role, membership, organizer confirmation, evidence, 48 hours), in
    the words the refusal uses, so the console shows "On hold" and the reason instead of a
    "Mark paid" that can only be refused. The reference, typed amount and attestation are asked
    for in the dialog and checked at payment.
  */
  async adminList(viewer?: Pick<RequestUser, 'id' | 'roles'>) {
    const payouts = await this.prisma.payout.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        organization: { select: { name: true } },
        external: {
          select: {
            method: true,
            methodDetail: true,
            paidAt: true,
            fundingSource: true,
            reimbursedAt: true,
          },
        },
      },
    });
    return this.withFundsHold(await this.withHolds(payouts, viewer), viewer);
  }

  /*
    ── ONE PAYOUT, ON ITS OWN PAGE ──────────────────────────────────────────────────────
    What it is made of (each booking it settles, by reference), where the money goes (the
    destination account, masked as everywhere else), whether "Mark paid" would be refused and
    why (the SAME `withHolds` as the list, so the two can never disagree), and what has happened
    to it (its audit entries). Read only; paying and failing stay where they were.
  */
  async adminGet(id: string, viewer?: Pick<RequestUser, 'id' | 'roles'>) {
    const payout = await this.prisma.payout.findUnique({
      where: { id },
      include: {
        organization: { select: { name: true } },
        // The evidence of a payment made outside the console; the receipt's bytes stay behind.
        external: {
          select: {
            method: true,
            methodDetail: true,
            reference: true,
            paidAt: true,
            amountMinor: true,
            currency: true,
            fundingSource: true,
            beneficiaryName: true,
            beneficiaryAccount: true,
            reason: true,
            recordedAt: true,
            reimbursedAt: true,
            reimbursementReference: true,
            receipt: {
              select: { fileName: true, contentType: true, sizeBytes: true, sha256: true },
            },
          },
        },
      },
    });
    if (!payout) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Payout not found.', HttpStatus.NOT_FOUND);
    }
    const [[withHold], allocations, account, history] = await Promise.all([
      this.withHolds([payout], viewer).then((rows) => this.withFundsHold(rows, viewer)),
      this.prisma.payoutAllocation.findMany({
        where: { payoutId: id },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.organizerPayoutAccount.findUnique({
        where: {
          organizationId_currency: {
            organizationId: payout.organizationId,
            currency: payout.currency,
          },
        },
        select: {
          id: true,
          holderName: true,
          bankName: true,
          bankCode: true,
          accountLast4: true,
          version: true,
          verifiedAt: true,
          verificationMethod: true,
          ownerConfirmedAt: true,
          ownerConfirmedVersion: true,
          rejectedAt: true,
          disputedAt: true,
        },
      }),
      this.prisma.auditLog.findMany({
        where: { entityType: 'Payout', entityId: id },
        orderBy: { createdAt: 'asc' },
        take: 100,
        select: {
          action: true,
          createdAt: true,
          metadata: true,
          actor: { select: { email: true } },
        },
      }),
    ]);

    const bookingIds = [...new Set(allocations.map((a) => a.bookingId))];
    const eventIds = [
      ...new Set([
        ...allocations.map((a) => a.eventId),
        ...(payout.eventId ? [payout.eventId] : []),
      ]),
    ];
    const [bookings, events] = await Promise.all([
      this.prisma.booking.findMany({
        where: { id: { in: bookingIds } },
        select: {
          id: true,
          reference: true,
          confirmedAt: true,
          status: true,
          _count: { select: { tickets: true } },
        },
      }),
      this.prisma.event.findMany({
        where: { id: { in: eventIds } },
        select: { id: true, title: true },
      }),
    ]);
    const bookingById = new Map(bookings.map((b) => [b.id, b]));
    const eventTitle = new Map(events.map((e) => [e.id, e.title]));

    // Only the facts a reader of the trail needs; the audit page has the full record.
    const picked = (metadata: Prisma.JsonValue) => {
      const m = (
        metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
      ) as Record<string, unknown>;
      const keep: Record<string, unknown> = {};
      // A payment's bank reference is audited as `paidReference`; the page reads `reference`.
      if (typeof m.paidReference === 'string' && m.paidReference) keep.reference = m.paidReference;
      // `outcome`/`reasonCode`: a refused "mark paid" is audited as PAYOUT_PAID with
      // outcome REFUSED, and must never read as a payment.
      for (const key of [
        'outcome',
        'reasonCode',
        'rule',
        'reference',
        'note',
        'reason',
        'netMinor',
        'currency',
        'soleOperator',
        'method',
        'fundingSource',
        'paidAt',
        'providerPendingMinor',
        'amountMinor',
        'reimbursedAt',
      ]) {
        if (m[key] !== undefined && m[key] !== null) keep[key] = m[key];
      }
      return keep;
    };

    return {
      ...withHold,
      eventTitle: payout.eventId ? (eventTitle.get(payout.eventId) ?? null) : null,
      allocations: allocations.map((a) => {
        const booking = bookingById.get(a.bookingId);
        return {
          bookingId: a.bookingId,
          bookingReference: booking?.reference ?? null,
          bookingStatus: booking?.status ?? null,
          confirmedAt: booking?.confirmedAt ?? null,
          ticketCount: booking?._count.tickets ?? 0,
          eventId: a.eventId,
          eventTitle: eventTitle.get(a.eventId) ?? null,
          subtotalMinor: a.subtotalMinor,
          discountMinor: a.discountMinor,
          organizerFeeMinor: a.organizerFeeMinor,
          refundShareMinor: a.refundShareMinor,
          bookingFeeMinor: a.bookingFeeMinor,
          paymentFeeMinor: a.paymentFeeMinor,
          allocatedNetMinor: a.allocatedNetMinor,
        };
      }),
      destination: account
        ? {
            ...account,
            // The number itself is never read here; revealing it is its own audited action.
            confirmedByOrganizer:
              !!account.ownerConfirmedAt && account.ownerConfirmedVersion === account.version,
          }
        : null,
      history: history.map((h) => ({
        action: h.action,
        at: h.createdAt,
        actorEmail: h.actor?.email ?? null,
        details: picked(h.metadata),
      })),
    };
  }

  /*
    The organizer's statement for one of their settlements. The same bookings, events and figures
    as the staff page (it is built by `adminGet`), without what is staff-only: the audit trail
    (staff names) and the hold codes. The destination is named by bank and last four only.

    Membership is checked FIRST, against the payout's own organization, with only its id read: a
    request for another organization's payout learns nothing but that it may not have it.
  */
  async statementForOrg(user: RequestUser, payoutId: string) {
    const owner = await this.prisma.payout.findUnique({
      where: { id: payoutId },
      select: { organizationId: true },
    });
    if (!owner) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Settlement not found.', HttpStatus.NOT_FOUND);
    }
    await this.access.assertMember(user, owner.organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    const full = await this.adminGet(payoutId);
    return {
      id: full.id,
      organizationId: full.organizationId,
      organization: full.organization,
      eventId: full.eventId,
      eventTitle: full.eventTitle,
      currency: full.currency,
      status: full.status,
      grossMinor: full.grossMinor,
      bookingFeeMinor: full.bookingFeeMinor,
      paymentFeeMinor: full.paymentFeeMinor,
      refundMinor: full.refundMinor,
      netMinor: full.netMinor,
      createdAt: full.createdAt,
      scheduledAt: full.scheduledAt,
      paidAt: full.paidAt,
      paidReference: full.paidReference,
      origin: full.origin,
      paidOutside: full.external
        ? {
            method: full.external.method,
            methodDetail: full.external.methodDetail,
            paidAt: full.external.paidAt,
          }
        : null,
      allocations: full.allocations,
      destination: full.destination
        ? { bankName: full.destination.bankName, accountLast4: full.destination.accountLast4 }
        : null,
    };
  }

  /** Each open payout with the hold `markPaid` would apply for this viewer. See `adminList`. */
  private async withHolds<
    P extends {
      id: string;
      organizationId: string;
      currency: string;
      netMinor: number;
      status: string;
    },
  >(payouts: P[], viewer?: Pick<RequestUser, 'id' | 'roles'>) {
    const open = payouts.filter((p) => OPEN_PAYOUT_STATUSES.has(p.status));
    if (open.length === 0) return payouts.map((p) => ({ ...p, hold: null }));
    const orgIds = [...new Set(open.map((p) => p.organizationId))];
    const [accounts, orgs] = await Promise.all([
      this.prisma.organizerPayoutAccount.findMany({
        where: { organizationId: { in: orgIds } },
        select: {
          organizationId: true,
          currency: true,
          verifiedAt: true,
          rejectedAt: true,
          holderName: true,
          disputedAt: true,
          version: true,
          verifiedByUserId: true,
          ownerConfirmedAt: true,
          ownerConfirmedVersion: true,
          verificationMethod: true,
          verificationEvidence: true,
        },
      }),
      this.prisma.organization.findMany({
        where: { id: { in: orgIds } },
        select: {
          id: true,
          legalIdentityStatus: true,
          approvedLegalName: true,
          approvedLegalEntityType: true,
          legalName: true,
          legalEntityType: true,
        },
      }),
    ]);
    const orgById = new Map(orgs.map((o) => [o.id, o]));
    const viewerOrgs = viewer
      ? new Set(
          (
            (await this.prisma.organizationMember?.findMany({
              where: { userId: viewer.id },
              select: { organizationId: true },
            })) ?? []
          ).map((m) => m.organizationId),
        )
      : new Set<string>();
    return payouts.map((p) => {
      if (!OPEN_PAYOUT_STATUSES.has(p.status)) return { ...p, hold: null };
      const account =
        accounts.find((a) => a.organizationId === p.organizationId && a.currency === p.currency) ??
        null;
      const verdict = payoutDestinationVerdict({
        netMinor: p.netMinor,
        account,
        owner: payoutOwnerFacts(orgById.get(p.organizationId) ?? null),
      });
      if (!verdict.allowed) {
        return {
          ...p,
          hold: {
            code: `DESTINATION_${verdict.reason}`,
            message: payoutHoldMessage(verdict.reason as PayoutHoldReason, p.currency),
          },
        };
      }
      if (
        viewer &&
        account &&
        p.netMinor > 0 &&
        verifierMayNotPay({ actorUserId: viewer.id, verifiedByUserId: account.verifiedByUserId })
      ) {
        const unmet = soleOperatorUnmet({
          modeOn: this.soleOperatorModeOn(),
          actorIsSuperAdmin: viewer.roles.includes(Role.SUPER_ADMIN),
          actorIsMember: viewerOrgs.has(p.organizationId),
          account,
          // Asked for in the dialog and checked at payment, so not a reason to hide the button.
          reference: 'dialog',
          amountConfirmedMinor: p.netMinor,
          netMinor: p.netMinor,
        });
        if (unmet.length > 0) {
          return {
            ...p,
            hold: {
              code: 'VERIFIER_CANNOT_PAY',
              message: `On hold for you: you verified this bank account. ${unmet
                .map((u) => SOLE_OPERATOR_UNMET_MESSAGES[u])
                .join(' ')}`,
              unmet,
            },
          };
        }
      }
      return { ...p, hold: null };
    });
  }

  async markPaid(
    admin: RequestUser,
    payoutId: string,
    evidence: {
      reference?: string | null;
      note?: string | null;
      /** The amount the admin typed, in minor units. When sent it must equal the payout. */
      amountConfirmedMinor?: number | null;
      /** Accepted for older consoles; no longer required (owner policy 2026-12-15). */
      soleOperatorAttestation?: boolean;
      /**
       * "The provider has not settled all of this yet; I am paying it from company funds."
       * Honoured only for an active Super Admin. Without it, unsettled money is refused with a
       * message saying so, so a payment before settlement is always a deliberate choice.
       */
      companyFunds?: boolean;
    } = {},
  ) {
    const payout = await this.prisma.payout.findUnique({ where: { id: payoutId } });
    if (!payout)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Payout not found.', HttpStatus.NOT_FOUND);
    /*
      A typed amount that differs from the payout is refused on every path: the person is about
      to record a transfer of a different sum than the ledger says, and one of the two is wrong.
    */
    if (
      evidence.amountConfirmedMinor !== undefined &&
      evidence.amountConfirmedMinor !== null &&
      evidence.amountConfirmedMinor !== payout.netMinor
    ) {
      await this.audit.record({
        actorUserId: admin.id,
        organizationId: payout.organizationId,
        action: 'PAYOUT_PAID',
        entityType: 'Payout',
        entityId: payoutId,
        metadata: {
          outcome: 'REFUSED',
          reasonCode: 'AMOUNT_MISMATCH',
          currency: payout.currency,
          netMinor: payout.netMinor,
          amountConfirmedMinor: evidence.amountConfirmedMinor,
        },
      });
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The amount you typed does not match this payout. Check the transfer; nothing was recorded.',
        HttpStatus.BAD_REQUEST,
        { reason: 'AMOUNT_MISMATCH' },
      );
    }

    /*
      ── EVERY TRANSFER WAITS FOR THE PROVIDER'S MONEY ───────────────────────────────────
      The transfer is sent from the platform's bank account, which holds the buyers' money only
      once Razorpay or Stripe has settled it. This used to be asked only of an early release, on
      the theory that the standard hold is long enough; a hold is a policy, not evidence (it can
      be set to 0, and a provider can be late). So every payout that sends money is recorded only
      when each booking in it has a captured payment and each payment has recorded settlement
      evidence. Unproven payments are asked about once, here; "unknown" is never settled.
    */
    let paidBeforeSettlement: RecordedFunds | null = null;
    if (payout.status !== PayoutStatus.PAID && payout.netMinor > 0) {
      const funds = await this.fundsForPayout(payoutId, { refresh: true });
      if (
        !funds.proven &&
        evidence.companyFunds === true &&
        advanceable(funds) &&
        (await this.mayUseCompanyFunds(admin, payout.organizationId))
      ) {
        // Owner policy 2026-12-15: the Super Admin may pay before settlement from company funds.
        // Recorded on the audit row below, with how much was not settled at that moment.
        paidBeforeSettlement = funds;
      } else if (!funds.proven) {
        const early = await this.earlyReleasedEvents(payout);
        const reasonCode =
          early.length > 0 ? 'EARLY_RELEASE_FUNDS_NOT_SETTLED' : 'PROVIDER_FUNDS_NOT_SETTLED';
        await this.audit.record({
          actorUserId: admin.id,
          organizationId: payout.organizationId,
          action: 'PAYOUT_PAID',
          entityType: 'Payout',
          entityId: payoutId,
          metadata: {
            outcome: 'REFUSED',
            reasonCode,
            currency: payout.currency,
            netMinor: payout.netMinor,
            earlyEvents: early.map((e) => ({ eventId: e.id, holdDays: e.holdDays })),
            paymentCount: funds.paymentCount,
            settledCount: funds.settledCount,
            settledMinor: funds.settledMinor,
            waitingMinor: funds.waitingMinor,
            unbackedBookingCount: funds.unbackedBookingCount,
          },
        });
        throw new AppException(
          ErrorCodes.CONFLICT,
          `Nothing was recorded: the money behind this payout is not settled yet. ${fundsWaitingMessage(payout.currency, funds)} Try again once it has settled.`,
          HttpStatus.CONFLICT,
          { reason: reasonCode },
        );
      }
    }

    /*
      ── THE HOLD ───────────────────────────────────────────────────────────────────────
      Money is recorded as sent only to a bank account somebody other than its maker has
      verified, in its current version. The account row is read FOR SHARE inside the same
      transaction as the claim, so an owner saving different details cannot slip in between the
      check and the PAID: the save waits for this transaction, and the next attempt then sees a
      pending account. A refusal is audited and the payout stays exactly as it was.
    */
    const outcome = await this.prisma.$transaction(async (tx) => {
      /*
        ── AN EVENT A PROVIDER TRANSFER HAS ALREADY CLAIMED (AR-55) ─────────────────────
        A settlement release sends an event's money straight to the organizer. If that event is
        also inside this payout, recording the payout paid pays it a second time. Generation
        leaves claimed events out, but a release can land between generate and pay, so the
        question is asked again here, under the same lock `release` and generation take, so the
        answer cannot change before the claim below commits.

        The events a payout covers: its own event, or for a period payout the events its
        allocations name. A payout from before allocations existed names none and is not
        re-checked here; release itself refuses while any open payout covers the event.
      */
      await lockPayoutGeneration(tx, payout.organizationId);
      const coveredEventIds = payout.eventId
        ? [payout.eventId]
        : [
            ...new Set(
              (
                await tx.payoutAllocation.findMany({
                  where: { payoutId },
                  select: { eventId: true },
                })
              ).map((row) => row.eventId),
            ),
          ];
      if (coveredEventIds.length > 0) {
        const claimed = await tx.settlement.findMany({
          where: {
            organizationId: payout.organizationId,
            eventId: { in: coveredEventIds },
            ...providerClaimedSettlementWhere(),
          },
          select: { id: true, eventId: true },
        });
        if (claimed.length > 0) return { claimedByTransfer: claimed };
      }

      const rows = await tx.$queryRaw<
        {
          verifiedAt: Date | null;
          rejectedAt: Date | null;
          verifiedByUserId: string | null;
          version: number;
          holderName: string | null;
          disputedAt: Date | null;
          ownerConfirmedAt: Date | null;
          ownerConfirmedVersion: number | null;
          verificationMethod: string | null;
          verificationEvidence: string | null;
        }[]
      >(
        Prisma.sql`SELECT "verifiedAt", "rejectedAt", "verifiedByUserId", "version", "holderName",
                          "disputedAt", "ownerConfirmedAt", "ownerConfirmedVersion",
                          "verificationMethod", "verificationEvidence"
                   FROM "OrganizerPayoutAccount"
                   WHERE "organizationId" = ${payout.organizationId}
                     AND "currency" = ${payout.currency}
                   FOR SHARE`,
      );
      // Whose account it must be: the organizer's registered legal identity, read in the same
      // transaction so a legal-name change cannot slip between this check and the PAID.
      /*
        Judged against the APPROVED identity (only an independent staff decision writes it),
        never the editable fields: an organizer cannot rename itself into its own bank account.
        A change waiting for review (or refused) holds the payout. UNREVIEWED is an organization
        that never went through review - only seeds and direct database writes produce it, since
        approval writes the snapshot - and is judged on the identity on file, as before.
      */
      const org = await tx.organization.findUnique({
        where: { id: payout.organizationId },
        select: {
          legalIdentityStatus: true,
          approvedLegalName: true,
          approvedLegalEntityType: true,
          legalName: true,
          legalEntityType: true,
        },
      });
      const verdict = payoutDestinationVerdict({
        netMinor: payout.netMinor,
        account: rows[0] ?? null,
        owner: payoutOwnerFacts(org),
      });
      if (!verdict.allowed) return { held: verdict.reason };
      /*
        ── SEPARATION OF DUTIES ────────────────────────────────────────────────────────
        The person who verified this version of the account must not also be the one who records
        money going into it. Judged on IDENTITY, not on a capability, so it holds for a super
        admin and for anybody who has been given both duties. Read in the same FOR SHARE
        transaction as the claim, so a re-verification cannot slip in between check and PAID.
        A payout that moves no money to the organizer has no destination to protect.
      */
      if (
        payout.netMinor > 0 &&
        verifierMayNotPay({ actorUserId: admin.id, verifiedByUserId: rows[0]?.verifiedByUserId })
      ) {
        /*
          ── THE FOUNDER-OPERATED EXCEPTION (R1 ONLY) ──────────────────────────────────
          See `soleOperatorUnmet`. Membership is read here, inside the same transaction, in
          any status: an invited or suspended seat still makes this person an insider.
        */
        const account = rows[0]!;
        const memberships = await tx.organizationMember.count({
          where: { organizationId: payout.organizationId, userId: admin.id },
        });
        const unmet = soleOperatorUnmet({
          modeOn: this.soleOperatorModeOn(),
          actorIsSuperAdmin: admin.roles.includes(Role.SUPER_ADMIN),
          actorIsMember: memberships > 0,
          account,
          reference: trimmed(evidence.reference),
          amountConfirmedMinor: evidence.amountConfirmedMinor,
          netMinor: payout.netMinor,
        });
        if (unmet.length > 0) return { verifier: { version: account.version, unmet } };
        return {
          claim: await this.claimPaid(tx, payoutId, evidence, true),
          soleOperator: {
            accountVersion: account.version,
            verifiedAt: account.verifiedAt,
            verificationMethod: account.verificationMethod,
            verificationEvidence: account.verificationEvidence,
          },
        };
      }
      // Atomic finalize: only an un-paid payout can be marked PAID, so the same
      // payout can never be paid twice (idempotent under concurrent admins).
      return { claim: await this.claimPaid(tx, payoutId, evidence) };
    });
    if ('claimedByTransfer' in outcome && outcome.claimedByTransfer) {
      const settlementIds = outcome.claimedByTransfer.map((s) => s.id);
      await this.audit.record({
        actorUserId: admin.id,
        organizationId: payout.organizationId,
        action: 'PAYOUT_PAID',
        entityType: 'Payout',
        entityId: payoutId,
        metadata: {
          outcome: 'REFUSED',
          reasonCode: 'CLAIMED_BY_TRANSFER',
          settlementIds,
          currency: payout.currency,
          netMinor: payout.netMinor,
        },
      });
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This payout cannot be marked paid. A provider transfer has already sent, or is sending, ' +
          'the money for an event it covers, so marking it paid would pay the organizer twice. ' +
          'Mark this payout failed instead.',
        HttpStatus.CONFLICT,
        { hold: 'CLAIMED_BY_TRANSFER', settlementIds },
      );
    }
    if ('verifier' in outcome && outcome.verifier) {
      await this.audit.record({
        actorUserId: admin.id,
        organizationId: payout.organizationId,
        action: 'PAYOUT_PAID',
        entityType: 'Payout',
        entityId: payoutId,
        metadata: {
          outcome: 'REFUSED',
          reasonCode: 'VERIFIER_CANNOT_PAY',
          accountVersion: outcome.verifier.version,
          currency: payout.currency,
          netMinor: payout.netMinor,
          soleOperatorUnmet: outcome.verifier.unmet,
        },
      });
      const unmet: SoleOperatorUnmet[] = outcome.verifier.unmet;
      const soleOperatorAvailable = !(
        ['MODE_OFF', 'NOT_SUPER_ADMIN', 'ORGANIZATION_MEMBER'] as SoleOperatorUnmet[]
      ).includes(unmet[0]);
      throw new AppException(
        ErrorCodes.SEPARATION_OF_DUTIES,
        soleOperatorAvailable
          ? `You verified this bank account. To record this payout yourself under sole-operator controls: ${unmet
              .map((u) => SOLE_OPERATOR_UNMET_MESSAGES[u])
              .join(' ')}`
          : unmet[0] === 'MODE_OFF'
            ? 'You verified this bank account, so someone else must mark this payout paid.'
            : `You verified this bank account, so someone else must mark this payout paid. ${SOLE_OPERATOR_UNMET_MESSAGES[unmet[0]]}`,
        HttpStatus.FORBIDDEN,
        {
          rule: 'VERIFIER_CANNOT_PAY',
          hold: 'VERIFIER_CANNOT_PAY',
          soleOperator: { available: soleOperatorAvailable, unmet },
        },
      );
    }
    if ('held' in outcome) {
      await this.audit.record({
        actorUserId: admin.id,
        organizationId: payout.organizationId,
        action: 'PAYOUT_PAID',
        entityType: 'Payout',
        entityId: payoutId,
        metadata: {
          outcome: 'REFUSED',
          reasonCode: `DESTINATION_${outcome.held}`,
          currency: payout.currency,
          netMinor: payout.netMinor,
        },
      });
      throw new AppException(
        ErrorCodes.CONFLICT,
        payoutHoldMessage(outcome.held as PayoutHoldReason, payout.currency),
        HttpStatus.CONFLICT,
        { hold: `DESTINATION_${outcome.held}` },
      );
    }
    const claim = outcome.claim;
    if (claim.count !== 1) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Payout is already ${payout.status}.`,
        HttpStatus.CONFLICT,
      );
    }
    const sole = 'soleOperator' in outcome ? outcome.soleOperator : null;
    await this.audit.record({
      actorUserId: admin.id,
      organizationId: payout.organizationId,
      action: 'PAYOUT_PAID',
      entityType: 'Payout',
      entityId: payoutId,
      metadata: {
        netMinor: payout.netMinor,
        currency: payout.currency,
        paidReference: trimmed(evidence.reference),
        ...(sole ? { soleOperator: true, rule: 'VERIFIER_CANNOT_PAY' } : {}),
        ...(paidBeforeSettlement
          ? {
              paidFromCompanyFunds: true,
              providerSettledMinor: paidBeforeSettlement.settledMinor,
              providerPendingMinor: paidBeforeSettlement.waitingMinor,
              unbackedBookingCount: paidBeforeSettlement.unbackedBookingCount,
            }
          : {}),
      },
    });
    if (sole) {
      /*
        The dedicated record: the exception is never used quietly. Ids, amounts, dates and codes
        only. The evidence reference is the verifier's own pointer (a penny-drop id, a document
        name), refused at verification if it looks like an account number. No ops email: the
        only operator is the person who just did it (owner policy 2026-12-15).
      */
      await this.audit.record({
        actorUserId: admin.id,
        organizationId: payout.organizationId,
        action: 'PAYOUT_PAID_SOLE_OPERATOR',
        entityType: 'Payout',
        entityId: payoutId,
        metadata: {
          rule: 'VERIFIER_CANNOT_PAY',
          netMinor: payout.netMinor,
          currency: payout.currency,
          paidReference: trimmed(evidence.reference),
          accountVersion: sole.accountVersion,
          verifiedAt: sole.verifiedAt?.toISOString() ?? null,
          verificationMethod: sole.verificationMethod,
          verificationEvidence: sole.verificationEvidence,
        },
      });
    }
    // Recorded, committed: now the organizer is told, with the bank's reference. Best effort.
    if (this.audience && payout.netMinor > 0) {
      void this.audience
        .notifyOrganizationOwners(payout.organizationId, NotificationType.PAYOUT_PAID, {
          payoutId,
          amountMinor: payout.netMinor,
          currency: payout.currency,
          ...(trimmed(evidence.reference) ? { reference: trimmed(evidence.reference) } : {}),
        })
        .catch(() => undefined);
    }
    return this.prisma.payout.findUnique({ where: { id: payoutId } });
  }

  /**
   * The atomic PAID transition, run inside the transaction that also checked the destination.
   * Only an un-paid payout can be marked PAID, so the same payout can never be paid twice.
   */
  private claimPaid(
    tx: Prisma.TransactionClient,
    payoutId: string,
    evidence: { reference?: string | null; note?: string | null },
    soleOperator = false,
  ) {
    return tx.payout.updateMany({
      where: { id: payoutId, status: { in: [PayoutStatus.PENDING, PayoutStatus.SCHEDULED] } },
      data: {
        status: PayoutStatus.PAID,
        paidAt: new Date(),
        /*
          The bank's own reference for the transfer. A payout marked PAID with nothing to
          point at cannot be reconciled against a statement, which is the one thing anybody
          has to do with it afterwards. Optional, because a correction posted by hand may
          genuinely have none and refusing would leave money paid and the ledger disagreeing.
        */
        paidReference: trimmed(evidence.reference),
        note: trimmed(evidence.note),
        // A payout that failed and was retried successfully must not keep the old reason.
        failureReason: null,
        soleOperator,
      },
    });
  }

  /**
   * Record that a payout did not reach the organizer.
   *
   * ── WHY THIS HAD TO EXIST ──────────────────────────────────────────────────────────
   * Nothing could write FAILED, so a returned bank transfer had no representation at all:
   * the ledger said the organizer had been paid while the money sat back in the platform's
   * account. The de-duplication cursor has always skipped FAILED payouts deliberately - the
   * revenue they cover is still owed - so that logic was unreachable, and marking a payout
   * failed is what makes the revenue roll into the next one by itself.
   *
   * A PAID payout can be failed too: that is exactly the case a bank return produces, and it
   * is the only honest way to record one. It is audited with the reason.
   */
  /*
    ── PAYMENTS ALREADY MADE OUTSIDE THE CONSOLE ────────────────────────────────────────────
    See external-payout.ts for why. Three rules decide everything here:
    - The candidates are the SAME ledger rows a prepared payout would be built from (`settle`),
      with two differences only: the holding period is not applied (an advance), and nothing is
      asked of the provider (the money has already left). Paid-once, deductions-once, open
      disputes and provider-transfer claims are unchanged.
    - The amount stated must equal what the chosen bookings are owed, to the paisa. A payment
      that covers more than is owed is refused (overpayment); a partial payment names the
      bookings it is for.
    - The payout, its allocations, its evidence and its audit row are written in one transaction
      under the organization's payout lock, so two recordings - or a recording and a prepare -
      can never claim the same booking.
  */

  /** What an external payment may be recorded against, booking by booking, for one currency. */
  async externalCandidates(organizationId: string, currency: string) {
    const cur = currency.toUpperCase();
    const now = new Date();
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true },
    });
    if (!org) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organizer not found.', HttpStatus.NOT_FOUND);
    }
    const { drafts, payableNow } = await this.prisma.$transaction((tx) =>
      this.externalDrafts(tx, organizationId, cur, now),
    );
    const bookingIds = drafts.map((d) => d.bookingId);
    const [bookings, payments] = await Promise.all([
      this.prisma.booking.findMany({
        where: { id: { in: bookingIds } },
        select: {
          id: true,
          reference: true,
          confirmedAt: true,
          event: { select: { id: true, title: true, payoutHoldDays: true } },
        },
      }),
      this.prisma.payment.findMany({
        where: {
          bookingId: { in: bookingIds },
          status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as never[] },
        },
        select: {
          bookingId: true,
          provider: true,
          amountMinor: true,
          paidAt: true,
          providerSettlement: { select: { settlementRef: true } },
        },
      }),
    ]);
    const bookingBy = new Map(bookings.map((b) => [b.id, b]));
    const lines = drafts.map((d) => {
      const b = bookingBy.get(d.bookingId);
      const pays = payments.filter((p) => p.bookingId === d.bookingId);
      const isSale = d.subtotalMinor > 0;
      const providerFunds = !isSale
        ? 'NOT_NEEDED'
        : pays.length === 0
          ? 'NO_PAYMENT'
          : pays.every((p) => p.providerSettlement)
            ? 'SETTLED'
            : 'PENDING';
      return {
        bookingId: d.bookingId,
        reference: b?.reference ?? null,
        eventId: d.eventId,
        eventTitle: b?.event.title ?? null,
        confirmedAt: b?.confirmedAt?.toISOString() ?? null,
        kind: isSale ? ('SALE' as const) : ('DEDUCTION' as const),
        netMinor: d.allocatedNetMinor,
        saleMinor: d.subtotalMinor - d.discountMinor - d.organizerFeeMinor,
        deductionMinor: d.refundShareMinor,
        /** Past its holding period: a prepared payout could include it (provider funds aside). */
        holdPassed: payableNow.has(d.bookingId),
        providerFunds,
        settlementRef:
          pays.find((p) => p.providerSettlement)?.providerSettlement?.settlementRef ?? null,
      };
    });
    const sum = (pick: (l: (typeof lines)[number]) => boolean) =>
      lines.filter(pick).reduce((t, l) => t + l.netMinor, 0);
    return {
      organizationId,
      organizationName: org.name,
      currency: cur,
      asOf: now.toISOString(),
      outstandingMinor: sum(() => true),
      holdPassedMinor: sum((l) => l.holdPassed),
      inHoldMinor: sum((l) => !l.holdPassed),
      providerSettledMinor: sum((l) => l.providerFunds === 'SETTLED'),
      providerPendingMinor: sum(
        (l) => l.providerFunds === 'PENDING' || l.providerFunds === 'NO_PAYMENT',
      ),
      lines,
    };
  }

  /** The ledger rows an external payment may claim, and which of them are past their hold. */
  private async externalDrafts(
    tx: Prisma.TransactionClient,
    organizationId: string,
    currency: string,
    now: Date,
    onlyBookingIds?: ReadonlySet<string>,
  ) {
    const scope = await this.settlementScope(tx, organizationId, undefined);
    const args = [
      tx,
      organizationId,
      undefined,
      scope.settledUntil,
      scope.eventSettled,
      now,
      scope.transferredEventIds,
      scope.terms.holdDays,
    ] as const;
    const [advance, payable] = await Promise.all([
      this.settle(...args, { ignoreHold: true, onlyBookingIds }),
      this.settle(...args),
    ]);
    const drafts = advance.allocations.get(currency) ?? [];
    const settlement = advance.settlements.find((s) => s.currency === currency) ?? null;
    const payableNow = new Set(
      (payable.allocations.get(currency) ?? []).map((d: AllocationDraft) => d.bookingId),
    );
    return { drafts, settlement, payableNow };
  }

  /** Upload the receipt first; recording names it. Bytes checked, never trusted from the claim. */
  async uploadExternalReceipt(
    admin: RequestUser,
    file: { buffer?: Buffer; originalname?: string; size?: number } | undefined,
  ) {
    this.assertSuperAdmin(admin);
    const bytes = file?.buffer;
    if (!bytes || bytes.length === 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Attach the payment receipt (a screenshot or PDF).',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (bytes.length > RECEIPT_MAX_BYTES) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The receipt is larger than 5 MB.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const contentType = detectReceiptType(bytes);
    if (!contentType) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The receipt must be a PDF, PNG, JPEG or WebP file.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const row = await this.prisma.externalPayoutReceipt.create({
      data: {
        uploadedById: admin.id,
        fileName: safeFileName(file?.originalname, contentType),
        contentType,
        sizeBytes: bytes.length,
        sha256: sha256Hex(bytes),
        bytes,
      },
      select: { id: true, fileName: true, contentType: true, sizeBytes: true, sha256: true },
    });
    return row;
  }

  /** The stored receipt of an external payout, for staff. */
  async externalReceipt(payoutId: string) {
    const record = await this.prisma.externalPayoutRecord.findUnique({
      where: { payoutId },
      select: {
        receipt: { select: { fileName: true, contentType: true, bytes: true, sha256: true } },
      },
    });
    if (!record) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Receipt not found.', HttpStatus.NOT_FOUND);
    }
    return record.receipt;
  }

  private assertSuperAdmin(admin: Pick<RequestUser, 'roles'>) {
    if (!admin.roles?.includes(Role.SUPER_ADMIN)) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'Only a Super Admin may record a payment made outside the console.',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  /** Record a payment that has ALREADY been made. Sends nothing. */
  async recordExternal(admin: RequestUser, organizationId: string, input: ExternalPayoutInput) {
    this.assertSuperAdmin(admin);
    const bad = (message: string, details?: Record<string, unknown>) =>
      new AppException(ErrorCodes.VALIDATION_FAILED, message, HttpStatus.BAD_REQUEST, details);
    if (input.attestation !== true) {
      throw bad('Confirm that this payment has already been made and you are only recording it.');
    }
    const currency = input.currency.trim().toUpperCase();
    const reference = input.reference.trim();
    const key = referenceKey(reference);
    if (key.length < 4)
      throw bad('Enter the transaction reference exactly as the receipt shows it.');
    const paidAt = new Date(input.paidAt);
    const now = new Date();
    if (Number.isNaN(paidAt.getTime())) throw bad('Enter the date the payment was made.');
    if (paidAt.getTime() > now.getTime() + 10 * 60 * 1000) {
      throw bad('The payment date is in the future. Record a payment only after it has been made.');
    }
    if (paidAt.getTime() < now.getTime() - 400 * DAY_MS) {
      throw bad('The payment date is more than 400 days ago.');
    }
    if (input.method === 'OTHER' && !input.methodDetail?.trim()) {
      throw bad('Say which payment method "Other" was.');
    }
    const bookingIds = [...new Set(input.bookingIds)];
    if (bookingIds.length === 0) throw bad('Choose the bookings this payment was for.');
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw bad('Enter the amount that was paid.');
    }

    // The organizer's own people never record a payment to themselves.
    const member = await this.prisma.organizationMember.findFirst({
      where: { organizationId, userId: admin.id },
      select: { id: true },
    });
    if (member) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'You are a member of this organizer, so you may not record a payment to it.',
        HttpStatus.FORBIDDEN,
        { rule: 'MEMBER_CANNOT_PAY' },
      );
    }

    const receipt = await this.prisma.externalPayoutReceipt.findUnique({
      where: { id: input.receiptId },
      select: {
        id: true,
        uploadedById: true,
        sha256: true,
        record: { select: { payoutId: true } },
      },
    });
    if (!receipt || receipt.uploadedById !== admin.id) {
      throw bad('Upload the payment receipt again: the one named was not found.');
    }
    if (receipt.record) throw bad('That receipt already belongs to another recorded payment.');

    const duplicate = await this.prisma.externalPayoutRecord.findUnique({
      where: { referenceKey: key },
      select: { payoutId: true },
    });
    if (duplicate) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'A payment with this transaction reference has already been recorded.',
        HttpStatus.CONFLICT,
        { reason: 'DUPLICATE_REFERENCE', payoutId: duplicate.payoutId },
      );
    }

    let written;
    try {
      written = await this.prisma.$transaction(async (tx) => {
        await lockPayoutGeneration(tx, organizationId);
        const { drafts, settlement } = await this.externalDrafts(
          tx,
          organizationId,
          currency,
          now,
          new Set(bookingIds),
        );
        const covered = new Set(drafts.map((d: AllocationDraft) => d.bookingId));
        const gone = bookingIds.filter((id) => !covered.has(id));
        if (gone.length > 0) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            `${gone.length} of the chosen bookings ${gone.length === 1 ? 'is' : 'are'} no longer owed (already paid, in a prepared payout, under an open chargeback, or not finished). Reload and choose again.`,
            HttpStatus.CONFLICT,
            { reason: 'BOOKINGS_NOT_OUTSTANDING', bookingIds: gone },
          );
        }
        const owed = allocatedNet(drafts);
        if (!settlement || owed !== settlement.net) {
          throw new AppException(
            ErrorCodes.PAYOUT_ALLOCATION_MISMATCH,
            'This payment could not be explained by the bookings it was for, so it was not recorded.',
            HttpStatus.INTERNAL_SERVER_ERROR,
          );
        }
        if (owed !== input.amountMinor) {
          throw new AppException(
            ErrorCodes.CONFLICT,
            input.amountMinor > owed
              ? `The amount paid is more than the chosen bookings are owed (${currency} ${(owed / 100).toFixed(2)}). Nothing was recorded.`
              : `The amount paid does not match the chosen bookings (${currency} ${(owed / 100).toFixed(2)}). For a partial payment, choose only the bookings it covers.`,
            HttpStatus.CONFLICT,
            {
              reason: input.amountMinor > owed ? 'OVERPAYMENT' : 'AMOUNT_MISMATCH',
              owedMinor: owed,
              amountMinor: input.amountMinor,
            },
          );
        }
        if (owed <= 0) {
          throw bad('The chosen bookings are owed nothing, so there is no payment to record.');
        }
        const eventIds = [...new Set(drafts.map((d: AllocationDraft) => d.eventId))];
        const payout = await tx.payout.create({
          data: {
            organizationId,
            eventId: eventIds.length === 1 ? eventIds[0] : null,
            currency,
            periodStart: null,
            periodEnd: now,
            grossMinor: settlement.gross,
            bookingFeeMinor: settlement.bookingFee,
            paymentFeeMinor: settlement.paymentFee,
            refundMinor: settlement.refund,
            netMinor: settlement.net,
            status: PayoutStatus.PAID,
            paidAt,
            paidReference: reference,
            note: input.reason.trim(),
            origin: 'EXTERNAL',
            allocatedFrom: now,
          },
        });
        await tx.payoutAllocation.createMany({
          data: drafts.map((draft: AllocationDraft) => ({
            payoutId: payout.id,
            bookingId: draft.bookingId,
            eventId: draft.eventId,
            currency: draft.currency,
            allocatedNetMinor: draft.allocatedNetMinor,
            subtotalMinor: draft.subtotalMinor,
            discountMinor: draft.discountMinor,
            organizerFeeMinor: draft.organizerFeeMinor,
            refundShareMinor: draft.refundShareMinor,
            bookingFeeMinor: draft.bookingFeeMinor,
            paymentFeeMinor: draft.paymentFeeMinor,
          })),
        });
        await tx.externalPayoutRecord.create({
          data: {
            payoutId: payout.id,
            method: input.method,
            methodDetail: input.method === 'OTHER' ? input.methodDetail!.trim() : null,
            reference,
            referenceKey: key,
            paidAt,
            amountMinor: input.amountMinor,
            currency,
            fundingSource: input.fundingSource,
            beneficiaryName: input.beneficiaryName.trim(),
            beneficiaryAccount: maskBeneficiaryAccount(input.beneficiaryAccount.trim()),
            reason: input.reason.trim(),
            receiptId: receipt.id,
            recordedById: admin.id,
          },
        });
        const funds = await recordedFunds(
          tx,
          drafts.filter((d: AllocationDraft) => d.subtotalMinor > 0).map((d) => d.bookingId),
        );
        // In the transaction: the payment and its audit entry exist together or not at all.
        await this.audit.recordInTransaction(tx, {
          actorUserId: admin.id,
          organizationId,
          action: 'PAYOUT_RECORDED_EXTERNAL',
          entityType: 'Payout',
          entityId: payout.id,
          metadata: {
            netMinor: payout.netMinor,
            currency,
            method: input.method,
            paidReference: reference,
            paidAt: paidAt.toISOString(),
            fundingSource: input.fundingSource,
            bookingCount: drafts.length,
            receiptSha256: receipt.sha256,
            // What the provider had not yet paid the platform when this was recorded.
            providerPendingMinor: funds.waitingMinor,
            providerSettledMinor: funds.settledMinor,
            attestation: 'Already paid outside the console; recorded, not sent.',
          },
        });
        return { payout, funds };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'A payment with this transaction reference or receipt has already been recorded.',
          HttpStatus.CONFLICT,
          { reason: 'DUPLICATE_REFERENCE' },
        );
      }
      throw err;
    }

    const { payout, funds } = written;
    void this.alerts?.notify({
      kind: 'EXTERNAL_PAYOUT_RECORDED',
      key: payout.id,
      summary: 'A payment made outside the console was recorded against an organizer',
      facts: {
        payoutId: payout.id,
        organizationId,
        currency,
        netMinor: payout.netMinor,
        method: input.method,
        fundingSource: input.fundingSource,
        providerPendingMinor: funds.waitingMinor,
      },
      where: 'Admin > Payouts (row marked Paid outside); audit PAYOUT_RECORDED_EXTERNAL',
    });
    if (this.audience) {
      void this.audience
        .notifyOrganizationOwners(organizationId, NotificationType.PAYOUT_PAID, {
          payoutId: payout.id,
          amountMinor: payout.netMinor,
          currency,
          reference,
          method: EXTERNAL_METHOD_LABEL[input.method],
          methodCode: input.method,
        })
        .catch(() => undefined);
    }
    return this.adminGet(payout.id, admin);
  }

  /** An owner-funded advance has been paid back to the owner by the company. Once. */
  async recordExternalReimbursement(
    admin: RequestUser,
    payoutId: string,
    body: { reference: string; reimbursedAt: string },
  ) {
    this.assertSuperAdmin(admin);
    const reference = body.reference?.trim();
    const at = new Date(body.reimbursedAt);
    if (!reference || reference.length < 3 || Number.isNaN(at.getTime())) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Enter the reimbursement reference and date.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (at.getTime() > Date.now() + 10 * 60 * 1000) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The reimbursement date is in the future.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const record = await this.prisma.externalPayoutRecord.findUnique({
      where: { payoutId },
      select: {
        fundingSource: true,
        reimbursedAt: true,
        amountMinor: true,
        currency: true,
        payout: { select: { organizationId: true } },
      },
    });
    if (!record) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Recorded payment not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    if (record.fundingSource !== 'OWNER_FUNDED') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Only an owner-funded advance is reimbursed.',
        HttpStatus.CONFLICT,
      );
    }
    const claim = await this.prisma.externalPayoutRecord.updateMany({
      where: { payoutId, reimbursedAt: null },
      data: { reimbursedAt: at, reimbursementReference: reference, reimbursedById: admin.id },
    });
    if (claim.count !== 1) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This advance has already been recorded as reimbursed.',
        HttpStatus.CONFLICT,
      );
    }
    await this.audit.record({
      actorUserId: admin.id,
      organizationId: record.payout.organizationId,
      action: 'PAYOUT_EXTERNAL_REIMBURSED',
      entityType: 'Payout',
      entityId: payoutId,
      metadata: {
        amountMinor: record.amountMinor,
        currency: record.currency,
        reference,
        reimbursedAt: at.toISOString(),
      },
    });
    return this.adminGet(payoutId, admin);
  }

  /** Owner-funded advances, and how much of them the company still owes the owner. */
  async ownerAdvances() {
    const rows = await this.prisma.externalPayoutRecord.findMany({
      where: { fundingSource: 'OWNER_FUNDED', payout: { status: PayoutStatus.PAID } },
      orderBy: { paidAt: 'desc' },
      select: {
        payoutId: true,
        amountMinor: true,
        currency: true,
        paidAt: true,
        method: true,
        reimbursedAt: true,
        reimbursementReference: true,
        payout: { select: { organizationId: true, organization: { select: { name: true } } } },
      },
    });
    const outstanding = new Map<string, number>();
    for (const r of rows) {
      if (r.reimbursedAt) continue;
      outstanding.set(r.currency, (outstanding.get(r.currency) ?? 0) + r.amountMinor);
    }
    return {
      outstanding: [...outstanding].map(([currency, amountMinor]) => ({ currency, amountMinor })),
      advances: rows.map((r) => ({
        payoutId: r.payoutId,
        organizationId: r.payout.organizationId,
        organizationName: r.payout.organization.name,
        amountMinor: r.amountMinor,
        currency: r.currency,
        paidAt: r.paidAt.toISOString(),
        method: r.method,
        reimbursedAt: r.reimbursedAt?.toISOString() ?? null,
        reimbursementReference: r.reimbursementReference,
      })),
    };
  }

  async markFailed(admin: RequestUser, payoutId: string, reason: string) {
    const trimmedReason = reason?.trim();
    if (!trimmedReason) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Say why the payout failed. A failure with no reason cannot be acted on.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const payout = await this.prisma.payout.findUnique({ where: { id: payoutId } });
    if (!payout)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Payout not found.', HttpStatus.NOT_FOUND);

    const claim = await this.prisma.payout.updateMany({
      where: {
        id: payoutId,
        status: { in: [PayoutStatus.PENDING, PayoutStatus.SCHEDULED, PayoutStatus.PAID] },
      },
      data: { status: PayoutStatus.FAILED, failureReason: trimmedReason, paidAt: null },
    });
    if (claim.count !== 1) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Payout is already ${payout.status}.`,
        HttpStatus.CONFLICT,
      );
    }
    await this.audit.record({
      actorUserId: admin.id,
      organizationId: payout.organizationId,
      action: 'PAYOUT_FAILED',
      entityType: 'Payout',
      entityId: payoutId,
      metadata: {
        netMinor: payout.netMinor,
        currency: payout.currency,
        previousStatus: payout.status,
        reason: trimmedReason,
      },
    });
    return this.prisma.payout.findUnique({ where: { id: payoutId } });
  }
}

/** Free text as it should be stored: trimmed, and absent rather than empty. */
function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

/**
 * Money the platform may advance from company funds: every booking has a captured payment and
 * only the provider's settlement is outstanding. Never money that was not collected at all.
 */
function advanceable(f: { paymentCount: number; unbackedBookingCount: number }): boolean {
  return f.paymentCount > 0 && f.unbackedBookingCount === 0;
}
