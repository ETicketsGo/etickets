import { describe, expect, it } from 'vitest';
import { movieBookable, movieMetaDescription } from './movie-metadata';
import { buildMovieJsonLd } from './structured-data';

const film = {
  title: 'Dune',
  language: 'English',
  genres: ['Sci-Fi'],
  certificate: 'UA',
  synopsis: null,
};

describe('movieMetaDescription', () => {
  it('speaks of showtimes and tickets only when a screening can be booked', () => {
    expect(movieMetaDescription({ ...film, bookable: true })).toBe(
      'Dune: English - Sci-Fi - UA. Showtimes and tickets on ETicketsGo.',
    );
    expect(movieMetaDescription({ ...film, bookable: false })).toBe('Dune: English - Sci-Fi - UA.');
    // An older API that does not say: no claim.
    expect(movieMetaDescription(film)).toBe('Dune: English - Sci-Fi - UA.');
  });

  it("uses the film's own synopsis first, and says nothing when there is nothing true to say", () => {
    expect(movieMetaDescription({ ...film, synopsis: '  Sand.  ', bookable: true })).toBe('Sand.');
    expect(movieMetaDescription({ title: 'Untitled', bookable: true })).toBeUndefined();
  });
});

describe('movieBookable', () => {
  it('is only ever the API saying so', () => {
    expect(movieBookable({ bookable: true })).toBe(true);
    expect(movieBookable({ bookable: false })).toBe(false);
    expect(movieBookable({})).toBe(false);
  });
});

describe('Movie markup never advertises tickets or showtimes', () => {
  const ctx = { pageUrl: 'https://www.eticketsgo.com/movies/dune', apiUrl: 'https://api.test/api' };
  const forbidden = /offers|Offer|price|ScreeningEvent|subjectOf|event|availability/;

  it.each([
    ['with bookable screenings', { ...film, bookable: true }],
    ['with no bookable screening', { ...film, bookable: false }],
  ])('%s: no offers, prices or ScreeningEvent', (_label, movie) => {
    const markup = buildMovieJsonLd(movie, ctx);
    expect(markup).not.toBeNull();
    expect(JSON.stringify(markup)).not.toMatch(forbidden);
    expect(markup).not.toHaveProperty('offers');
  });
});
