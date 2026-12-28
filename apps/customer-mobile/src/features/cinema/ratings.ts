import { z } from 'zod';
import { activeLocale, t } from '@/i18n';

/**
 * Film ratings and reviews, as the website shows them (packages/web-kit/src/ratings.ts and
 * customer-web components/reviews). 1-5 stars from people who booked and watched the film,
 * always shown out of 5, never stretched to /10.
 *
 * The rules here are the website's; the numbers come from the same public API. Nothing is
 * worked out locally beyond formatting what the server sent.
 */

/** The longest review comment the API accepts. */
export const REVIEW_COMMENT_MAX = 1000;
export const RATING_SCALE = 5;

/** The word under the stars (Poor ... Excellent), as the website's rate form says it. */
export function ratingWord(stars: number): string {
  return t(
    `showtimes.reviews.rate.words.${Math.min(RATING_SCALE, Math.max(1, Math.round(stars)))}`,
  );
}

/** A decimal in the language in use: "4.3" in English, "4,3" in French. */
function localDecimal(text: string): string {
  return activeLocale() === 'fr-CA' ? text.replace('.', ',') : text;
}

export const movieRatingSchema = z.object({
  /** 1.0-5.0, one decimal. */
  average: z.number(),
  /** Viewers who rated: the "votes". */
  count: z.number(),
});
export type MovieRating = z.infer<typeof movieRatingSchema>;

export const reviewItemSchema = z.object({
  id: z.string(),
  rating: z.number(),
  comment: z.string().nullable(),
  author: z.string(),
  createdAt: z.string(),
});

/** GET /public/reviews/movies/:slug */
export const reviewSummarySchema = z.object({
  average: z.number(),
  count: z.number(),
  distribution: z.record(z.string(), z.number()).default({}),
  items: z.array(reviewItemSchema).default([]),
});
export type ReviewSummary = z.infer<typeof reviewSummarySchema>;
export type ReviewItem = z.infer<typeof reviewItemSchema>;

/** GET /reviews/movies/:slug/mine (signed in). */
export const myMovieReviewSchema = z.object({
  /** Your latest rating of this film, through whichever cinema you rated it. */
  review: z
    .object({
      id: z.string(),
      rating: z.number(),
      comment: z.string().nullable(),
      eventId: z.string(),
    })
    .nullable(),
  /** The listing to rate through: one whose show you have watched. Null when you cannot rate yet. */
  eligibleEventId: z.string().nullable(),
  /** Why not yet: no confirmed booking for this film, or your show has not started. */
  reason: z.string().nullish(),
});
export type MyMovieReview = z.infer<typeof myMovieReviewSchema>;

/**
 * Whether a rating exists to show. A film nobody has rated shows NO rating, never "0/5": zero
 * reads as "terrible", not as "unrated", and an older API sends no `rating` field at all.
 */
export function hasRating(rating: MovieRating | null | undefined): rating is MovieRating {
  return !!rating && Number.isFinite(rating.count) && rating.count > 0;
}

/**
 * A vote count, compact from a thousand up ("999", "1.2K"), TRUNCATED never rounded: 1,150 votes
 * must not read as "1.2K", which claims fifty people who never voted.
 */
export function formatVoteCount(count: number): string {
  const n = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (n < 1000) return String(n);
  const units: [number, string][] = [
    [1_000_000, 'M'],
    [1_000, 'K'],
  ];
  for (const [size, suffix] of units) {
    if (n >= size) {
      const tenths = Math.floor((n * 10) / size) / 10;
      return `${localDecimal(Number.isInteger(tenths) ? String(tenths) : tenths.toFixed(1))}${suffix}`;
    }
  }
  return String(n);
}

/** The average to one decimal: "4.3", "5.0". */
export function formatRatingAverage(average: number): string {
  const value = Math.min(RATING_SCALE, Math.max(0, Number.isFinite(average) ? average : 0));
  return localDecimal(value.toFixed(1));
}

/** "4.3/5" */
export function ratingOutOf5(average: number): string {
  return t('showtimes.rating.average', { average: formatRatingAverage(average) });
}

/** "1.2K votes" / "1 vote" */
export function votesText(count: number): string {
  return t('mobileEvents.rating.votes', {
    votes: formatVoteCount(count),
    count: Math.floor(count),
  });
}

/** "Rated 4.3 out of 5 by 1234 people": the exact count, for the accessible wording. */
export function ratingSummaryText(rating: MovieRating): string {
  return t('showtimes.rating.summary', {
    average: formatRatingAverage(rating.average),
    count: rating.count,
  });
}

/** Whole stars for a star row that cannot draw fractions: 4.3 -> 4, 4.5 -> 5. */
export function roundedStars(average: number): number {
  if (!Number.isFinite(average)) return 0;
  return Math.min(RATING_SCALE, Math.max(0, Math.round(average)));
}

export interface RatingBucket {
  stars: 1 | 2 | 3 | 4 | 5;
  count: number;
  /** Whole percent of all ratings. The five buckets sum to exactly 100 when anyone rated. */
  percent: number;
}

/**
 * The 5 -> 1 breakdown, with percentages that add up (largest remainder), so three even votes
 * do not read 33 + 33 + 33.
 */
export function ratingDistribution(
  distribution: Record<string, number> | null | undefined,
): RatingBucket[] {
  const order = [5, 4, 3, 2, 1] as const;
  const counts = order.map((stars) => {
    const raw = Number(distribution?.[String(stars)] ?? 0);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  });
  const total = counts.reduce((sum, c) => sum + c, 0);
  if (total === 0) return order.map((stars): RatingBucket => ({ stars, count: 0, percent: 0 }));

  const exact = counts.map((c) => (c * 100) / total);
  const percents = exact.map(Math.floor);
  let missing = 100 - percents.reduce((sum, p) => sum + p, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of byRemainder) {
    if (missing <= 0) break;
    percents[index] += 1;
    missing -= 1;
  }
  return order.map((stars, i): RatingBucket => ({ stars, count: counts[i], percent: percents[i] }));
}

/**
 * The trailer link, only if it is a web page. Organizer-entered, so never a `javascript:` or
 * other scheme; the website applies the same test (movie-hero.tsx).
 */
export function safeTrailerUrl(url: string | null | undefined): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null;
}

/**
 * What the rate panel says, in the website's three honest states before the form: signed out,
 * never booked the film, booked but the show has not started. `rate` means the form is shown.
 */
export type RateState =
  | { kind: 'signed-out' }
  | { kind: 'rate'; eventId: string }
  | { kind: 'not-started' }
  | { kind: 'no-booking' };

export function rateState(signedIn: boolean, mine: MyMovieReview | null | undefined): RateState {
  if (!signedIn) return { kind: 'signed-out' };
  if (mine?.eligibleEventId) return { kind: 'rate', eventId: mine.eligibleEventId };
  return mine?.reason === 'NOT_STARTED' ? { kind: 'not-started' } : { kind: 'no-booking' };
}

/** Whether the "be the first" wording may be used: only to someone who actually can rate. */
export function canBeFirst(signedIn: boolean, mine: MyMovieReview | null | undefined): boolean {
  return signedIn && !!mine?.eligibleEventId;
}
