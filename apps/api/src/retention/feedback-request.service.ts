import { randomUUID } from 'node:crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { NotificationType } from '@eticketsgo/shared-types';
import { DEFAULT_LOCALE, isLocale } from '@eticketsgo/i18n';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { CommunicationConsentService } from '../engagement/communication-consent.service';
import { ConsentPurpose } from '../engagement/consent-purpose';
import {
  buildUnsubscribeLinks,
  signUnsubscribeToken,
  unsubscribeKey,
  type UnsubscribeClaims,
} from '../engagement/unsubscribe-token';
import { redirectUrl } from '../common/console-urls';
import { feedbackKey, signFeedbackToken } from './feedback-token';
import {
  feedbackSkipReason,
  feedbackTiming,
  feedbackWindow,
  retentionFlags,
  type FeedbackSkipReason,
} from './retention-rules';

export interface FeedbackSweepSummary {
  considered: number;
  sent: number;
  skipped: number;
  failed: number;
}

/** An account to ask about one event. */
interface AccountCandidate {
  kind: 'account';
  userId: string;
  eventId: string;
}

/** A guest booking whose buyer may be asked (only if they opted in at checkout). */
interface GuestCandidate {
  kind: 'guest';
  bookingId: string;
  eventId: string;
}

type Candidate = AccountCandidate | GuestCandidate;

/** Booking statuses that still hold tickets for the event. */
const LIVE = Prisma.sql`('CONFIRMED', 'PARTIALLY_REFUNDED')`;

/**
 * How many times one person's request may fail before the sweep gives up on it. Each failure is
 * recorded (`attempts`, `lastError`); at the cap the row is closed as SEND_FAILED, so a few
 * addresses that always fail cannot hold the head of the queue and starve everybody behind them.
 */
export const FEEDBACK_REQUEST_MAX_ATTEMPTS = 3;

/**
 * "How was it?" - one email per person and event, a few hours after the event's last show.
 *
 * ── WHO IS ASKED ───────────────────────────────────────────────────────────────────
 * An ACTIVE account holding a live booking (CONFIRMED or PARTIALLY_REFUNDED) for an event that
 * is COMPLETED (its last session has ended, so not cancelled or archived) and is not a test
 * event, whose last non-cancelled session ended between `FEEDBACK_REQUEST_MAX_AGE_HOURS` and
 * `FEEDBACK_REQUEST_DELAY_HOURS` ago.
 *
 * A GUEST (no account) is asked only if they ticked "Email me once after the event" at checkout on
 * a booking of THIS event, and no stop (unsubscribe link, one-click, account settings) stands on
 * the address (`guestFeedbackDecision`: no row means no; a tick never undoes a stop). One request
 * per address and event, on their earliest live booking; an address that also holds the event
 * through an ACTIVE account is asked as that account instead, never twice.
 *
 * Then, per person: not if they said no to feedback emails (or, for a guest, never said yes),
 * not if they unsubscribed from all ETicketsGo email, not if the address is suppressed for
 * optional mail (a bounce, a complaint), not if they already rated it (`feedbackSkipReason`).
 *
 * ── WHY IT CANNOT SEND TWICE ───────────────────────────────────────────────────────
 * The `EventFeedbackRequest` row (unique per person and event) and the queued notification are
 * written in ONE transaction, and the row is inserted with ON CONFLICT DO NOTHING. Two workers,
 * a retried job or a restart all agree in the database on exactly one row and one email. A
 * skipped person gets a row too, so the batch never stalls on the same people every tick.
 *
 * ── WHEN A SEND FAILS ──────────────────────────────────────────────────────────────
 * The failure is written down (`attempts` + 1, `lastError`) on a row that is still open (no
 * `sentAt`, no `skippedReason`), and failed people sort AFTER fresh ones. After
 * FEEDBACK_REQUEST_MAX_ATTEMPTS the row is closed as SEND_FAILED and never picked again.
 */
