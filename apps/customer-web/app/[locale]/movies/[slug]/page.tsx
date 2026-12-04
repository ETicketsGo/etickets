import { HydrationBoundary } from '@tanstack/react-query';
import { scopeInputFromSeed } from '@eticketsgo/web-kit/server';
import type { PublicMovie } from '@eticketsgo/web-kit';
import { serverCitySeed } from '@/lib/city-seed';
import { prefetchPublic } from '@/lib/prefetch';
import { movieShowsQuery } from '@/lib/storefront-queries';
import { loadMovie } from './load-movie';
import { MovieDetailPage } from './movie-page';

/**
 * A film page, drawn on the server.
 *
 * It was a client component only, so the HTML a crawler (or a slow phone) got was a skeleton:
 * no title, no synopsis, no facts. Now the film itself comes from the layout's cached read and
 * draws the hero on the first paint, and the screenings for the visitor's place are fetched here
 * with the same key the page asks for, as Browse does (`events/page.tsx`).
 *
 * The film's facts are the same for everybody. The screenings follow the visitor's chosen place,
 * as they always have; with no place known they are left to the browser.
 */
export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const movie = await loadMovie(slug);
  const seed = await serverCitySeed();
  const state = await prefetchPublic((client) =>
    seed.ready
      ? client.prefetchQuery(movieShowsQuery(slug, scopeInputFromSeed(seed)))
      : Promise.resolve(),
  );
  const initialMovie: PublicMovie | null = movie.kind === 'ok' ? movie.data : null;
  return (
    <HydrationBoundary state={state}>
      <MovieDetailPage initialMovie={initialMovie} />
    </HydrationBoundary>
  );
}
