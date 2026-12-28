import { HttpStatus, Injectable } from '@nestjs/common';
import { isReservedEmail } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';

/**
 * "Download my data": the signed-in person's own records as one JSON document (the right of
 * access under India's DPDP Act and GDPR-style laws).
 *
 * ── HOW THE FILE IS KEPT SAFE ─────────────────────────────────────────────────────
 * Every query below names its columns (`select`), and every section is then copied field by
 * field into a plain object. Nothing is spread from a database row. So a column added to a
 * table later never appears in the export until somebody adds it here on purpose, and the
 * spec pins the exact keys of every section.
 *
 * Never included, by construction (no query selects them):
 *   - password hashes, MFA secrets and recovery codes, refresh/session tokens, reset codes
 *   - ticket serials, nonces and QR data (a ticket's serial is what its QR code carries, so a
 *     forwarded export must not be a set of usable tickets), vendor barcodes
 *   - payment rows, provider references and raw provider payloads, card data
 *   - refund reasons and manual-review notes (staff and organizer text), fraud/risk fields
 *   - push tokens (devices show platform and date only)
 *   - consent IP addresses, user agents and email hashes
 *   - support request metadata (browser, URL, internal triage fields)
 *   - the names and emails a buyer typed onto tickets for OTHER people, and the buyer on a
 *     booking somebody else made for this person (only the ticket itself is listed)
 *   - audit log rows and anything about staff
 *
 * ── WHOSE BOOKINGS ────────────────────────────────────────────────────────────────
 * The account's own bookings, plus guest bookings made with the account's VERIFIED email
 * address - the same rule account deletion uses (account-deletion.service.ts), so what the
 * person can download is what deletion would anonymise. An unverified address proves nothing,
 * so guest bookings are never matched on it.
 *
 * ── LIMITS ────────────────────────────────────────────────────────────────────────
 * Built synchronously: at our scale one person's records are small. Each list is capped
 * (SECTION_LIMIT, newest first) and says so with `truncated`, so a very old, very busy account
 * still gets a file instead of a timeout; support can send the rest by hand.
 *
 * Three files per person per hour (EXPORTS_PER_HOUR). The count is read from the audit log,
 * which records every export (who and when, never the content), so the limit is per account
 * whichever device or network asks. The route also carries a per-client throttle.
 */
export const SECTION_LIMIT = 500;
export const EXPORTS_PER_HOUR = 3;
export const DATA_EXPORT_AUDIT_ACTION = 'USER_DATA_EXPORTED';
export const DATA_EXPORT_FORMAT_VERSION = 1;

const HOUR_MS = 60 * 60 * 1000;

interface Section<T> {
  items: T[];
  truncated: boolean;
}