@Injectable()
export class FeedbackRequestService {
  private readonly logger = new Logger('FeedbackRequests');

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly consent: CommunicationConsentService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * The people due a request right now, accounts and opted-in-looking guests together, fewest
   * failed attempts first, then oldest event ending first. Read only.
   */
  async dueCandidates(now: Date, limit: number): Promise<Candidate[]> {
    const { from, to } = feedbackWindow(now, feedbackTiming(this.config));
    const [accounts, guests] = await Promise.all([
      this.dueAccounts(from, to, limit),
      this.dueGuests(from, to, limit),
    ]);
    return [...accounts, ...guests]
      .sort(
        (a, b) =>
          a.attempts - b.attempts ||
          a.lastEnd.getTime() - b.lastEnd.getTime() ||
          a.key.localeCompare(b.key),
      )
      .slice(0, limit)
      .map((r) => r.candidate);
  }

  private async dueAccounts(from: Date, to: Date, limit: number) {
    const rows = await this.prisma.$queryRaw<
      { userId: string; eventId: string; lastEnd: Date; attempts: number }[]
    >`
      WITH due AS (
        SELECT e."id" AS "eventId", MAX(s."endsAt") AS "lastEnd"
        FROM "Event" e
        JOIN "EventSession" s ON s."eventId" = e."id" AND s."status" <> 'CANCELLED'
        WHERE e."status" = 'COMPLETED'
          AND e."testMarkedAt" IS NULL
        GROUP BY e."id"
        HAVING MAX(s."endsAt") >= ${from} AND MAX(s."endsAt") <= ${to}
      )
      SELECT DISTINCT b."userId" AS "userId", b."eventId" AS "eventId", d."lastEnd",
             COALESCE(r."attempts", 0) AS "attempts"
      FROM due d
      JOIN "Booking" b ON b."eventId" = d."eventId"
      JOIN "User" u ON u."id" = b."userId"
      LEFT JOIN "EventFeedbackRequest" r
        ON r."userId" = b."userId" AND r."eventId" = b."eventId"
      WHERE b."userId" IS NOT NULL
        AND b."status" IN ('CONFIRMED', 'PARTIALLY_REFUNDED')
        AND u."status" = 'ACTIVE'
        -- No row yet, or a row still open after a failed send (closed rows are sent or skipped).
        AND (r."id" IS NULL OR (r."sentAt" IS NULL AND r."skippedReason" IS NULL))
      ORDER BY COALESCE(r."attempts", 0) ASC, d."lastEnd" ASC, b."eventId" ASC, b."userId" ASC
      LIMIT ${limit}
    `;
    return rows
      .filter((r) => r.userId)
      .map((r) => ({
        candidate: { kind: 'account' as const, userId: r.userId, eventId: r.eventId },
        attempts: Number(r.attempts ?? 0),
        lastEnd: new Date(r.lastEnd ?? 0),
        key: `${r.eventId}:${r.userId}`,
      }));
  }

