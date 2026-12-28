import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import {
  AdminPermission,
  NotificationType,
  OrganizationStatus,
  Role,
  organizerApplication,
  taxRegistrationType,
  type ApplicationCorrection,
  type OrganizerApplication,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AuditService } from '../audit/audit.service';
import { AdminAudienceService } from '../notifications/admin-audience.service';
import { AppException, ErrorCodes } from '../common/errors';
import { redirectUrl } from '../common/console-urls';
import type { RequestUser } from '../common/decorators';
import { registrationDigestIntent } from './organization-limits';
import { BANK_ACCOUNT_FACTS, payoutSetupStatus } from './payout-setup-status';
import { automaticPayoutProviders, routePayoutSetup } from './automatic-payout-providers';

/** The organization fields the checklist reads. */
const APPLICATION_FIELDS = {
  id: true,
  name: true,
  status: true,
  contactEmail: true,
  contactPhone: true,
  legalName: true,
  legalEntityType: true,
  registeredCountry: true,
  registeredAddressLine1: true,
  registeredCity: true,
  registeredRegion: true,
  registeredPostalCode: true,
  financeContactEmail: true,
  grievanceOfficerName: true,
  grievanceOfficerEmail: true,
  taxRegistrationKind: true,
  taxRegistrationNumber: true,
  logoUrl: true,
  description: true,
  legalIdentityStatus: true,
  legalIdentityReviewNote: true,
  submittedForReviewAt: true,
  reviewCorrections: true,
  correctionsRequestedAt: true,
} as const;

/** Keys a reviewer may ask to be corrected: the checklist's, plus a free note. */
export const CORRECTABLE_KEYS = [
  'legal-identity',
  'registered-address',
  'support-contact',
  'grievance-officer',
  'payout-setup',
  'finance-contact',
  'tax-registration',
  'profile',
  'other',
] as const;

const CORRECTION_TITLES: Record<string, string> = {
  'legal-identity': 'Your legal details',
  'registered-address': 'Your address',
  'support-contact': 'Your support email',
  'grievance-officer': 'Your complaints contact',
  'payout-setup': 'Payout setup',
  'finance-contact': 'Your finance contact',
  'tax-registration': 'Your tax registration',
  profile: 'Your profile',
  other: 'Also',
};

export function correctionsSentence(corrections: ApplicationCorrection[]): string {
  return corrections
    .map((c) => `${CORRECTION_TITLES[c.key] ?? c.key}: ${c.note.trim().replace(/[.\s]+$/, '')}.`)
    .join(' ');
}

/**
 * The organizer's application: the checklist, submitting it, and a reviewer asking for
 * corrections. See `organizer-application.ts` in shared-types for the rules and the stages.
 *
 * ── WHAT THE BACKEND ENFORCES ──────────────────────────────────────────────────────
 *  - Submit is refused (409 APPLICATION_INCOMPLETE) unless every APPROVAL item is given.
 *  - Submitting is a compare-and-set on `submittedForReviewAt IS NULL`, so a double click or two
 *    tabs notify the admins once.
 *  - Registering an account notifies nobody; only a complete submission does.
 *  - Corrections can be asked only of a PENDING organization, and they say which item.
 *
 * Approval itself (`OrganizationsService.review`) is unchanged: a Super Admin can still approve
 * any pending organizer, with the written override the identity gate already asks for.
 */
