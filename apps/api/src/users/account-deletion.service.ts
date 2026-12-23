import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { FeedbackKind, MemberStatus, Role, UserStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';
import { SuppressionService } from '../notifications/delivery/suppression.service';
import { currentConsent } from '../engagement/consent-purpose';
import { retentionFlags } from '../retention/retention-rules';
import {
  ACCOUNT_DELETION_REASONS,
  normaliseReason as knownReason,
  scrubComment,
  startOfUtcDay,
} from '../retention/exit-feedback';

/**
 * The longest the deletion answer waits for the optional "why are you leaving?" save. The
 * account is already deleted by then; this only bounds how long the person waits.
 */
export const EXIT_FEEDBACK_WAIT_MS = 2_000;

/**
 * Self-service account deletion.
 *
 * ── WHY THIS ANONYMISES RATHER THAN HARD-DELETES ──────────────────────────────────
 * Bookings, tickets, check-ins, payments, refunds, settlements and audit entries all
 * reference the user, and every one of them is a record the business is required to
 * keep: GST and Companies Act retention on financial records, chargeback windows on
 * payments, and fraud/dispute history. `DELETE FROM users` would either fail on those
 * foreign keys or silently orphan the financial history behind them.
 *
 * So the row survives with its identifiers and loses its person. What is left is a
 * booking that says "a customer bought two tickets for ₹1,660 on this date" — which is
 * what an auditor needs — attached to an account that no longer names anybody.
 *
 * ── WHAT IS ACTUALLY REMOVED ──────────────────────────────────────────────────────
 * Hard-deleted (no retention basis, no downstream references):
 *   - refresh tokens        → every session dies immediately
 *   - push subscriptions    → the device stops receiving anything
 *   - registered devices    → mobile push tokens revoked
 *   - notification preferences
 *   - notification history  → delivered messages contain event and booking detail
 *   - reviews               → public content authored by a person, not a business record
 *   - organizer follows and per-organizer preferences → who somebody follows is personal
 *   - "How was it?" request rows → which events somebody went to; their links stop working
 *
 * Kept as evidence, unlinked from the account:
 *   - communication consent rows (organizer email permissions). Any permission that was
 *     still granted gets a WITHDRAWAL row first, keyed by the email hash, so a new account
 *     opened later with the same address does not inherit it. Then `userId` is cleared.
 *     The rows hold a hash, never the address. Per-organizer suppressions hold only a hash
 *     too, and stay, so an unsubscribe outlives the account.
 *
 * Anonymised in place (referenced by records that must be kept):
 *   - user.email            → deleted+<id>@deleted.invalid  (frees the real address for
 *                             re-registration, and `.invalid` is reserved by RFC 2606 so
 *                             it can never be routed anywhere)
 *   - user.fullName         → "Deleted user"
 *   - user.passwordHash     → a fresh hash of an unguessable value, so the column stays
 *                             a valid bcrypt hash for any code that reads it while
 *                             matching no password that can ever be typed
 *   - booking.buyerName / buyerEmail / buyerPhone → the PII on retained financial rows, for account
 *                             bookings and for guest bookings made with the account's
 *                             VERIFIED email (plus the attendee fields on those tickets)
 *   - marketing consent     → email and phone snapshot; the consent evidence stays
 *   - ticket invites        → the recipient email/phone on invites to this person
 *   - feedback / support    → the sender email; the request itself stays
 *   - organizer platform feedback → the person and their comment; the 0-10 score stays in
 *                             the platform's average with no one behind it
 *
 * Left untouched deliberately: booking amounts, currencies, references, payment and
 * settlement rows, ticket serials, check-in facts. Those are the records being retained.
 *
 * ── ORGANIZERS ────────────────────────────────────────────────────────────────────
 * A sole active OWNER of an organization cannot delete their account. Doing so would
 * strand the organization's events, payouts and staff with nobody able to administer
 * them, and would mean a customer-facing action silently damaging a business. They are
 * told to transfer ownership first. Non-owner memberships are simply revoked.
 */
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Delete the caller's account.
   *
   * IDEMPOTENT. Calling it again on an already-deleted account returns the same success
   * result rather than a 404 — a mobile client that retries after a dropped response
   * must not be told its deletion failed when it succeeded.
   */
  async deleteMe(
    userId: string,
    // No IP or user agent: the deletion audit row must not retain anything that identifies
    // the person whose identity is being removed (see the audit entry below).
    options: { reason?: string; comment?: string } = {},
  ): Promise<{ status: 'DELETED'; deletedAt: string; alreadyDeleted: boolean }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        emailVerifiedAt: true,
        phone: true,
        phoneVerifiedAt: true,
        status: true,
        memberships: { select: { organizationId: true, role: true, status: true } },
      },
    });

    if (!user) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'User not found.', HttpStatus.NOT_FOUND);
    }

    if (user.status === UserStatus.DELETED) {
      return { status: 'DELETED', deletedAt: new Date().toISOString(), alreadyDeleted: true };
    }

    await this.assertNotSoleOrganizationOwner(user.memberships);

    const deletedAt = new Date();
    const anonymousEmail = `deleted+${user.id}@deleted.invalid`;
    // A real bcrypt hash of a value nobody holds. Storing a sentinel like "DELETED"
    // would leave a column that bcrypt.compare cannot process, which turns a login
    // attempt into a 500 instead of a clean rejection.
    const unusablePasswordHash = await bcrypt.hash(
      `deleted:${user.id}:${deletedAt.toISOString()}:${Math.random()}`,
      10,
    );

    await this.prisma.$transaction(async (tx) => {
      // Sessions first. If anything later in the transaction fails the whole thing
      // rolls back, but ordering it first means the intent is unambiguous in review.
      await tx.refreshToken.deleteMany({ where: { userId } });
      await tx.pushSubscription.deleteMany({ where: { userId } });
      // Mobile push devices. The FK cascades, but the row is removed explicitly here so
      // revocation is part of the same transaction rather than a side effect of a
      // delete that never happens (the user row is anonymised, not deleted).
      await tx.userDevice.deleteMany({ where: { userId } });
      await tx.notificationPreference.deleteMany({ where: { userId } });
      await tx.notification.deleteMany({ where: { userId } });
      await tx.review.deleteMany({ where: { userId } });
      // "How was it?" requests say which events this person went to. No retention basis.
      await tx.eventFeedbackRequest.deleteMany({ where: { userId } });
      // What they told us about ETicketsGo as an organizer: the score stays, unattributed; the
      // comment goes, because free text can name the person or the people they work with.
      await tx.organizerPlatformFeedback.updateMany({
        where: { userId },
        data: { userId: null, comment: null },
      });

      // Following is personal data with no retention basis.
      await tx.organizerFollow.deleteMany({ where: { userId } });
      // Saved events say what the person is interested in. The row is anonymised, not deleted, so
      // the foreign key's cascade never fires: remove them here.
      await tx.savedEvent.deleteMany({ where: { userId } });
      await tx.organizerNotificationPreference.deleteMany({ where: { userId } });

      /*
        Consent is evidence and stays, but it must not outlive the person's intent: an open
        grant is closed with a withdrawal row first, keyed by the email hash, so a future
        account with the same address starts from "no". Then the rows lose the account link.
      */
      const subjectHash = user.email ? SuppressionService.hash('email', user.email) : null;
      const consentRows = await tx.communicationConsent.findMany({
        where: {
          OR: [
            { userId },
            ...(user.email ? [{ subjectHash: SuppressionService.match('email', user.email) }] : []),
          ],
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
      const scopes = new Map<
        string,
        { purpose: string; organizationId: string | null; channel: string }
      >();
      for (const r of consentRows) {
        scopes.set(`${r.purpose}|${r.organizationId ?? ''}|${r.channel}`, r);
      }
      for (const scope of scopes.values()) {
        if (
          !subjectHash ||
          !currentConsent(consentRows, scope.purpose, scope.organizationId, scope.channel).granted
        ) {
          continue;
        }
        await tx.communicationConsent.create({
          data: {
            userId: null,
            subjectHash,
            organizationId: scope.organizationId,
            purpose: scope.purpose,
            channel: scope.channel,
            granted: false,
            source: 'withdrawn-on-account-deletion',
          },
        });
      }
      await tx.communicationConsent.updateMany({ where: { userId }, data: { userId: null } });

      // Membership rows go; the organizations themselves are untouched.
      await tx.organizationMember.deleteMany({ where: { userId } });

      // Financial records stay; the personal data on them does not.
      await tx.booking.updateMany({
        where: { userId },
        data: { buyerName: 'Deleted user', buyerEmail: anonymousEmail, buyerPhone: null },
      });

      /*
        ── IDENTIFIERS THIS PERSON HAS PROVED ARE THEIRS ──────────────────────────────
        Rows keyed by an address rather than by the account (guest bookings, invites sent to
        an address, consent given at a guest checkout) are only scrubbed when the account
        PROVED it holds that address. `User.email` on an email sign-up has never been proved
        (`emailVerifiedAt` is null), and anybody can sign up with somebody else's address.
        Without this rule, opening an account with a stranger's email and deleting it would
        wipe the stranger's guest bookings and pending ticket transfers.
      */
      const verifiedEmail =
        user.emailVerifiedAt && user.email ? user.email.trim().toLowerCase() : null;
      const verifiedPhone = user.phoneVerifiedAt && user.phone ? user.phone : null;

      /*
        Marketing consent is evidence and the rows stay: `granted`, `source`, `createdAt`,
        `country` and `policyVersion` still prove what was agreed, and when it was withdrawn.
        Only the subject goes - the email (a NOT NULL column, so the same reserved
        `.invalid` address as the user row) and the phone snapshot.
      */
      await tx.marketingConsent.updateMany({
        where: { OR: [{ userId }, ...(verifiedEmail ? [{ email: verifiedEmail }] : [])] },
        data: { email: anonymousEmail, phone: null },
      });

      /*
        Ticket invites and transfers addressed to this person. The invite row is the transfer
        ledger and stays (status, ticket, token hash, timestamps); only the recipient's
        address goes. An invite this account ACCEPTED was sent to this person whatever the
        address said; otherwise the address must be one the account proved.
      */
      const inviteTargets: Prisma.TicketInviteWhereInput[] = [{ acceptedByUserId: userId }];
      if (verifiedEmail) {
        inviteTargets.push({ email: { equals: verifiedEmail, mode: 'insensitive' } });
      }
      if (verifiedPhone) inviteTargets.push({ phone: verifiedPhone });
      await tx.ticketInvite.updateMany({
        where: { OR: inviteTargets },
        data: { email: null, phone: null },
      });

      // Support requests and feedback stay (a complaint is a record), without the address.
      await tx.feedback.updateMany({
        where: { userId, email: { not: null } },
        data: { email: anonymousEmail },
      });

      /*
        Guest bookings this person made before (or without) signing in: same treatment as
        their account bookings, but only for an address the account proved (see above).
        Identity fields only - amounts, currency, status, reference, tax and every payment,
        refund, receipt and payout row are untouched.
      */
      if (verifiedEmail) {
        const guestBookings = await tx.booking.findMany({
          where: { userId: null, buyerEmail: { equals: verifiedEmail, mode: 'insensitive' } },
          select: { id: true },
        });
        const guestBookingIds = guestBookings.map((b) => b.id);
        if (guestBookingIds.length > 0) {
          await tx.booking.updateMany({
            where: { id: { in: guestBookingIds }, userId: null },
            data: { buyerName: 'Deleted user', buyerEmail: anonymousEmail, buyerPhone: null },
          });
          /*
            The attendee details the buyer typed onto those tickets. A ticket somebody has
            since CLAIMED into their own account (attendeeUserId set) is that person's, not
            this one's, and is left alone. Serial, status and validity are kept, as below.
          */
          await tx.ticket.updateMany({
            where: { bookingId: { in: guestBookingIds }, attendeeUserId: null },
            data: ANONYMISED_ATTENDEE_FIELDS,
          });
          /*
            "How was it?" requests sent to them as a guest, with any rating and comment they
            gave: removed, like the account's own requests and reviews above.
          */
          await tx.eventFeedbackRequest.deleteMany({
            where: { bookingId: { in: guestBookingIds } },
          });
        }
      }

      /**
       * Tickets assigned to this person lose the attribution and the personal fields on
       * them, but keep their serial, status and validity: the ticket is still a valid
       * entitlement and somebody may be about to walk through a gate with it. Deleting
       * an account is not the same as cancelling the tickets it bought.
       */
      await tx.ticket.updateMany({
        where: { attendeeUserId: userId },
        data: { attendeeUserId: null, ...ANONYMISED_ATTENDEE_FIELDS },
      });

      await tx.user.update({
        where: { id: userId },
        data: {
          status: UserStatus.DELETED,
          email: anonymousEmail,
          fullName: 'Deleted user',
          /*
            The verified phone number is personal data like the email, and it was left on
            the row. It is also unique, so keeping it stopped anyone else from ever verifying
            that number. Cleared with its verification time.
          */
          phone: null,
          phoneVerifiedAt: null,
          passwordHash: unusablePasswordHash,
          roles: [Role.CUSTOMER],
        },
      });

      /**
       * Audit entry with NO personal data in it.
       *
       * The obligation is to show that a deletion happened, was requested by the account
       * holder, and when. Recording the old email here would defeat the deletion — the
       * audit log is exactly the sort of long-lived table that a subject-access request
       * would later surface. The user id is enough to tie it to the (now anonymous) row.
       */
      await tx.auditLog.create({
        data: {
          actorUserId: userId,
          action: 'USER_SELF_DELETED',
          entityType: 'User',
          entityId: userId,
          metadata: {
            // A free-text reason is user-supplied and could contain anything, so it is
            // bounded and stored only as a coarse category when recognised.
            reason: normaliseReason(options.reason),
          },
          /*
            No IP and no user agent, in the metadata or in `AuditLog.ip`. They used to be kept
            here, and an IP next to "this account deleted itself" is exactly the identifying
            link the deletion removes everywhere else. The actor id and the time are the
            evidence the record exists for.
          */
        },
      });
    });

    // The identifier only — never the email that was just anonymised.
    this.logger.log(`Account deleted (self-service): user=${userId}`);

    /*
      The deletion has COMMITTED above; the optional feedback is written only afterwards, so it
      can never block it. It must not delay the answer either: a failure is logged and dropped,
      and a save that hangs is not waited for beyond EXIT_FEEDBACK_WAIT_MS (it may still land).
    */
    const feedback = this.recordLeavingFeedback(user.memberships.length > 0, options).catch(
      (err) => {
        // Optional feedback must never turn a completed deletion into an error.
        this.logger.warn(`deletion feedback not stored - ${(err as Error).name}`);
      },
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      feedback,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, EXIT_FEEDBACK_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    return { status: 'DELETED', deletedAt: deletedAt.toISOString(), alreadyDeleted: false };
  }

  /**
   * "Why are you leaving?", kept WITHOUT the person (behind EXIT_FEEDBACK_ENABLED).
   *
   * A Feedback row with no user, no email, the reason code, the comment with addresses and
   * numbers scrubbed, a random id, no support reference, and both timestamps rounded to the day, so it
   * cannot be matched to this deletion's audit row by time or by order. `audience` says whether the account belonged to an organizer
   * team (there is no separate "close my organizer account" flow: an organizer leaves by
   * deleting their account). Nothing is written when neither a reason nor a comment was given.
   */
  private async recordLeavingFeedback(
    wasOrganizer: boolean,
    options: { reason?: string; comment?: string },
  ): Promise<void> {
    if (!retentionFlags(this.config).exitFeedback) return;
    const reason = knownReason(ACCOUNT_DELETION_REASONS, options.reason);
    const comment = scrubComment(options.comment);
    if (!reason && !comment) return;
    /*
      Nothing on the row may carry the moment of the deletion, which the audit row (naming the
      account) records to the millisecond: a random id (a cuid embeds its creation time), both
      timestamps set to the day, and no support reference (see below).
    */
    const day = startOfUtcDay(new Date());
    const id = randomUUID();
    await this.prisma.$transaction(async (tx) => {
      await tx.feedback.create({
        data: {
          id,
          kind: FeedbackKind.ACCOUNT_DELETION,
          userId: null,
          email: null,
          subject: reason ?? 'OTHER',
          message: comment ?? '',
          status: 'CLOSED',
          metadata: {
            reason: reason ?? 'OTHER',
            audience: wasOrganizer ? 'ORGANIZER' : 'CUSTOMER',
          },
          createdAt: day,
          updatedAt: day,
        },
      });
      // The insert trigger stamps the next support reference, whose place in the sequence
      // would date the row between its neighbours. This is not a support request: no reference.
      await tx.feedback.update({
        where: { id },
        data: { reference: null, updatedAt: day },
      });
    });
  }

  /**
   * Refuse when the caller is the only active owner of an organization.
   *
   * Checked per organization: someone may own one and merely staff another.
   */
  private async assertNotSoleOrganizationOwner(
    memberships: { organizationId: string; role: Role; status: MemberStatus }[],
  ): Promise<void> {
    const ownedOrgIds = memberships
      .filter((m) => m.role === Role.ORGANIZER_OWNER && m.status === MemberStatus.ACTIVE)
      .map((m) => m.organizationId);

    if (ownedOrgIds.length === 0) return;

    const otherOwners = await this.prisma.organizationMember.groupBy({
      by: ['organizationId'],
      where: {
        organizationId: { in: ownedOrgIds },
        role: Role.ORGANIZER_OWNER,
        status: MemberStatus.ACTIVE,
      },
      _count: { _all: true },
    });

    const countByOrg = new Map(otherOwners.map((row) => [row.organizationId, row._count._all]));
    const stranded = ownedOrgIds.filter((id) => (countByOrg.get(id) ?? 0) <= 1);

    if (stranded.length > 0) {
      throw new AppException(
        ErrorCodes.ACCOUNT_DELETION_BLOCKED,
        'You are the only owner of an organization. Transfer ownership to another owner before deleting your account.',
        HttpStatus.CONFLICT,
        { organizationCount: stranded.length },
      );
    }
  }
}

/**
 * The personal fields on a ticket, cleared. Serial, status, QR nonce and validity are not
 * here on purpose: deleting an account is not cancelling the tickets it bought.
 */
const ANONYMISED_ATTENDEE_FIELDS = {
  holderName: null,
  holderEmail: null,
  attendeePhone: null,
  attendeeCompany: null,
  attendeeDesignation: null,
  attendeeStudentId: null,
  attendeeMemberId: null,
  attendeeCustomFields: Prisma.DbNull,
} satisfies Prisma.TicketUpdateManyMutationInput;

/**
 * Reduce a free-text reason to a known category, or drop it.
 *
 * The reason is optional product analytics, not a record worth keeping verbatim: a user
 * typing their grievance into it would have that text retained in an audit table that
 * survives the deletion they just asked for.
 */
const KNOWN_REASONS = new Set<string>(ACCOUNT_DELETION_REASONS);

function normaliseReason(reason?: string): string | null {
  if (!reason) return null;
  const upper = reason.trim().toUpperCase();
  return KNOWN_REASONS.has(upper) ? upper : 'OTHER';
}
