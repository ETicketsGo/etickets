import { describe, expect, it } from 'vitest';
import { buildMovieJsonLd, buildOrganizerJsonLd } from './structured-data';

/** Movie and Organization markup for the server-rendered film and organizer pages. */
const SITE = 'https://www.eticketsgo.com';

describe('buildMovieJsonLd', () => {
  const mctx = { pageUrl: `${SITE}/movies/dune`, apiUrl: 'https://api.test/api' };

  it('uses only the catalogue fields, with no rating', () => {
    expect(
      buildMovieJsonLd(
        {
          title: 'Dune',
          posterUrl: 'https://old-host.example/api/public/movies/m1/poster?v=1',
          synopsis: 'Sand.',
          genres: ['Sci-Fi', ' '],
          runtimeMinutes: 155,
          certificate: 'UA',
          language: 'English',
          director: 'D. Villeneuve',
          cast: ['A', ''],
          releaseDate: '2026-10-01T00:00:00.000Z',
        },
        mctx,
      ),
    ).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Movie',
      name: 'Dune',
      url: mctx.pageUrl,
      // A stored poster URL on an old API host is moved onto the current one.
      image: 'https://api.test/api/public/movies/m1/poster?v=1',
      description: 'Sand.',
      genre: ['Sci-Fi'],
      duration: 'PT155M',
      contentRating: 'UA',
      inLanguage: 'English',
      director: { '@type': 'Person', name: 'D. Villeneuve' },
      actor: [{ '@type': 'Person', name: 'A' }],
      datePublished: '2026-10-01',
    });
  });

  it('leaves out what the film does not have', () => {
    expect(buildMovieJsonLd({ title: 'Untitled', runtimeMinutes: 0 }, mctx)).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Movie',
      name: 'Untitled',
      url: mctx.pageUrl,
    });
    expect(buildMovieJsonLd({ title: ' ' }, mctx)).toBeNull();
  });
});

describe('buildOrganizerJsonLd', () => {
  const octx = { pageUrl: `${SITE}/organizers/o1`, apiUrl: 'https://api.test/api' };

  it('names the organizer and links only the https profiles they entered', () => {
    expect(
      buildOrganizerJsonLd(
        {
          name: 'Good Gigs',
          description: 'Live music.',
          logoUrl: '/public/organizations/o1/logo?v=2',
          website: 'https://goodgigs.test',
          instagramUrl: 'instagram.com/goodgigs',
          facebookUrl: 'https://facebook.com/goodgigs',
        },
        octx,
      ),
    ).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      '@id': `${octx.pageUrl}#organization`,
      name: 'Good Gigs',
      url: octx.pageUrl,
      logo: 'https://api.test/api/public/organizations/o1/logo?v=2',
      description: 'Live music.',
      sameAs: ['https://goodgigs.test', 'https://facebook.com/goodgigs'],
    });
  });

  it('says nothing for an organizer with no name', () => {
    expect(buildOrganizerJsonLd({ name: '' }, octx)).toBeNull();
  });
});
