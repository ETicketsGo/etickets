import { Prisma } from '@prisma/client';
import { nextSendableTime, type QuietHours } from '../campaigns/quiet-hours';
import { ConsentPurpose, GUEST_CHECKOUT_SOURCE } from '../engagement/consent-purpose';
import { emailFingerprintSql } from '../notifications/delivery/recipient-fingerprint';

/**
 * "Tell your followers": the rules, kept pure so each one has a test of its own.
 *
 * ── WHO GETS IT (followerPushAudienceSql) ──────────────────────────────────────────
 * A person gets the push only when ALL of these hold:
 *   1. They follow the organization, with an active account.
 *   2. Their ACCOUNT's newest "notify me in the app about new events from {organizer}" decision
 *      for this organization is YES: CommunicationConsent ORGANIZER_UPDATES on channel `push`,
 *      matched by user id only (never by email hash), and never a row made at guest checkout.
 *      No row is no; turning the switch off writes a stop, and the newest decision wins.
 *      Email consent is NOT push consent and never counts here.
 *   3. They are not blocked from this organizer's marketing (OrganizerSuppression, push or email:
 *      an unsubscribe or complaint about this organizer also stops its pushes).
 *   4. They did not switch off "new events" for this organizer on its follow screen.
 *   5. They did not switch off this push type in the app's settings (NotificationPreference
 *      ORGANIZER_ANNOUNCEMENT/push) - the global stop.
 *   6. They have an app device that can receive a push (not disabled, permission not denied) -
 *      the same test the push channel sends by.
 * Nothing else widens it: a ticket purchase, a guest tick, an email opt-in or ETicketsGo's own
 * offers switch never makes anyone eligible.
 */

export const ANNOUNCEMENT_TYPE = 'ORGANIZER_ANNOUNCEMENT';

/** At most this many announcements per organization in any rolling window of this many days. */
export const ANNOUNCEMENTS_PER_WINDOW = 2;
export const ANNOUNCEMENT_WINDOW_DAYS = 7;

/** No follower push between 21:00 and 09:00 at the event's venue; it waits for 09:00. */
export const ANNOUNCEMENT_QUIET_HOURS: QuietHours = { start: '21:00', end: '09:00' };

/** The feature switch. Exactly "true" turns it on; unset, empty or anything else is off. */
export function followerPushEnabled(raw: unknown): boolean {
  return String(raw ?? '').trim() === 'true';
}

/** When a confirmed announcement goes out: now, or the next 09:00 venue time in quiet hours. */
export function announcementSendAt(now: Date, venueTimeZone: string): Date {
  return nextSendableTime(now, venueTimeZone, ANNOUNCEMENT_QUIET_HOURS);
}

/** The start of the rolling window the per-organization limit counts in. */
export function windowStart(now: Date): Date {
  return new Date(now.getTime() - ANNOUNCEMENT_WINDOW_DAYS * 24 * 3600_000);
}

/**
 * The people who would get the push, one row each (user id and language). Counted for the
 * organizer's preview, read in pages at send time. Never returned to the organizer as rows.
 */
export function followerPushAudienceSql(organizationId: string): Prisma.Sql {
  const fp = emailFingerprintSql(Prisma.sql`u.email`);
  return Prisma.sql`
    WITH followers AS (
      SELECT u.id AS "userId", u.locale, ${fp.legacy} AS hl, ${fp.keyed} AS hk
      FROM "OrganizerFollow" f JOIN "User" u ON u.id = f."userId"
      WHERE f."organizationId" = ${organizationId} AND u.status = 'ACTIVE'
    ),
    recipients AS (
      SELECT f."userId", f.locale
      FROM followers f
      WHERE COALESCE((
          SELECT c.granted FROM "CommunicationConsent" c
          WHERE c."userId" = f."userId" AND c."organizationId" = ${organizationId}
            AND c.purpose = ${ConsentPurpose.ORGANIZER_UPDATES} AND c.channel = 'push'
            AND c.source <> ${GUEST_CHECKOUT_SOURCE}
          ORDER BY c."createdAt" DESC, c.id DESC LIMIT 1
        ), false)
        AND NOT EXISTS (
          SELECT 1 FROM "OrganizerSuppression" s
          WHERE s."organizationId" = ${organizationId} AND s.channel IN ('push', 'email')
            AND s."destinationHash" IN (f.hl, f.hk) AND s."liftedAt" IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM "OrganizerNotificationPreference" o
          WHERE o."userId" = f."userId" AND o."organizationId" = ${organizationId}
            AND o."newEvents" = false
        )
        AND NOT EXISTS (
          SELECT 1 FROM "NotificationPreference" np
          WHERE np."userId" = f."userId" AND np.type::text = ${ANNOUNCEMENT_TYPE}
            AND np.channel = 'push' AND np.enabled = false
        )
        AND EXISTS (
          SELECT 1 FROM "UserDevice" d
          WHERE d."userId" = f."userId" AND d.disabled = false
            AND d."permissionStatus" <> 'denied'
        )
    )`;
}

export function followerPushCountSql(organizationId: string): Prisma.Sql {
  return Prisma.sql`${followerPushAudienceSql(organizationId)}
    SELECT count(*)::int AS n FROM recipients`;
}

/** One page of recipients, keyset-paged by user id. */
export function followerPushPageSql(
  organizationId: string,
  afterUserId: string,
  limit: number,
): Prisma.Sql {
  return Prisma.sql`${followerPushAudienceSql(organizationId)}
    SELECT "userId", locale FROM recipients
    WHERE "userId" > ${afterUserId}
    ORDER BY "userId" LIMIT ${limit}`;
}
