import { Prisma } from '@prisma/client';
import { classifiedAudienceSql } from '../campaigns/campaign-audience';
import { nextSendableTime, type QuietHours } from '../campaigns/quiet-hours';
import { ConsentPurpose } from '../engagement/consent-purpose';

/**
 * "Tell your followers": the rules, kept pure so each one has a test of its own.
 *
 * ── WHO GETS IT (followerPushAudienceSql) ──────────────────────────────────────────
 * A person gets the push only when ALL of these hold:
 *   1. They follow the organization, with an active account (the email FOLLOWERS audience's
 *      own source).
 *   2. Their current consent to this organizer's news is YES - exactly the rule the email
 *      FOLLOWERS audience uses (classifiedAudienceSql with ORGANIZER_UPDATES): the newest
 *      choice wins, no choice is no, and an unsubscribe from this organizer or a platform
 *      suppression of the address stops it. A stop always wins.
 *   3. They did not switch off "new events" for this organizer on its follow screen.
 *   4. They did not switch off this push type (NotificationPreference ORGANIZER_ANNOUNCEMENT/push).
 *   5. They have an app device that can receive a push (not disabled, permission not denied) -
 *      the same test the push channel sends by.
 * Nothing else widens it: a ticket purchase, a guest tick or ETicketsGo's own offers switch never
 * makes anyone eligible.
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
  return Prisma.sql`${classifiedAudienceSql(organizationId, ConsentPurpose.ORGANIZER_UPDATES, {
    sources: ['FOLLOWERS'],
  })},
    recipients AS (
      SELECT c."userId", u.locale
      FROM classified c
      JOIN "User" u ON u.id = c."userId"
      WHERE c."userId" IS NOT NULL
        AND c.granted AND NOT c.org_suppressed AND NOT c.global_suppressed
        AND NOT EXISTS (
          SELECT 1 FROM "OrganizerNotificationPreference" o
          WHERE o."userId" = c."userId" AND o."organizationId" = ${organizationId}
            AND o."newEvents" = false
        )
        AND NOT EXISTS (
          SELECT 1 FROM "NotificationPreference" np
          WHERE np."userId" = c."userId" AND np.type::text = ${ANNOUNCEMENT_TYPE}
            AND np.channel = 'push' AND np.enabled = false
        )
        AND EXISTS (
          SELECT 1 FROM "UserDevice" d
          WHERE d."userId" = c."userId" AND d.disabled = false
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
