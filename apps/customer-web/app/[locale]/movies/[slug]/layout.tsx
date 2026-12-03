import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { JsonLd } from '@/components/json-ld';
import { alternatesFor, localizedPath, shareCards } from '@/lib/seo';
import { canonicalSiteUrl } from '@/lib/site-url';
import { buildMovieJsonLd } from '@/lib/structured-data';
import { apiBase, loadMovie } from './load-movie';

/**
 * A film page named after its film: "<Film> - ETicketsGo", with its own canonical URL.
 *
 * It inherited "Movies - ETicketsGo" from the section, so every film tab, bookmark and shared
 * link said "Movies". The same fix as `events/[slug]/layout.tsx`: the page is a client
 * component, so this server layout asks the public catalogue for the title, cached for an
 * hour, and falls back to the section's name if the ask fails rather than failing the page.
 * A definite 404 from the API (no such film, or not published) is a 404 here too; a network
 * failure is not.
 *
 * The sharing card keeps the site's own picture: a stored poster URL can carry an API host
 * that no longer exists (see `portableImageUrl` in web-kit), and a broken image is worse than none.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; slug: string }>;
}): Promise<Metadata> {
  const { locale, slug } = await params;
  const path = `/movies/${slug}`;
  const result = await loadMovie(slug);
  // The layout answers 404 for this; a 404 page names no canonical.
  if (result.kind === 'not-found') return { title: 'Film not found', alternates: {} };
  const movie = result.kind === 'ok' ? result.data : null;
  if (!movie?.title) return { alternates: alternatesFor(locale, path) };
  /*
    The film's own synopsis, trimmed. Without one, its catalogue facts (language, genres,
    certificate) rather than a sentence made up about a film we have not seen.
  */
  const facts = [movie.language, (movie.genres ?? []).join(', '), movie.certificate]
    .map((f) => f?.trim())
    .filter(Boolean)
    .join(' - ');
  const description =
    movie.synopsis?.trim().slice(0, 200) ||
    (facts ? `${movie.title}: ${facts}. Showtimes and tickets on ETicketsGo.` : undefined);
  return {
    title: movie.title,
    ...(description ? { description } : {}),
    alternates: alternatesFor(locale, path),
    ...shareCards({ locale, path, title: `${movie.title} - ETicketsGo`, description }),
  };
}

export default async function MovieLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string; slug: string }>;
}) {
  const { locale, slug } = await params;
  const result = await loadMovie(slug);
  if (result.kind === 'not-found') notFound();
  // Movie markup from the catalogue's own fields, on the server so a crawler reads it.
  const jsonLd =
    result.kind === 'ok'
      ? buildMovieJsonLd(result.data, {
          pageUrl: `${canonicalSiteUrl()}${localizedPath(locale, `/movies/${slug}`)}`,
          apiUrl: apiBase(),
        })
      : null;
  return (
    <>
      {jsonLd ? <JsonLd data={jsonLd} /> : null}
      {children}
    </>
  );
}
