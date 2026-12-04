/**
 * What a film page tells search engines about tickets: nothing, unless a screening can really
 * be booked.
 *
 * Owner rule (SEO review, 2026-12): "Do not advertise unavailable movie tickets or unconfirmed
 * showtimes." The Movie markup (`buildMovieJsonLd`) never carries offers, prices or
 * ScreeningEvent entries in any case: it describes the film, and showtimes are on the page,
 * read fresh. The one place the page's metadata spoke of tickets was its fallback description
 * ("Showtimes and tickets on ETicketsGo."), and that sentence is now only used when the API
 * says the film is `bookable` (a scheduled screening still to come).
 */

export interface MovieForMetadata {
  title: string;
  synopsis?: string | null;
  language?: string | null;
  genres?: string[] | null;
  certificate?: string | null;
  /** From the API: a screening can be booked now. Absent on an older API, which is false. */
  bookable?: boolean;
}

/** A screening can be booked now. Only the API's own answer counts. */
export function movieBookable(movie: Pick<MovieForMetadata, 'bookable'>): boolean {
  return movie.bookable === true;
}

/**
 * The page's meta description: the film's own synopsis, trimmed; else its catalogue facts
 * (language, genres, certificate), with the line about showtimes and tickets only when a
 * screening can be booked. Undefined when there is nothing true to say.
 */
export function movieMetaDescription(movie: MovieForMetadata): string | undefined {
  const synopsis = movie.synopsis?.trim().slice(0, 200);
  if (synopsis) return synopsis;
  const facts = [movie.language, (movie.genres ?? []).join(', '), movie.certificate]
    .map((f) => f?.trim())
    .filter(Boolean)
    .join(' - ');
  if (!facts) return undefined;
  return movieBookable(movie)
    ? `${movie.title}: ${facts}. Showtimes and tickets on ETicketsGo.`
    : `${movie.title}: ${facts}.`;
}