  /**
   * Guest bookings on finished events: one per address and event (the earliest live booking),
   * skipping an address already asked through another booking of the same event and an address
   * an ACTIVE account holds the event with (that account is asked). Consent is checked per
   * candidate in `handleGuest`, where the keyed hash is available.
   */
  private async dueGuests(from: Date, to: Date, limit: number) {
    const rows = await this.prisma.$queryRaw<
      { bookingId: string; eventId: string; lastEnd: Date; attempts: number }[]
    >`
      WITH due AS (
        SELECT e."id" AS "eventId", MAX(s."endsAt") AS "lastEnd"
        FROM "Event" e
        JOIN "EventSession" s ON s."eventId" = e."id" AND s."status" <> 'CANCELLED'
        WHERE e."status" = 'COMPLETED'
          AND e."testMarkedAt" IS NULL
        GROUP BY e."id"
        HAVING MAX(s."endsAt") >= ${from} AND MAX(s."endsAt") <= ${to}
      ),
      guest AS (
        SELECT DISTINCT ON (lower(btrim(b."buyerEmail")), b."eventId")
               b."id" AS "bookingId", b."eventId" AS "eventId",
               lower(btrim(b."buyerEmail")) AS email, d."lastEnd" AS "lastEnd"
        FROM due d
        JOIN "Booking" b ON b."eventId" = d."eventId"
        WHERE b."userId" IS NULL
          AND b."status" IN ${LIVE}
          AND position('@' in b."buyerEmail") > 1
        ORDER BY lower(btrim(b."buyerEmail")), b."eventId", b."createdAt" ASC, b."id" ASC
      )
      SELECT g."bookingId", g."eventId", g."lastEnd", COALESCE(r."attempts", 0) AS "attempts"
      FROM guest g
      LEFT JOIN "EventFeedbackRequest" r ON r."bookingId" = g."bookingId"
      WHERE (r."id" IS NULL OR (r."sentAt" IS NULL AND r."skippedReason" IS NULL))
        AND NOT EXISTS (
          SELECT 1 FROM "EventFeedbackRequest" r2
          JOIN "Booking" b2 ON b2."id" = r2."bookingId"
          WHERE b2."eventId" = g."eventId" AND r2."bookingId" <> g."bookingId"
            AND lower(btrim(b2."buyerEmail")) = g.email
        )
        AND NOT EXISTS (
          SELECT 1 FROM "Booking" b3
          JOIN "User" u3 ON u3."id" = b3."userId"
          WHERE b3."eventId" = g."eventId" AND b3."status" IN ${LIVE}
            AND u3."status" = 'ACTIVE' AND lower(btrim(u3."email")) = g.email
        )
      ORDER BY COALESCE(r."attempts", 0) ASC, g."lastEnd" ASC, g."eventId" ASC, g."bookingId" ASC
      LIMIT ${limit}
    `;
    return rows
      .filter((r) => r.bookingId)
      .map((r) => ({
        candidate: { kind: 'guest' as const, bookingId: r.bookingId, eventId: r.eventId },
        attempts: Number(r.attempts ?? 0),
        lastEnd: new Date(r.lastEnd ?? 0),
        key: `${r.eventId}:${r.bookingId}`,
      }));
  }

  /** One sweep. Does nothing at all unless FEEDBACK_REQUESTS_ENABLED is "true". */
  async runDue(
    now: Date = new Date(),
    opts: { batchSize?: number } = {},
  ): Promise<FeedbackSweepSummary> {
    const summary: FeedbackSweepSummary = { considered: 0, sent: 0, skipped: 0, failed: 0 };
    if (!retentionFlags(this.config).feedbackRequests) return summary;

    const candidates = await this.dueCandidates(now, opts.batchSize ?? 200);
    for (const candidate of candidates) {
      summary.considered += 1;
      try {
        const outcome = await this.handle(candidate, now);
        if (outcome === 'sent') summary.sent += 1;
        else if (outcome === 'skipped') summary.skipped += 1;
      } catch (err) {
        // One person's failure never stops the rest. It is recorded, and capped (see above).
        summary.failed += 1;
        const reason = failureLabel(err);
        await this.recordFailure(candidate, reason).catch(() => undefined);
        this.logger.warn(
          `feedback request for event ${candidate.eventId} failed, continuing - ${reason}`,
        );
      }
    }
    if (summary.sent > 0 || summary.failed > 0) {
      this.logger.log(
        `feedback requests: ${summary.sent} sent, ${summary.skipped} skipped, ${summary.failed} failed`,
      );
    }
    return summary;
  }

  private async handle(candidate: Candidate, now: Date): Promise<'sent' | 'skipped' | 'duplicate'> {
    return candidate.kind === 'guest'
      ? this.handleGuest(candidate, now)
      : this.handleAccount(candidate, now);
  }

