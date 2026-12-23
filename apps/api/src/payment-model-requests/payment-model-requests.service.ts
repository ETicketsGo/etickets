import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Role } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { isActiveSuperAdmin } from '../admin/self-approval';
import { OPEN_DISPUTE_STATUSES } from '../payments/settlement/automatic-payout-rules';
import {
  minCompletedEventsSetting,
  paymentModelEligibility,
  type Eligibility,
  type PaymentModelKind,
} from './payment-model-eligibility';

/**
 * Organizer requests for a different payment model, and the Super Admin's decision.
 *
 * ── THIS RECORDS A DECISION AND MOVES NO MONEY ─────────────────────────────────────
 * The standard model (ETicketsGo collects every payment and pays the organizer after the event
 * and its holding period) stays in force for every organization, approved request or not. No
 * booking, payment, settlement, payout or fee code reads PaymentModelRequest; switching a model
 * on is a separate, tested change with the payment provider. See
 * docs/finance/DIRECT-ORGANIZER-PAYMENTS.md and payment-model-no-money-effect.spec.ts.
 *
 * Off unless ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED is "true".
 */

export const NOT_SWITCHED_ON =
  'Approved - not switched on yet. We switch it on after testing with your payment provider.';

const STANDARD = {
  code: 'STANDARD' as const,
  label: 'Paid after your event (standard)',
  description:
    'ETicketsGo collects every payment and pays you after your event is over and the holding period has passed.',
};

const KIND_LABEL: Record<PaymentModelKind, string> = {
  EARLIER_PAYOUTS: 'Earlier payouts',
  DIRECT_COLLECTION: 'Collect payments directly',
};

const VIEW_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];
/** Asking to change how the organization is paid is the owner's call, like the bank account. */
const REQUEST_ROLES = [Role.ORGANIZER_OWNER];

const REQUEST_SELECT = {
  id: true,
  kind: true,
  status: true,
  reason: true,
  requestedAt: true,
  decidedAt: true,
  decisionReason: true,
  withdrawnAt: true,
} satisfies Prisma.PaymentModelRequestSelect;

type RequestRow = Prisma.PaymentModelRequestGetPayload<{ select: typeof REQUEST_SELECT }>;

