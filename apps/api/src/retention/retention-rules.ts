import { Prisma } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';

/**
 * The switches and the pure rules behind retention and feedback (phase 1).
 *
 * Every switch is OFF unless set to exactly "true": merging this code changes nothing anyone
 * sees or receives until the owner turns each part on.
 */
export interface RetentionFlags {
  /** The worker sends "How was it?" emails. */
  feedbackRequests: boolean;
  /** Organizers see their events' ratings and comments, without the author's name. */
  organizerFeedbackView: boolean;
  /** Organizers are asked "How is ETicketsGo working for you?". */
  organizerPlatformFeedback: boolean;
  /**
   * Optional "why?" when somebody deletes their account (and the web page to do it), and when an
   * organizer cancels, deletes or pauses an event. Stored as Feedback (ACCOUNT_DELETION,
   * EVENT_CHANGE); see exit-feedback.service.ts.
   */
  exitFeedback: boolean;
  /** Administrators may write a personal email to one customer or organizer. */
  adminDirectEmail: boolean;
}

export function retentionFlags(config: Pick<ConfigService, 'get'> | undefined): RetentionFlags {
  const on = (key: string) => config?.get<string>(key) === 'true';
  return {
    feedbackRequests: on('FEEDBACK_REQUESTS_ENABLED'),
    organizerFeedbackView: on('ORGANIZER_FEEDBACK_VIEW_ENABLED'),
    organizerPlatformFeedback: on('ORGANIZER_PLATFORM_FEEDBACK_ENABLED'),
    exitFeedback: on('EXIT_FEEDBACK_ENABLED'),
    adminDirectEmail: on('ADMIN_DIRECT_EMAIL_ENABLED'),
  };
}

/** Hours to wait after the event's last session ends, and how old an ending may be. */
export interface FeedbackTiming {
  delayHours: number;
  maxAgeHours: number;
}

function positive(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Three hours after the last session ends gives people time to get home; three days is the
 * limit. The limit matters most on the day the switch is turned on: without it every event that
 * ever finished would be asked about at once, months late.
 */
export function feedbackTiming(config: Pick<ConfigService, 'get'> | undefined): FeedbackTiming {
  const delayHours = positive(config?.get('FEEDBACK_REQUEST_DELAY_HOURS'), 3);
  const maxAgeHours = Math.max(
    positive(config?.get('FEEDBACK_REQUEST_MAX_AGE_HOURS'), 72),
    delayHours + 1,
  );
  return { delayHours, maxAgeHours };
}

/** The window of last-session end times that are due now: [from, to]. */
export function feedbackWindow(now: Date, timing: FeedbackTiming): { from: Date; to: Date } {
  return {
    from: new Date(now.getTime() - timing.maxAgeHours * 3_600_000),
    to: new Date(now.getTime() - timing.delayHours * 3_600_000),
  };
}

export type FeedbackSkipReason =
  'OPTED_OUT' | 'NOT_OPTED_IN' | 'UNSUBSCRIBED' | 'SUPPRESSED' | 'ALREADY_REVIEWED' | 'NO_EMAIL';

/**
 * Why one person must NOT be asked about one event, or null to ask.
 *
 * The candidate query has already required a live booking on a finished, real event; these are
 * the person-level reasons, in the order they are worth reporting.
 */
export function feedbackSkipReason(facts: {
  hasEmail: boolean;
  /** No to "How was it?" emails, from the link in one or from their account. */
  feedbackRequestsAllowed: boolean;
  /** A guest who never ticked the box at checkout (silence is no, for a guest). */
  guestNeverOptedIn?: boolean;
  /** "Unsubscribe from all marketing email" is in force for the address. */
  unsubscribedFromAll: boolean;
  /** Any other block on optional mail to the address: a hard bounce, a spam complaint. */
  suppressed?: boolean;
  /** They rated the event (or, for a film, the film) already. */
  alreadyReviewed: boolean;
}): FeedbackSkipReason | null {
  if (!facts.hasEmail) return 'NO_EMAIL';
  if (!facts.feedbackRequestsAllowed) return facts.guestNeverOptedIn ? 'NOT_OPTED_IN' : 'OPTED_OUT';
  if (facts.unsubscribedFromAll) return 'UNSUBSCRIBED';
  if (facts.suppressed) return 'SUPPRESSED';
  if (facts.alreadyReviewed) return 'ALREADY_REVIEWED';
  return null;
}

/** Organizers are asked about the platform at most once in this many days. */
export const PLATFORM_FEEDBACK_INTERVAL_DAYS = 90;

/**
 * Whether to show an organizer team member the "How is ETicketsGo working for you?" card.
 *
 * Only after one of their organization's events has finished (they have something to judge),
 * and never within 90 days of the last time they were asked - answered OR dismissed.
 */
export function shouldAskPlatformFeedback(facts: {
  now: Date;
  hasCompletedEvent: boolean;
  lastAskedAt: Date | null;
}): boolean {
  if (!facts.hasCompletedEvent) return false;
  if (!facts.lastAskedAt) return true;
  const elapsed = facts.now.getTime() - facts.lastAskedAt.getTime();
  return elapsed >= PLATFORM_FEEDBACK_INTERVAL_DAYS * 86_400_000;
}

/**
 * Net Promoter Score from 0-10 answers: % promoters (9-10) minus % detractors (0-6), rounded.
 * Null with no answers, so an empty list never reads as a score of zero.
 */
export function netPromoterScore(scores: readonly number[]): number | null {
  if (scores.length === 0) return null;
  const promoters = scores.filter((s) => s >= 9).length;
  const detractors = scores.filter((s) => s <= 6).length;
  return Math.round(((promoters - detractors) / scores.length) * 100);
}

/** Ratings 1-5 as average (one decimal), count and distribution. */
export function ratingSummary(ratings: readonly number[]): {
  average: number | null;
  count: number;
  distribution: Record<1 | 2 | 3 | 4 | 5, number>;
} {
  const distribution: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  let count = 0;
  for (const r of ratings) {
    if (r >= 1 && r <= 5 && Number.isInteger(r)) {
      distribution[r as 1 | 2 | 3 | 4 | 5] += 1;
      sum += r;
      count += 1;
    }
  }
  return {
    average: count ? Math.round((sum / count) * 10) / 10 : null,
    count,
    distribution,
  };
}

/**
 * Every 1-5 rating as one SQL relation (`"eventId"`, `rating`, `comment`, `"createdAt"`):
 * account reviews plus the answers of guests who opted in (kept on their request row, never
 * published). Use it wherever ratings are counted or averaged, so guests are not left out.
 */
export const ALL_RATINGS = Prisma.sql`(
  SELECT v."eventId", v."rating", v."comment", v."createdAt" FROM "Review" v
  UNION ALL
  SELECT g."eventId", g."guestRating" AS "rating", g."guestComment" AS "comment",
         g."answeredAt" AS "createdAt"
  FROM "EventFeedbackRequest" g
  WHERE g."guestRating" IS NOT NULL AND g."answeredAt" IS NOT NULL
)`;