@Injectable()
export class OrganizationApplicationService {
  private readonly logger = new Logger(OrganizationApplicationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
    private readonly audience: AdminAudienceService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** The checklist, computed now from the organization, its bank accounts and its events. */
  async compute(orgId: string): Promise<OrganizerApplication & { organizationId: string }> {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: APPLICATION_FIELDS,
    });
    if (!org) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organization not found.', HttpStatus.NOT_FOUND);
    }
    const [accounts, paidTicketTypes, automatic, routeSetup] = await Promise.all([
      this.prisma.organizerPayoutAccount.findMany({
        where: { organizationId: orgId },
        select: BANK_ACCOUNT_FACTS,
        orderBy: { createdAt: 'desc' },
      }),
      // Any priced ticket on an event not declared free, drafts included: payout setup is what
      // stands between that ticket and a sale, so the checklist should say so before they try.
      this.prisma.ticketType.count({
        where: {
          priceMinor: { gt: 0 },
          eventSession: { event: { organizationId: orgId, isFree: false } },
        },
      }),
      automaticPayoutProviders(this.prisma, this.config, orgId),
      routePayoutSetup(this.prisma, this.config, orgId),
    ]);
    const application = organizerApplication({
      ...org,
      saidNotTaxRegistered: Boolean(
        taxRegistrationType(org.registeredCountry, org.taxRegistrationKind)?.notRegistered,
      ),
      reviewCorrections: asCorrections(org.reviewCorrections),
      hasPaidEvents: paidTicketTypes > 0,
      payout: payoutSetupStatus(accounts, automatic, routeSetup),
    });
    return { organizationId: org.id, ...application };
  }

  /** For the organizer console (members), and staff holding ORGANIZER_READ. */
  async forMember(user: RequestUser, orgId: string) {
    await this.access.assertMember(user, orgId, undefined, {
      permission: AdminPermission.ORGANIZER_READ,
      operation: 'organization.read',
    });
    return this.compute(orgId);
  }

  /**
   * Send a complete application for approval.
   *
   * Idempotent: an application already under review is returned as it is, and nobody is
   * notified again.
   */
  async submit(user: RequestUser, orgId: string) {
    await this.access.assertMember(user, orgId, [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER]);
    const application = await this.compute(orgId);

    if (application.stage === 'UNDER_REVIEW') return application;
    if (application.stage === 'APPROVED') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This organization is already approved. There is nothing to submit.',
        HttpStatus.CONFLICT,
      );
    }
    if (application.stage === 'REJECTED' || application.stage === 'SUSPENDED') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This organization cannot be submitted for approval. Contact support.',
        HttpStatus.CONFLICT,
      );
    }
    if (!application.canSubmit) {
      const missing = application.items.filter((i) =>
        application.missingForApproval.includes(i.key),
      );
      throw new AppException(
        ErrorCodes.APPLICATION_INCOMPLETE,
        `Finish these before you submit: ${missing.map((i) => i.title.toLowerCase()).join('; ')}.`,
        HttpStatus.CONFLICT,
        { missing: application.missingForApproval },
      );
    }

    const now = new Date();
    // Compare-and-set: of two submits at once, one wins and notifies; the other is a no-op.
    const won = await this.prisma.organization.updateMany({
      where: { id: orgId, status: OrganizationStatus.PENDING, submittedForReviewAt: null },
      data: { submittedForReviewAt: now },
    });
    if (won.count === 0) return this.compute(orgId);

    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { name: true, contactEmail: true },
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: orgId,
      action: 'ORGANIZATION_APPLICATION_SUBMITTED',
      entityType: 'Organization',
      entityId: orgId,
      metadata: {
        resubmission: Boolean(application.correctionsRequestedAt),
        progress: application.progress,
      },
    });

    /*
      The admins hear about an organizer only now, when there is something they can decide.
      Same type and hourly digest key as the registration email it replaces, so a burst of
      submissions still costs one email per admin per hour; the dashboard count is exact.
      Never throws (AdminAudienceService): the submission is committed either way.
    */
    await this.audience.notifyAdmins(
      NotificationType.ORGANIZATION_REGISTERED,
      {
        organizationId: orgId,
        organizationName: org?.name ?? '',
        contactEmail: org?.contactEmail ?? null,
        registeredByUserId: user.id,
        link: this.adminLink(`/admin/organizers/${orgId}`),
      },
      { intentKey: registrationDigestIntent(now) },
    );
    return this.compute(orgId);
  }

  /**
   * A reviewer asks for specific corrections. The application leaves the review queue (it is
   * the organizer's turn) and the owners are told exactly what to change, with a link.
   */
  async requestCorrections(
    admin: RequestUser,
    orgId: string,
    corrections: ApplicationCorrection[],
  ) {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true, name: true, status: true },
    });
    if (!org) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organization not found.', HttpStatus.NOT_FOUND);
    }
    if (org.status !== OrganizationStatus.PENDING) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Corrections can be asked only of an organizer waiting for approval.',
        HttpStatus.CONFLICT,
      );
    }
    const clean = corrections
      .map((c) => ({ key: c.key, note: c.note.trim() }))
      .filter((c) => c.note.length > 0);
    if (clean.length === 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Say what to correct for at least one item.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const now = new Date();
    await this.prisma.organization.update({
      where: { id: orgId },
      data: {
        submittedForReviewAt: null,
        reviewCorrections: clean as unknown as Prisma.InputJsonValue,
        correctionsRequestedAt: now,
        correctionsRequestedByUserId: admin.id,
      },
    });
    await this.audit.record({
      actorUserId: admin.id,
      organizationId: orgId,
      action: 'ORGANIZATION_CORRECTIONS_REQUESTED',
      entityType: 'Organization',
      entityId: orgId,
      metadata: { corrections: clean },
    });
    await this.audience.notifyOrganizationOwners(
      orgId,
      NotificationType.ORGANIZATION_CHANGES_REQUESTED,
      {
        organizationId: orgId,
        organizationName: org.name,
        corrections: correctionsSentence(clean),
        link: this.organizerLink('/organizer/onboarding'),
      },
    );
    return this.compute(orgId);
  }

  private organizerLink(path: string): string | null {
    return this.link('organizer', path);
  }

  private adminLink(path: string): string | null {
    return this.link('admin', path);
  }

  private link(site: 'organizer' | 'admin', path: string): string | null {
    if (!this.config) return null;
    try {
      return redirectUrl(this.config, { site, path, purpose: 'organizer application link' });
    } catch (err) {
      this.logger.warn(`No ${site} link for the application email: ${err}`);
      return null;
    }
  }
}

function asCorrections(value: unknown): ApplicationCorrection[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (c): c is ApplicationCorrection =>
      !!c && typeof c === 'object' && typeof c.key === 'string' && typeof c.note === 'string',
  );
}