@Injectable()
export class PaymentModelRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** The feature flag. Anything but the string "true" (or boolean true) is off. */
  enabled(): boolean {
    const raw = this.config?.get<string | boolean>('ORGANIZER_PAYMENT_MODEL_REQUESTS_ENABLED');
    return raw === true || raw === 'true';
  }

  minCompletedEvents(): number {
    return minCompletedEventsSetting(
      this.config?.get<string>('ORGANIZER_PAYMENT_MODEL_MIN_COMPLETED_EVENTS'),
    );
  }

  // ─── Organizer ───

  /** "How you get paid": the current model, eligibility and the organization's requests. */
  async organizerView(user: RequestUser, organizationId: string) {
    await this.access.assertMember(user, organizationId, VIEW_ROLES);
    if (!this.enabled()) {
      return { enabled: false as const, currentModel: STANDARD };
    }
    const [eligibility, rows] = await Promise.all([
      this.eligibility(organizationId),
      this.prisma.paymentModelRequest.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: REQUEST_SELECT,
      }),
    ]);
    const requests = rows.map((r) => this.present(r));
    return {
      enabled: true as const,
      // Always the standard model: an approval is a recorded decision, not a switch.
      currentModel: STANDARD,
      eligibility,
      openRequest: requests.find((r) => r.status === 'PENDING') ?? null,
      requests,
    };
  }

  async request(
    user: RequestUser,
    organizationId: string,
    input: { kind: PaymentModelKind; reason: string },
  ) {
    this.assertEnabled();
    await this.access.assertMember(user, organizationId, REQUEST_ROLES);
    const eligibility = await this.eligibility(organizationId);
    if (!eligibility.eligible) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Your organization cannot ask for this yet. ' +
          eligibility.checks
            .filter((c) => !c.ok)
            .map((c) => c.label)
            .join(' '),
        HttpStatus.CONFLICT,
        { eligibility },
      );
    }
    const approvedSameKind = await this.prisma.paymentModelRequest.count({
      where: { organizationId, kind: input.kind, status: 'APPROVED' },
    });
    if (approvedSameKind > 0) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `${KIND_LABEL[input.kind]} is already approved for your organization. ${NOT_SWITCHED_ON}`,
        HttpStatus.CONFLICT,
      );
    }
    try {
      const row = await this.prisma.paymentModelRequest.create({
        data: {
          organizationId,
          kind: input.kind,
          reason: input.reason,
          // One PENDING request per organization: the unique index refuses a second.
          openKey: organizationId,
          requestedById: user.id,
          eligibility: eligibility as unknown as Prisma.InputJsonValue,
        },
        select: REQUEST_SELECT,
      });
      await this.audit.record({
        actorUserId: user.id,
        organizationId,
        action: 'PAYMENT_MODEL_REQUESTED',
        entityType: 'PaymentModelRequest',
        entityId: row.id,
        metadata: { kind: input.kind },
      });
      return this.present(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'You already have a request waiting for a decision. Withdraw it first to ask for something else.',
          HttpStatus.CONFLICT,
        );
      }
      throw e;
    }
  }

  /** The organizer takes back a request that is still waiting, or one approved but not switched on. */
  async withdraw(user: RequestUser, organizationId: string, id: string) {
    this.assertEnabled();
    await this.access.assertMember(user, organizationId, REQUEST_ROLES);
    const now = new Date();
    // The status change and its audit row commit together or not at all.
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.paymentModelRequest.updateMany({
        where: { id, organizationId, status: { in: ['PENDING', 'APPROVED'] } },
        data: { status: 'WITHDRAWN', openKey: null, withdrawnById: user.id, withdrawnAt: now },
      });
      if (res.count === 0) {
        throw new AppException(
          ErrorCodes.NOT_FOUND,
          'There is no open request to withdraw.',
          HttpStatus.NOT_FOUND,
        );
      }
      await this.audit.recordInTransaction(tx, {
        actorUserId: user.id,
        organizationId,
        action: 'PAYMENT_MODEL_REQUEST_WITHDRAWN',
        entityType: 'PaymentModelRequest',
        entityId: id,
      });
    });
    const row = await this.prisma.paymentModelRequest.findUniqueOrThrow({
      where: { id },
      select: REQUEST_SELECT,
    });
    return this.present(row);
  }

  // ─── Super Admin ───

  async adminList(status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN') {
    const rows = await this.prisma.paymentModelRequest.findMany({
      where: status ? { status } : {},
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 100,
      select: {
        ...REQUEST_SELECT,
        eligibility: true,
        organizationId: true,
        organization: { select: { name: true, registeredCountry: true, status: true } },
      },
    });
    return {
      enabled: this.enabled(),
      data: rows.map((r) => ({
        ...this.present(r),
        organizationId: r.organizationId,
        organizationName: r.organization.name,
        country: r.organization.registeredCountry,
        eligibilityAtRequest: r.eligibility as unknown as Eligibility | null,
      })),
    };
  }

  /**
   * Approve or reject. Super Admin only, read from the database (active, still Super Admin) rather
   * than trusted from the session, with fresh MFA on the route and a mandatory reason. Approval
   * stores the decision and nothing else.
   */
  async decide(admin: RequestUser, id: string, decision: 'APPROVED' | 'REJECTED', reason: string) {
    this.assertEnabled();
    if (!(await isActiveSuperAdmin(this.prisma, admin.id))) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'Only an active Super Admin can do this.',
        HttpStatus.FORBIDDEN,
      );
    }
    const trimmed = reason.trim();
    if (trimmed.length < 10) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Say why, in at least 10 characters.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const existing = await this.prisma.paymentModelRequest.findUnique({
      where: { id },
      select: { organizationId: true, kind: true },
    });
    if (!existing) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Request not found.', HttpStatus.NOT_FOUND);
    }
    // Conditional on PENDING, so two clicks (or a withdrawal at the same moment) decide once.
    // The decision and its audit row commit together or not at all.
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.paymentModelRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: decision,
          openKey: null,
          decidedById: admin.id,
          decidedAt: new Date(),
          decisionReason: trimmed,
        },
      });
      if (res.count === 0) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'This request has already been decided or withdrawn.',
          HttpStatus.CONFLICT,
        );
      }
      await this.audit.recordInTransaction(tx, {
        actorUserId: admin.id,
        organizationId: existing.organizationId,
        action: decision === 'APPROVED' ? 'PAYMENT_MODEL_APPROVED' : 'PAYMENT_MODEL_REJECTED',
        entityType: 'PaymentModelRequest',
        entityId: id,
        // Stated in the trail too: nothing was switched on by this decision.
        metadata: { kind: existing.kind, reason: trimmed, switchedOn: false },
      });
    });
    const row = await this.prisma.paymentModelRequest.findUniqueOrThrow({
      where: { id },
      select: REQUEST_SELECT,
    });
    return this.present(row);
  }

  // ─── Internals ───

  private assertEnabled() {
    if (!this.enabled()) {
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        'Payment model requests are not available.',
        HttpStatus.NOT_FOUND,
      );
    }
  }

  /** Eligibility from the database, checked on the server whatever the console showed. */
  async eligibility(organizationId: string): Promise<Eligibility> {
    const now = new Date();
    const [org, accounts, openDisputes, completedEvents] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { status: true, registeredCountry: true },
      }),
      this.prisma.organizerPaymentAccount.findMany({
        where: { organizationId },
        select: {
          provider: true,
          providerAccountId: true,
          onboardingStatus: true,
          payoutsEnabled: true,
        },
      }),
      /*
        A dispute counts when it names the organization, or when it names no organization but its
        payment belongs to one of this organization's bookings (older webhook rows left
        organizationId empty). Known gap: a dispute row with neither organizationId nor paymentId
        (only a bare bookingId, which has no relation to filter on) is not seen here - see
        docs/finance/DIRECT-ORGANIZER-PAYMENTS.md, section 9.
      */
      this.prisma.dispute.count({
        where: {
          status: { in: [...OPEN_DISPUTE_STATUSES] },
          OR: [{ organizationId }, { payment: { booking: { organizationId } } }],
        },
      }),
      /*
        Events that actually happened: COMPLETED, or ARCHIVED after a show that has ended. Never a
        cancelled event or one a Super Admin flagged as a test, so a demo cannot earn eligibility.
        And only events that SOLD: at least one confirmed booking with a captured payment, so three
        tiny events nobody paid for do not count.
      */
      this.prisma.event.count({
        where: {
          organizationId,
          cancelledAt: null,
          testMarkedAt: null,
          bookings: {
            some: {
              status: { in: ['CONFIRMED', 'PARTIALLY_REFUNDED'] },
              totalMinor: { gt: 0 },
              payment: { status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED'] } },
            },
          },
          OR: [
            { status: 'COMPLETED' },
            { status: 'ARCHIVED', sessions: { some: { endsAt: { lt: now } } } },
          ],
        },
      }),
    ]);
    if (!org) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organization not found.', HttpStatus.NOT_FOUND);
    }
    return paymentModelEligibility({
      organizationStatus: org.status,
      registeredCountry: org.registeredCountry,
      accounts,
      openDisputes,
      completedEvents,
      minCompletedEvents: this.minCompletedEvents(),
    });
  }

  private present(r: RequestRow) {
    return {
      id: r.id,
      kind: r.kind,
      kindLabel: KIND_LABEL[r.kind],
      status: r.status,
      // The one sentence shown wherever an approved request appears.
      statusText:
        r.status === 'APPROVED'
          ? NOT_SWITCHED_ON
          : r.status === 'PENDING'
            ? 'Waiting for a decision from ETicketsGo.'
            : r.status === 'REJECTED'
              ? 'Not approved.'
              : 'Withdrawn.',
      reason: r.reason,
      requestedAt: r.requestedAt,
      decidedAt: r.decidedAt,
      decisionReason: r.decisionReason,
      withdrawnAt: r.withdrawnAt,
    };
  }
}