function section<T>(rows: T[]): Section<T> {
  return { items: rows.slice(0, SECTION_LIMIT), truncated: rows.length > SECTION_LIMIT };
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

@Injectable()
export class PersonalDataExportService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Refuses a fourth export inside an hour, then writes the audit row BEFORE building the file:
   * if the row cannot be written the export is refused, because an access to a person's whole
   * record that leaves no trace is the thing the audit exists to prevent.
   */
  async exportFor(userId: string, now: Date = new Date()) {
    const recent = await this.prisma.auditLog.count({
      where: {
        actorUserId: userId,
        action: DATA_EXPORT_AUDIT_ACTION,
        createdAt: { gte: new Date(now.getTime() - HOUR_MS) },
      },
    });
    if (recent >= EXPORTS_PER_HOUR) {
      throw new AppException(
        ErrorCodes.RATE_LIMITED,
        `You can download your data ${EXPORTS_PER_HOUR} times an hour. Please try again later.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        emailVerifiedAt: true,
        phone: true,
        phoneVerifiedAt: true,
        fullName: true,
        locale: true,
        countryOfResidence: true,
        status: true,
        createdAt: true,
      },
    });
    if (!user || user.status === 'DELETED') {
      throw new AppException(ErrorCodes.NOT_FOUND, 'User not found.', HttpStatus.NOT_FOUND);
    }

    // Who and when. Never what was in the file.
    await this.prisma.auditLog.create({
      data: {
        actorUserId: userId,
        action: DATA_EXPORT_AUDIT_ACTION,
        entityType: 'User',
        entityId: userId,
        metadata: { formatVersion: DATA_EXPORT_FORMAT_VERSION },
      },
    });

    const realEmail = isReservedEmail(user.email) ? null : user.email;
    const verifiedEmail = realEmail && user.emailVerifiedAt ? realEmail : null;

    const [
      bookings,
      assignedTickets,
      notificationPreferences,
      follows,
      saved,
      organizerPreferences,
      reviews,
      requests,
      devices,
      communicationConsents,
      marketingConsents,
    ] = await Promise.all([
      this.bookings(userId, verifiedEmail),
      this.assignedTickets(userId),
      this.prisma.notificationPreference.findMany({
        where: { userId },
        select: { type: true, channel: true, enabled: true, updatedAt: true },
        orderBy: [{ type: 'asc' }, { channel: 'asc' }],
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.organizerFollow.findMany({
        where: { userId },
        select: { createdAt: true, organization: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.savedEvent.findMany({
        where: { userId },
        select: { createdAt: true, event: { select: { title: true, slug: true } } },
        orderBy: { createdAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.organizerNotificationPreference.findMany({
        where: { userId },
        select: {
          newEvents: true,
          earlyAccess: true,
          offers: true,
          cadence: true,
          updatedAt: true,
          organization: { select: { name: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.review.findMany({
        where: { userId },
        select: {
          rating: true,
          comment: true,
          createdAt: true,
          updatedAt: true,
          event: { select: { title: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.feedback.findMany({
        where: { userId },
        select: {
          reference: true,
          kind: true,
          subject: true,
          message: true,
          rating: true,
          status: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.userDevice.findMany({
        where: { userId },
        select: { platform: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.communicationConsent.findMany({
        where: { userId },
        select: {
          organizationId: true,
          purpose: true,
          channel: true,
          granted: true,
          source: true,
          policyVersion: true,
          wordingText: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
      this.prisma.marketingConsent.findMany({
        where: { userId },
        select: {
          channel: true,
          granted: true,
          source: true,
          country: true,
          policyVersion: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: SECTION_LIMIT + 1,
      }),
    ]);

    // Consent rows hold an organization id; the person needs the organizer's name.
    const orgIds = [
      ...new Set(communicationConsents.map((c) => c.organizationId).filter(Boolean)),
    ] as string[];
    const orgNames = new Map(
      orgIds.length
        ? (
            await this.prisma.organization.findMany({
              where: { id: { in: orgIds } },
              select: { id: true, name: true },
            })
          ).map((o) => [o.id, o.name] as const)
        : [],
    );

    return {
      formatVersion: DATA_EXPORT_FORMAT_VERSION,
      generatedAt: now.toISOString(),
      about:
        'Your personal data held by ETicketsGo. Saved events are kept on your device, not on ' +
        'our servers, so they are not in this file. Questions: use Help and contact.',
      profile: {
        fullName: user.fullName,
        email: realEmail,
        emailVerified: Boolean(user.emailVerifiedAt),
        phone: user.phone,
        phoneVerified: Boolean(user.phoneVerifiedAt),
        locale: user.locale,
        countryOfResidence: user.countryOfResidence,
        accountCreatedAt: iso(user.createdAt),
      },
      communicationPreferences: {
        notifications: section(
          notificationPreferences.map((p) => ({
            type: p.type,
            channel: p.channel,
            enabled: p.enabled,
            updatedAt: iso(p.updatedAt),
          })),
        ),
        organizers: section(
          organizerPreferences.map((p) => ({
            organizer: p.organization.name,
            newEvents: p.newEvents,
            earlyAccess: p.earlyAccess,
            offers: p.offers,
            cadence: p.cadence,
            updatedAt: iso(p.updatedAt),
          })),
        ),
      },
      bookings: section(bookings),
      ticketsAssignedToYou: section(assignedTickets),
      followedOrganizers: section(
        follows.map((f) => ({ organizer: f.organization.name, followedAt: iso(f.createdAt) })),
      ),
      savedEvents: section(
        saved.map((e) => ({ event: e.event.title, slug: e.event.slug, savedAt: iso(e.createdAt) })),
      ),
      reviews: section(
        reviews.map((r) => ({
          event: r.event.title,
          rating: r.rating,
          comment: r.comment,
          createdAt: iso(r.createdAt),
          updatedAt: iso(r.updatedAt),
        })),
      ),
      supportAndFeedback: section(
        requests.map((f) => ({
          reference: f.reference,
          kind: f.kind,
          subject: f.subject,
          message: f.message,
          rating: f.rating,
          status: f.status,
          createdAt: iso(f.createdAt),
        })),
      ),
      devices: section(
        devices.map((d) => ({ platform: d.platform, registeredAt: iso(d.createdAt) })),
      ),
      consents: {
        organizerEmail: section(
          communicationConsents.map((c) => ({
            organizer: c.organizationId ? (orgNames.get(c.organizationId) ?? null) : null,
            purpose: c.purpose,
            channel: c.channel,
            granted: c.granted,
            source: c.source,
            policyVersion: c.policyVersion,
            wording: c.wordingText,
            recordedAt: iso(c.createdAt),
          })),
        ),
        marketing: section(
          marketingConsents.map((c) => ({
            channel: c.channel,
            granted: c.granted,
            source: c.source,
            country: c.country,
            policyVersion: c.policyVersion,
            recordedAt: iso(c.createdAt),
          })),
        ),
      },
    };
  }

  private async bookings(userId: string, verifiedEmail: string | null) {
    const rows = await this.prisma.booking.findMany({
      where: {
        OR: [
          { userId },
          ...(verifiedEmail
            ? [
                {
                  userId: null,
                  buyerEmail: { equals: verifiedEmail, mode: 'insensitive' as const },
                },
              ]
            : []),
        ],
      },
      select: {
        userId: true,
        reference: true,
        status: true,
        buyerName: true,
        buyerEmail: true,
        // The mobile number a guest gave at checkout is theirs to see in their own export.
        buyerPhone: true,
        paymentMethod: true,
        currency: true,
        subtotalMinor: true,
        discountMinor: true,
        customerFeeMinor: true,
        taxMinor: true,
        totalMinor: true,
        createdAt: true,
        confirmedAt: true,
        cancelledAt: true,
        event: { select: { title: true } },
        eventSession: { select: { startsAt: true, endsAt: true } },
        tickets: {
          select: {
            status: true,
            seatLabel: true,
            ticketType: { select: { name: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
        refunds: {
          select: { amountMinor: true, status: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: SECTION_LIMIT + 1,
    });
    return rows.map((b) => ({
      reference: b.reference,
      madeAs: b.userId ? 'ACCOUNT' : 'GUEST',
      status: b.status,
      buyerName: b.buyerName,
      buyerEmail: b.buyerEmail,
      buyerPhone: b.buyerPhone ?? null,
      event: b.event.title,
      startsAt: iso(b.eventSession.startsAt),
      endsAt: iso(b.eventSession.endsAt),
      paymentMethod: b.paymentMethod,
      currency: b.currency,
      amountsMinor: {
        subtotal: b.subtotalMinor,
        discount: b.discountMinor,
        fees: b.customerFeeMinor,
        tax: b.taxMinor,
        total: b.totalMinor,
      },
      bookedAt: iso(b.createdAt),
      confirmedAt: iso(b.confirmedAt),
      cancelledAt: iso(b.cancelledAt),
      tickets: b.tickets.map((t) => ({
        ticketType: t.ticketType.name,
        seat: t.seatLabel,
        status: t.status,
      })),
      refunds: b.refunds.map((r) => ({
        amountMinor: r.amountMinor,
        status: r.status,
        requestedAt: iso(r.createdAt),
      })),
    }));
  }

  /** Tickets somebody else bought and assigned to this account: the ticket, not the buyer. */
  private async assignedTickets(userId: string) {
    const rows = await this.prisma.ticket.findMany({
      // `not` alone would skip guest bookings: SQL `<>` is never true against NULL.
      where: {
        attendeeUserId: userId,
        booking: { OR: [{ userId: null }, { userId: { not: userId } }] },
      },
      select: {
        status: true,
        seatLabel: true,
        ticketType: { select: { name: true } },
        eventSession: { select: { startsAt: true, event: { select: { title: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: SECTION_LIMIT + 1,
    });
    return rows.map((t) => ({
      event: t.eventSession.event.title,
      startsAt: iso(t.eventSession.startsAt),
      ticketType: t.ticketType.name,
      seat: t.seatLabel,
      status: t.status,
    }));
  }
}