  private async handleAccount(
    candidate: AccountCandidate,
    now: Date,
  ): Promise<'sent' | 'skipped' | 'duplicate'> {
    const [user, event] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: candidate.userId },
        select: { id: true, email: true, locale: true },
      }),
      this.prisma.event.findUnique({
        where: { id: candidate.eventId },
        select: {
          id: true,
          title: true,
          slug: true,
          movieId: true,
          organization: { select: { name: true } },
        },
      }),
    ]);
    if (!user || !event) return 'duplicate';

    const email = user.email?.trim() ?? '';
    const subject = { userId: user.id, email };
    const [preference, unsubscribedFromAll, suppressed, reviewed] = email
      ? await Promise.all([
          this.consent.feedbackRequests(subject),
          this.consent.globalMarketingUnsubscribed(email),
          this.consent.optionalEmailSuppressed(email),
          this.alreadyReviewed(user.id, event.id, event.movieId),
        ])
      : [{ granted: false }, false, false, false];

    const reason = feedbackSkipReason({
      hasEmail: email.includes('@'),
      feedbackRequestsAllowed: preference.granted,
      unsubscribedFromAll,
      suppressed,
      alreadyReviewed: reviewed,
    });
    if (reason) {
      const wrote = await this.recordSkip(candidate, reason);
      return wrote ? 'skipped' : 'duplicate';
    }

    const requestId = randomUUID();
    const locale = isLocale(user.locale ?? '') ? (user.locale as string) : DEFAULT_LOCALE;
    const payloadInput = {
      userId: user.id,
      email,
      eventId: event.id,
      eventTitle: event.title,
      eventSlug: event.slug,
      organizationName: event.organization?.name ?? '',
      locale,
      now,
    };

    return this.prisma.$transaction(async (tx) => {
      /*
        Claim the request. A row left open by an earlier failed send is claimed with a
        conditional update (the row lock makes two workers agree); otherwise a fresh row is
        inserted, ON CONFLICT DO NOTHING. Either way exactly one caller goes on to send.
      */
      const open = await tx.eventFeedbackRequest.findUnique({
        where: { userId_eventId: { userId: user.id, eventId: event.id } },
        select: { id: true },
      });
      let id: string = requestId;
      if (open) {
        const claimed = await tx.eventFeedbackRequest.updateMany({
          where: { id: open.id, sentAt: null, skippedReason: null },
          data: { sentAt: now },
        });
        if (claimed.count === 0) return 'duplicate' as const;
        id = open.id;
      } else {
        const created = await tx.eventFeedbackRequest.createMany({
          data: [{ id: requestId, userId: user.id, eventId: event.id, sentAt: now }],
          skipDuplicates: true,
        });
        if (created.count === 0) return 'duplicate' as const;
      }
      const payload = this.payloadFor({ ...payloadInput, requestId: id });
      await this.notifications.send(
        {
          type: NotificationType.FEEDBACK_REQUEST,
          userId: user.id,
          toEmail: email,
          /*
            Email always. Push too for a signed-in buyer: the transport skips cleanly when they
            have no registered device, and the policy layer drops it when they turned push off
            for this type. The ask above (opt-out, unsubscribe, already reviewed) gates both, and
            the intent key is shared, so nobody gets two asks.
          */
          channels: ['email', 'push'],
          payload,
          intentKey: `feedback-request:${user.id}:${event.id}`,
        },
        tx,
      );
      return 'sent' as const;
    });
  }

  /**
   * One guest booking. Asked only with a granted FEEDBACK_REQUESTS choice for the address (from
   * guest checkout) that was not withdrawn since; otherwise a NOT_OPTED_IN row closes it.
   */
  private async handleGuest(
    candidate: GuestCandidate,
    now: Date,
  ): Promise<'sent' | 'skipped' | 'duplicate'> {
    const booking = await this.prisma.booking.findFirst({
      where: { id: candidate.bookingId, userId: null },
      select: {
        id: true,
        buyerEmail: true,
        event: {
          select: { id: true, title: true, organization: { select: { name: true } } },
        },
      },
    });
    if (!booking || !booking.event) return 'duplicate';
    const email = booking.buyerEmail?.trim().toLowerCase() ?? '';
    const hasEmail = email.includes('@');
    const [decision, unsubscribedFromAll, suppressed] = hasEmail
      ? await Promise.all([
          this.consent.guestFeedbackForEvent(email, candidate.eventId),
          this.consent.globalMarketingUnsubscribed(email),
          this.consent.optionalEmailSuppressed(email),
        ])
      : [{ allowed: false as const, reason: 'NOT_OPTED_IN' as const }, false, false];

    const reason = feedbackSkipReason({
      hasEmail,
      feedbackRequestsAllowed: decision.allowed,
      guestNeverOptedIn: !decision.allowed && decision.reason === 'NOT_OPTED_IN',
      unsubscribedFromAll,
      suppressed,
      // A guest has no public review to have written; the one-time link is the only way in.
      alreadyReviewed: false,
    });
    if (reason) {
      const wrote = await this.recordSkip(candidate, reason);
      return wrote ? 'skipped' : 'duplicate';
    }

    // The language they chose the box in, so the email and the page match what they saw.
    const choiceLocale = await this.consent.guestChoiceLocale(email);
    const locale = choiceLocale && isLocale(choiceLocale) ? choiceLocale : DEFAULT_LOCALE;
    const requestId = randomUUID();

    return this.prisma.$transaction(async (tx) => {
      const open = await tx.eventFeedbackRequest.findUnique({
        where: { bookingId: booking.id },
        select: { id: true },
      });
      let id: string = requestId;
      if (open) {
        const claimed = await tx.eventFeedbackRequest.updateMany({
          where: { id: open.id, sentAt: null, skippedReason: null },
          data: { sentAt: now },
        });
        if (claimed.count === 0) return 'duplicate' as const;
        id = open.id;
      } else {
        const created = await tx.eventFeedbackRequest.createMany({
          data: [
            {
              id: requestId,
              userId: null,
              bookingId: booking.id,
              eventId: candidate.eventId,
              sentAt: now,
            },
          ],
          skipDuplicates: true,
        });
        if (created.count === 0) return 'duplicate' as const;
      }
      const payload = this.payloadFor({
        requestId: id,
        userId: null,
        email,
        eventId: booking.event.id,
        eventTitle: booking.event.title,
        organizationName: booking.event.organization?.name ?? '',
        locale,
        now,
      });
      await this.notifications.send(
        {
          type: NotificationType.FEEDBACK_REQUEST,
          userId: null,
          toEmail: email,
          channels: ['email'],
          locale,
          bookingId: booking.id,
          payload,
          intentKey: `feedback-request:guest:${booking.id}`,
        },
        tx,
      );
      return 'sent' as const;
    });
  }

  private async recordSkip(candidate: Candidate, reason: FeedbackSkipReason): Promise<boolean> {
    // A row left open by a failed send is closed with the reason; otherwise a new one.
    const closed = await this.prisma.eventFeedbackRequest.updateMany({
      where: {
        ...rowKey(candidate),
        eventId: candidate.eventId,
        sentAt: null,
        skippedReason: null,
      },
      data: { skippedReason: reason },
    });
    if (closed.count > 0) return true;
    const created = await this.prisma.eventFeedbackRequest.createMany({
      data: [{ ...rowKey(candidate), eventId: candidate.eventId, skippedReason: reason }],
      skipDuplicates: true,
    });
    return created.count > 0;
  }

  /**
   * One more failed attempt for this person and event. At the cap the row is closed as
   * SEND_FAILED, so the sweep stops picking it and the queue moves on.
   */
  private async recordFailure(candidate: Candidate, lastError: string): Promise<void> {
    await this.prisma.eventFeedbackRequest.upsert({
      where:
        candidate.kind === 'guest'
          ? { bookingId: candidate.bookingId }
          : { userId_eventId: { userId: candidate.userId, eventId: candidate.eventId } },
      create: { ...rowKey(candidate), eventId: candidate.eventId, attempts: 1, lastError },
      update: { attempts: { increment: 1 }, lastError },
    });
    await this.prisma.eventFeedbackRequest.updateMany({
      where: {
        ...rowKey(candidate),
        eventId: candidate.eventId,
        sentAt: null,
        skippedReason: null,
        attempts: { gte: FEEDBACK_REQUEST_MAX_ATTEMPTS },
      },
      data: { skippedReason: 'SEND_FAILED' },
    });
  }

  /** Rated this event, or - for a cinema listing - the same film through any listing. */
  private async alreadyReviewed(
    userId: string,
    eventId: string,
    movieId: string | null,
  ): Promise<boolean> {
    const found = await this.prisma.review.findFirst({
      where: movieId ? { userId, event: { movieId } } : { userId, eventId },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * What the email carries: five rating links (one per score), the plain page link, and a
   * signed link that stops only these emails. Every link is on this deployment's own storefront.
   */
  payloadFor(input: {
    requestId: string;
    /** Null for a guest: the request row (keyed by the booking) is the authority. */
    userId: string | null;
    email: string;
    eventId: string;
    eventTitle: string;
    /** Lets a tapped push open the event page; absent for guests (email only). */
    eventSlug?: string;
    organizationName: string;
    locale: string;
    now: Date;
  }): Record<string, unknown> {
    const config = this.config as ConfigService;
    const token = signFeedbackToken(
      {
        requestId: input.requestId,
        userId: input.userId,
        eventId: input.eventId,
        issuedAt: Math.floor(input.now.getTime() / 1000),
      },
      feedbackKey(config),
    );
    const prefix = input.locale === DEFAULT_LOCALE ? '' : `/${input.locale}`;
    const page = redirectUrl(config, {
      site: 'customer',
      path: `${prefix}/feedback/${token}`,
      purpose: 'feedback page',
    });
    const claims: UnsubscribeClaims = {
      userId: input.userId,
      email: input.email,
      scope: 'global',
      organizationId: null,
      purpose: ConsentPurpose.FEEDBACK_REQUESTS,
    };
    const unsubscribeToken = signUnsubscribeToken(claims, unsubscribeKey(config));
    const unsubscribeUrl = redirectUrl(config, {
      site: 'customer',
      path: `${prefix}/unsubscribe/${unsubscribeToken}`,
      purpose: 'feedback unsubscribe page',
    });
    return {
      eventId: input.eventId,
      eventTitle: input.eventTitle,
      ...(input.eventSlug ? { eventSlug: input.eventSlug } : {}),
      organizationName: input.organizationName,
      ratingUrls: [1, 2, 3, 4, 5].map((n) => `${page}?rating=${n}`),
      unsubscribeUrl,
      /*
        The RFC 8058 target for the List-Unsubscribe headers (set by the email channel, see
        notifications/channels/list-unsubscribe.ts). Same claims, so it stops only these emails.
      */
      ...oneClickUrl(config, claims),
    };
  }
}

/** A short, non-personal label for a failure: the error's class and code, never its message. */
function failureLabel(err: unknown): string {
  if (!(err instanceof Error)) return 'Error';
  const code = (err as { code?: unknown }).code;
  return `${err.name}${typeof code === 'string' ? `:${code}` : ''}`.slice(0, 120);
}

/**
 * The API's one-click unsubscribe URL, or nothing. `buildUnsubscribeLinks` refuses to build one
 * outside local development without PUBLIC_API_URL; a missing header must not cost the email,
 * which still has the footer link.
 */
function oneClickUrl(
  config: ConfigService,
  claims: UnsubscribeClaims,
): { oneClickUnsubscribeUrl?: string } {
  try {
    return { oneClickUnsubscribeUrl: buildUnsubscribeLinks(config, claims).oneClickUrl };
  } catch {
    return {};
  }
}

/** The columns that identify a request row: the account, or the guest booking. */
function rowKey(candidate: Candidate): { userId: string } | { bookingId: string } {
  return candidate.kind === 'guest'
    ? { bookingId: candidate.bookingId }
    : { userId: candidate.userId };
}
