import {
  canBeFirst,
  formatRatingAverage,
  formatVoteCount,
  hasRating,
  rateState,
  ratingDistribution,
  ratingOutOf5,
  ratingSummaryText,
  reviewSummarySchema,
  roundedStars,
  safeTrailerUrl,
  votesText,
} from '../ratings';
import { publicMovieSchema } from '../movie-schema';

describe('trailer (the website: an http(s) link only)', () => {
  it('passes web pages through', () => {
    expect(safeTrailerUrl('https://youtu.be/abc')).toBe('https://youtu.be/abc');
    expect(safeTrailerUrl('http://example.com/t')).toBe('http://example.com/t');
  });
  it.each(['javascript:alert(1)', 'intent://x#Intent;end', 'file:///x', '', null, undefined])(
    'refuses %p',
    (v) => {
      expect(safeTrailerUrl(v as string | null | undefined)).toBeNull();
    },
  );
});

describe('rating wording (1-5 stars, shown out of 5)', () => {
  it('shows nothing for an unrated film, never 0/5', () => {
    expect(hasRating(null)).toBe(false);
    expect(hasRating(undefined)).toBe(false);
    expect(hasRating({ average: 0, count: 0 })).toBe(false);
    expect(hasRating({ average: 4.3, count: 12 })).toBe(true);
  });
  it('formats the average to one decimal out of 5', () => {
    expect(formatRatingAverage(4.3)).toBe('4.3');
    expect(formatRatingAverage(5)).toBe('5.0');
    expect(formatRatingAverage(9)).toBe('5.0');
    expect(ratingOutOf5(4.35)).toMatch(/^4\.[34]\/5$/);
  });
  it('truncates vote counts, never rounds up', () => {
    expect(formatVoteCount(999)).toBe('999');
    expect(formatVoteCount(1150)).toBe('1.1K');
    expect(formatVoteCount(1000)).toBe('1K');
    expect(formatVoteCount(22_480)).toBe('22.4K');
    expect(formatVoteCount(1_500_000)).toBe('1.5M');
    expect(votesText(1)).toBe('1 vote');
    expect(votesText(2)).toBe('2 votes');
  });
  it('gives the exact count to a screen reader', () => {
    expect(ratingSummaryText({ average: 4.3, count: 1234 })).toBe(
      'Rated 4.3 out of 5 by 1234 people',
    );
    expect(ratingSummaryText({ average: 5, count: 1 })).toBe('Rated 5.0 out of 5 by 1 person');
  });
  it('rounds the star row to whole stars', () => {
    expect(roundedStars(4.3)).toBe(4);
    expect(roundedStars(4.5)).toBe(5);
    expect(roundedStars(NaN)).toBe(0);
  });
});

describe('breakdown', () => {
  it('always adds up to 100 when anyone rated', () => {
    const b = ratingDistribution({ '5': 1, '4': 1, '3': 1 });
    expect(b.map((x) => x.stars)).toEqual([5, 4, 3, 2, 1]);
    expect(b.reduce((s, x) => s + x.percent, 0)).toBe(100);
  });
  it('is all zero for nobody and tolerates junk', () => {
    expect(ratingDistribution(null).every((x) => x.percent === 0 && x.count === 0)).toBe(true);
    expect(ratingDistribution({ '5': -3, '4': NaN as unknown as number })[0].count).toBe(0);
  });
});

describe('who can rate (the API decides; the app only explains)', () => {
  const eligible = { review: null, eligibleEventId: 'ev1', reason: null };
  const notStarted = { review: null, eligibleEventId: null, reason: 'NOT_STARTED' };
  const none = { review: null, eligibleEventId: null, reason: 'NO_BOOKING' };

  it('signed out is told to sign in, whatever the answer', () => {
    expect(rateState(false, eligible)).toEqual({ kind: 'signed-out' });
  });
  it('eligible gets the form for the listing the API named', () => {
    expect(rateState(true, eligible)).toEqual({ kind: 'rate', eventId: 'ev1' });
  });
  it('booked but not started, and never booked, say different things', () => {
    expect(rateState(true, notStarted)).toEqual({ kind: 'not-started' });
    expect(rateState(true, none)).toEqual({ kind: 'no-booking' });
    expect(rateState(true, undefined)).toEqual({ kind: 'no-booking' });
  });
  it('invites "be the first" only someone who can', () => {
    expect(canBeFirst(true, eligible)).toBe(true);
    expect(canBeFirst(true, none)).toBe(false);
    expect(canBeFirst(false, eligible)).toBe(false);
  });
});

describe('contracts', () => {
  it('reads the summary the API sends, and an empty one', () => {
    const ok = reviewSummarySchema.parse({
      average: 4.2,
      count: 2,
      distribution: { '4': 1, '5': 1 },
      items: [
        { id: 'r1', rating: 5, comment: null, author: 'A', createdAt: '2026-12-01T00:00:00Z' },
      ],
    });
    expect(ok.items).toHaveLength(1);
    expect(reviewSummarySchema.parse({ average: 0, count: 0 }).items).toEqual([]);
  });
  it('a film keeps its rating, and an older API without one still parses', () => {
    const base = {
      id: 'm',
      title: 'T',
      slug: 't',
      synopsis: null,
      runtimeMinutes: 100,
      certificate: null,
      language: 'English',
      genres: [],
      releaseDate: null,
      posterUrl: null,
      trailerUrl: 'https://youtu.be/x',
      cast: [],
      director: null,
    };
    expect(publicMovieSchema.parse({ ...base, rating: { average: 4.3, count: 9 } }).rating).toEqual(
      { average: 4.3, count: 9 },
    );
    expect(publicMovieSchema.parse(base).rating).toBeUndefined();
    expect(publicMovieSchema.parse({ ...base, rating: 'junk' }).rating).toBeNull();
  });
});
