import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/services/api-client';
import { getParsed } from '@/services/http';
import { useAuth } from '@/hooks/use-auth';
import { discoveryKeys } from '@/features/discovery/api';
import { movieKeys } from './movie-api';
import { myMovieReviewSchema, reviewSummarySchema } from './ratings';

export const reviewKeys = {
  summary: (slug: string) => ['movie-reviews', slug] as const,
  mine: (slug: string) => ['movie-review-mine', slug] as const,
};

/** A film's rating across every cinema, with the recent reviews. Public. */
export function useMovieReviews(slug: string) {
  return useQuery({
    queryKey: reviewKeys.summary(slug),
    queryFn: () =>
      getParsed(`/public/reviews/movies/${encodeURIComponent(slug)}`, reviewSummarySchema),
    enabled: Boolean(slug),
    staleTime: 30_000,
  });
}

/** Whether the signed-in customer can rate this film, and their rating so far. */
export function useMyMovieReview(slug: string) {
  const { isAuthenticated } = useAuth();
  return useQuery({
    queryKey: reviewKeys.mine(slug),
    queryFn: () =>
      getParsed(`/reviews/movies/${encodeURIComponent(slug)}/mine`, myMovieReviewSchema),
    enabled: Boolean(slug) && isAuthenticated,
    retry: false,
  });
}

/**
 * Rate a film you have watched: POST /reviews, as the website sends it. For a film this rates
 * the FILM: a second rating through another cinema's listing updates the first.
 */
export function useRateMovie(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: { eventId: string; rating: number; comment?: string }) => {
      await apiClient.post('/reviews', body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: reviewKeys.summary(slug) });
      void qc.invalidateQueries({ queryKey: reviewKeys.mine(slug) });
      // The film's own average is on its page header and on every poster card.
      void qc.invalidateQueries({ queryKey: movieKeys.all });
      void qc.invalidateQueries({ queryKey: discoveryKeys.all });
    },
  });
}
