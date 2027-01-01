import { useQuery } from '@tanstack/react-query';
import { getParsed } from '@/services/http';
import { publicMovieSchema, publicShowsResponseSchema } from './movie-schema';

export const movieKeys = {
  all: ['movie'] as const,
  detail: (slug: string) => [...movieKeys.all, slug] as const,
  shows: (slug: string, place: MoviePlace = {}) =>
    [
      ...movieKeys.all,
      slug,
      'shows',
      place.city ?? '',
      place.country ?? '',
      place.cityCountry ?? '',
    ] as const,
};

export function useMovie(slug: string) {
  return useQuery({
    queryKey: movieKeys.detail(slug),
    queryFn: () => getParsed(`/public/movies/${encodeURIComponent(slug)}`, publicMovieSchema),
    enabled: Boolean(slug),
    // Catalogue metadata changes rarely; a film's certificate does not move.
    staleTime: 30 * 60_000,
  });
}

/** Where to look for screenings: the chosen city, and the market (the city's own country). */
export interface MoviePlace {
  city?: string | null;
  country?: string | null;
  /** The chosen city's own country, so a same-named city in another market is not mixed in. */
  cityCountry?: string | null;
}

/**
 * Screenings of a film, in the customer's city or market, as the website asks for them.
 * Unscoped, a customer shopping in the United States saw Hyderabad screenings priced in rupees
 * beside Boise ones in dollars.
 *
 * Short staleness because `availability` is live inventory — a SOLD_OUT badge that is
 * five minutes stale sends someone to a seat map with nothing on it.
 */
export function useMovieShows(slug: string, place: MoviePlace = {}, enabled = true) {
  return useQuery({
    queryKey: movieKeys.shows(slug, place),
    queryFn: () =>
      getParsed(`/public/movies/${encodeURIComponent(slug)}/shows`, publicShowsResponseSchema, {
        ...(place.city ? { city: place.city } : {}),
        ...(place.country ? { country: place.country } : {}),
        ...(place.city && place.cityCountry ? { cityCountry: place.cityCountry } : {}),
      }),
    enabled: Boolean(slug) && enabled,
    staleTime: 30_000,
  });
}
