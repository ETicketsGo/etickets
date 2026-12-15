import { HttpStatus, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  SuppressionReason,
  getApplicablePolicy,
  policyVersionLabel,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { MarketingConsentService } from '../notifications/marketing-consent.service';
import { SuppressionService } from '../notifications/delivery/suppression.service';
import { AppException, ErrorCodes } from '../common/errors';
import {
  ConsentPurpose,
  ORGANIZER_PURPOSES,
  currentConsent,
  feedbackRequestsAllowed,
  GUEST_CHECKOUT_SOURCE,
  guestFeedbackDecision,
  type GuestFeedbackDecision,
  isOrganizerPurpose,
  type ConsentRecord,
  type CurrentConsent,
  type OrganizerPurpose,
} from './consent-purpose';

/** Who the decision is about. An account when there is one, and always an email. */
export interface ConsentSubject {
  userId?: string | null;
  email: string;
}

/** How the decision was made. Set by the server; a client never chooses its own source. */
export interface ConsentDecisionContext {
  source: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Who did it, for the audit row. Null for a signed link (no session). */
  actorUserId?: string | null;
  /** The market whose text was shown. Only used to pick the policy version. */
  country?: string | null;
  /**
   * True only for the person's ACCOUNT-WIDE marketing email setting. Only that decision may
   * lift an "unsubscribe from all marketing email". Set by the server, never by a client.
   */
  accountWide?: boolean;
  /**
   * False when the decision must NOT lift an earlier unsubscribe from this organizer. Guest
   * checkout passes false: the address there is unverified, so a box ticked by whoever typed it
   * must never undo an unsubscribe the address's owner made. Default true (the person's own
   * account or follow screen).
   */
  liftSuppression?: boolean;
  /**
   * The evidence of a choice made on a form (guest checkout): the booking it was made on, the
   * version and exact text of the words shown, and their language. Stored on the row as given;
   * the caller looks the text up from the version, never from the client.
   */
  evidence?: {
    bookingId?: string | null;
    wordingVersion?: string | null;
    wordingText?: string | null;
    locale?: string | null;
  };
}

export interface ConsentDecision {
  purpose: string;
  organizationId: string | null;
  granted: boolean;
  channel?: string;
}

type Tx = Prisma.TransactionClient;

/** The audit actions. Two names, so a search for withdrawals finds only withdrawals. */
export const CONSENT_GRANTED = 'COMMUNICATION_CONSENT_GRANTED';
export const CONSENT_WITHDRAWN = 'COMMUNICATION_CONSENT_WITHDRAWN';

/**
 * Records and answers "may we send this person this kind of message, from this sender?".
 *
 * ── THE DEFAULT IS NO ──────────────────────────────────────────────────────────────
 * Same rule as `MarketingConsentService`: no row means no consent. Following an organizer
 * writes NO row here. A follower is not a subscriber until they say so, in words that name
 * the organizer and the kind of email.
 *
 * ── EVIDENCE, NOT STATE ────────────────────────────────────────────────────────────
 * Every decision is an INSERT plus an audit entry. Nothing here updates or deletes a consent
 * row, so the history a regulator or the person asks for is complete.
 */
@Injectable()
export class CommunicationConsentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly marketing: MarketingConsentService,
    private readonly suppression: SuppressionService,
  ) {}

  /** The hash the rows are keyed by. The same one `SuppressedDestination` uses for email. */
  static subjectHash(email: string): string {
    return SuppressionService.hash('email', email);
  }

  /** The policy label stored on every row: the MARKETING text, for the person's market. */
  static policyVersion(country?: string | null): string {
    return policyVersionLabel(getApplicablePolicy('MARKETING', country));
  }

  /**
   * Record one decision. Inside the caller's transaction when given one, so a follow, a
   * preference change or an unsubscribe and its consent rows commit together or not at all.
   */
  async record(
    subject: ConsentSubject,
    decision: ConsentDecision,
    context: ConsentDecisionContext,
    tx?: Tx,
  ): Promise<void> {
    const channel = decision.channel ?? 'email';
    const policyVersion = CommunicationConsentService.policyVersion(context.country);

    if (decision.purpose === ConsentPurpose.MARKETING_EMAIL && !decision.organizationId) {
      /*
        Platform marketing email has ONE store, `MarketingConsent`, which the sender already
        reads. Writing it here too would create a second answer that can disagree.
      */
      await this.marketing.record(
        { userId: subject.userId ?? null, email: subject.email },
        'email',
        decision.granted,
        {
          source: context.source,
          ipAddress: context.ipAddress ?? null,
          userAgent: context.userAgent ?? null,
          country: context.country ?? null,
          policyVersion,
          accountWide: context.accountWide === true,
        },
      );
    } else if (decision.purpose === ConsentPurpose.FEEDBACK_REQUESTS) {
      /*
        "How was it?" emails from ETicketsGo. Platform-wide, so never with an organizer, and
        never touching any suppression: saying no to feedback requests is not leaving marketing.
      */
      if (decision.organizationId) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'Feedback requests are not scoped to an organizer.',
          HttpStatus.BAD_REQUEST,
        );
      }
      const db = tx ?? this.prisma;
      await db.communicationConsent.create({
        data: {
          userId: subject.userId ?? null,
          subjectHash: CommunicationConsentService.subjectHash(subject.email),
          organizationId: null,
          purpose: ConsentPurpose.FEEDBACK_REQUESTS,
          channel,
          granted: decision.granted,
          source: context.source,
          policyVersion,
          ipAddress: context.ipAddress ?? null,
          userAgent: context.userAgent?.slice(0, 300) ?? null,
          ...evidenceColumns(context),
        },
      });
    } else {
      if (!decision.organizationId || !isOrganizerPurpose(decision.purpose)) {
        throw new AppException(
          ErrorCodes.VALIDATION_FAILED,
          'This consent needs an organizer.',
          HttpStatus.BAD_REQUEST,
        );
      }
      const db = tx ?? this.prisma;
      await db.communicationConsent.create({
        data: {
          userId: subject.userId ?? null,
          subjectHash: CommunicationConsentService.subjectHash(subject.email),
          organizationId: decision.organizationId,
          purpose: decision.purpose,
          channel,
          granted: decision.granted,
          source: context.source,
          policyVersion,
          ipAddress: context.ipAddress ?? null,
          userAgent: context.userAgent?.slice(0, 300) ?? null,
          ...evidenceColumns(context),
        },
      });
      /*
        An explicit opt-in for THIS organizer lifts an earlier unsubscribe from this organizer,
        and only that (owner decision 2026-10-28). Without it the suppression would silently
        overrule the consent they just gave.

        Only reason UNSUBSCRIBED. A spam complaint about this organizer's mail is never
        lifted by a preference change; that takes an operator. Other organizers are not
        touched. Lifted, never deleted, so the history stays.

        An "unsubscribe from all marketing email" is NOT lifted here. The consent row above is
        recorded, but it takes effect only once the person turns marketing email back on in
        their account-wide settings (see `MarketingConsentService.record`).
      */
      if (decision.granted && channel === 'email' && context.liftSuppression !== false) {
        await db.organizerSuppression.updateMany({
          where: {
            organizationId: decision.organizationId,
            channel: 'email',
            destinationHash: SuppressionService.match('email', subject.email),
            reason: SuppressionReason.UNSUBSCRIBED,
            liftedAt: null,
          },
          data: { liftedAt: new Date() },
        });
      }
    }

    const entry = {
      actorUserId: context.actorUserId ?? null,
      organizationId: decision.organizationId ?? null,
      action: decision.granted ? CONSENT_GRANTED : CONSENT_WITHDRAWN,
      entityType: 'CommunicationConsent',
      entityId: subject.userId ?? null,
      // No email here. The audit log outlives an account deletion; the address must not.
      metadata: {
        purpose: decision.purpose,
        channel,
        source: context.source,
        policyVersion,
        ...(context.evidence?.bookingId ? { bookingId: context.evidence.bookingId } : {}),
        ...(context.evidence?.wordingVersion
          ? { wordingVersion: context.evidence.wordingVersion }
          : {}),
      },
      ip: context.ipAddress ?? null,
    };
    if (tx) await this.audit.recordInTransaction(tx, entry);
    else await this.audit.record(entry);
  }

  /** Every scoped row for the subject, matched by account OR by email hash. */
  async scopedRows(subject: ConsentSubject, organizationId?: string): Promise<ConsentRecord[]> {
    const subjectHash = SuppressionService.match('email', subject.email);
    return this.prisma.communicationConsent.findMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        OR: [...(subject.userId ? [{ userId: subject.userId }] : []), { subjectHash }],
      },
      select: {
        purpose: true,
        organizationId: true,
        channel: true,
        granted: true,
        source: true,
        policyVersion: true,
        createdAt: true,
      },
    });
  }

  /**
   * Whether "How was it?" emails may go to this ACCOUNT: no withdrawal on file (the default is
   * yes, see `feedbackRequestsAllowed`; guest-checkout ticks are ignored). Matched by account OR
   * by email hash, like every read. Guests are answered by `guestFeedbackForEvent`.
   */
  async feedbackRequests(
    subject: ConsentSubject,
  ): Promise<{ granted: boolean; decidedAt: Date | null }> {
    const subjectHash = SuppressionService.match('email', subject.email);
    const rows = await this.prisma.communicationConsent.findMany({
      where: {
        purpose: ConsentPurpose.FEEDBACK_REQUESTS,
        organizationId: null,
        OR: [...(subject.userId ? [{ userId: subject.userId }] : []), { subjectHash }],
      },
      select: {
        purpose: true,
        organizationId: true,
        channel: true,
        granted: true,
        source: true,
        policyVersion: true,
        createdAt: true,
      },
    });
    // Guest-checkout ticks never decide for the account (see `feedbackRequestsAllowed`).
    const own = rows.filter((r) => r.source !== GUEST_CHECKOUT_SOURCE);
    const latest = currentConsent(own, ConsentPurpose.FEEDBACK_REQUESTS, null);
    return { granted: feedbackRequestsAllowed(own), decidedAt: latest.decidedAt };
  }

  /**
   * Whether a GUEST may be asked "How was it?" about one event (`guestFeedbackDecision`): a box
   * ticked on a booking of THIS event, and no stop on the address that was not followed by an
   * opt-in from the person's own account.
   */
  async guestFeedbackForEvent(email: string, eventId: string): Promise<GuestFeedbackDecision> {
    const rows = await this.prisma.communicationConsent.findMany({
      where: {
        purpose: ConsentPurpose.FEEDBACK_REQUESTS,
        organizationId: null,
        subjectHash: SuppressionService.match('email', email),
      },
      select: {
        purpose: true,
        organizationId: true,
        channel: true,
        granted: true,
        source: true,
        policyVersion: true,
        createdAt: true,
        bookingId: true,
      },
    });
    const tickedOn = rows.filter((r) => r.granted && r.bookingId).map((r) => r.bookingId as string);
    const ofEvent = tickedOn.length
      ? await this.prisma.booking.findMany({
          where: { id: { in: tickedOn }, eventId },
          select: { id: true },
        })
      : [];
    return guestFeedbackDecision(rows, new Set(ofEvent.map((b) => b.id)));
  }

  /**
   * Whether optional mail (a "How was it?" email) must not go to this address: an active
   * suppression of either scope - a hard bounce, a spam complaint, an unsubscribe from all
   * marketing email. Unlike `SuppressionService.isSuppressed` this does NOT fail open: a lookup
   * error throws, so the sweep records a failure and tries later instead of mailing blind.
   */
  async optionalEmailSuppressed(email: string): Promise<boolean> {
    const now = new Date();
    const row = await this.prisma.suppressedDestination.findFirst({
      where: {
        channel: 'email',
        destinationHash: SuppressionService.match('email', email),
        liftedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * The language of a guest's newest granted "How was it?" choice from checkout, so the email
   * is in the language the box was shown in. Null when unknown.
   */
  async guestChoiceLocale(email: string): Promise<string | null> {
    const row = await this.prisma.communicationConsent.findFirst({
      where: {
        purpose: ConsentPurpose.FEEDBACK_REQUESTS,
        organizationId: null,
        granted: true,
        subjectHash: SuppressionService.match('email', email),
        locale: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      select: { locale: true },
    });
    return row?.locale ?? null;
  }

  /** The current state of every organizer purpose for one organizer. */
  async organizerState(
    subject: ConsentSubject,
    organizationId: string,
  ): Promise<Record<OrganizerPurpose, CurrentConsent>> {
    const rows = await this.scopedRows(subject, organizationId);
    return Object.fromEntries(
      ORGANIZER_PURPOSES.map((p) => [p, currentConsent(rows, p, organizationId)]),
    ) as Record<OrganizerPurpose, CurrentConsent>;
  }

  /**
   * Whether this address has a standing stop on one organizer's purpose: the newest decision
   * NOT made by a guest-checkout tick is a withdrawal (the follow screen, an unsubscribe link,
   * one-click). A guest tick must not override it -- anyone who knows the address could make
   * one -- so the guest-checkout path checks this and records nothing while it is true. Only
   * the person's own signed-in choice lifts the stop.
   */
  async organizerStopStands(
    email: string,
    organizationId: string,
    purpose: OrganizerPurpose,
  ): Promise<boolean> {
    const rows = await this.scopedRows({ userId: null, email }, organizationId);
    const own = rows.filter((r) => r.source !== GUEST_CHECKOUT_SOURCE);
    const state = currentConsent(own, purpose, organizationId);
    return state.decidedAt !== null && !state.granted;
  }

  /** Platform marketing email, read from its own store. */
  async platformMarketingEmail(subject: ConsentSubject): Promise<CurrentConsent> {
    const [state] = await this.marketing.stateFor(
      { userId: subject.userId ?? null, email: subject.email },
      ['email'],
    );
    return {
      purpose: ConsentPurpose.MARKETING_EMAIL,
      organizationId: null,
      channel: 'email',
      granted: state?.granted ?? false,
      decidedAt: state?.decidedAt ?? null,
      source: state?.source ?? null,
      policyVersion: null,
    };
  }

  /**
   * Whether the person's "unsubscribe from all marketing email" is in force: an active
   * MARKETING-scope UNSUBSCRIBED suppression. Only the account-wide marketing email setting
   * lifts it. Read so the follow screens can say why organizer email will not arrive.
   */
  async globalMarketingUnsubscribed(email: string): Promise<boolean> {
    const row = await this.prisma.suppressedDestination.findFirst({
      where: {
        channel: 'email',
        destinationHash: SuppressionService.match('email', email),
        scope: 'MARKETING',
        reason: SuppressionReason.UNSUBSCRIBED,
        liftedAt: null,
      },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * May this organizer email this person for this purpose, right now?
   *
   * All three must hold: a granted consent row for exactly this organizer and purpose, no
   * unsubscribe from this organizer, and no suppression of either scope (an address that does
   * not work, a complaint, or an unsubscribe from all marketing email).
   */
  async mayEmailForOrganizer(
    subject: ConsentSubject,
    organizationId: string,
    purpose: OrganizerPurpose,
  ): Promise<boolean> {
    const rows = await this.scopedRows(subject, organizationId);
    if (!currentConsent(rows, purpose, organizationId).granted) return false;
    const blocked = await this.prisma.organizerSuppression.findFirst({
      where: {
        organizationId,
        channel: 'email',
        destinationHash: SuppressionService.match('email', subject.email),
        liftedAt: null,
      },
      select: { id: true },
    });
    if (blocked) return false;
    return !(await this.suppression.isSuppressed('email', subject.email, 'marketing'));
  }

  /**
   * The person's whole consent history, both stores merged, newest first.
   * What a data-subject access request returns, and what the account page shows.
   */
  async history(subject: ConsentSubject, limit = 200) {
    const [scoped, platform] = await Promise.all([
      this.prisma.communicationConsent.findMany({
        where: {
          OR: [
            ...(subject.userId ? [{ userId: subject.userId }] : []),
            { subjectHash: SuppressionService.match('email', subject.email) },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          purpose: true,
          organizationId: true,
          channel: true,
          granted: true,
          source: true,
          policyVersion: true,
          createdAt: true,
        },
      }),
      this.marketing.history({ userId: subject.userId ?? null, email: subject.email }),
    ]);
    const merged = [
      ...scoped,
      ...platform
        .filter((r) => r.channel === 'email')
        .map((r) => ({
          purpose: ConsentPurpose.MARKETING_EMAIL as string,
          organizationId: null,
          channel: r.channel,
          granted: r.granted,
          source: r.source,
          policyVersion: null,
          createdAt: r.createdAt,
        })),
    ];
    merged.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return merged.slice(0, limit);
  }
}

/** The evidence columns of a consent row, from the decision context. Clipped, never trusted. */
function evidenceColumns(context: ConsentDecisionContext) {
  const e = context.evidence;
  if (!e) return {};
  return {
    bookingId: e.bookingId ?? null,
    wordingVersion: e.wordingVersion?.slice(0, 64) ?? null,
    wordingText: e.wordingText?.slice(0, 500) ?? null,
    locale: e.locale?.slice(0, 16) ?? null,
  };
}
