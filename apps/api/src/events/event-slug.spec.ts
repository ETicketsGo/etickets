import { slugify as eventSlug } from './events.service';
import { slugify as movieListingSlug } from '../movies/movies.service';

/**
 * The storefront's city pages live at `/events/<two-letter country>/<city>` (`/events/in/...`,
 * `/events/us/...`, `/events/ca/...`), beside the event pages at `/events/<slug>`. Next.js picks
 * the static country folder over the dynamic `[slug]`, so an event whose slug WAS a two-letter
 * country code would be unreachable. This pins why that cannot happen: every slug the API
 * writes for an event (EventsService, and the movie listings ShowsService creates through
 * movies.service) ends in a hyphen and six hex digits.
 */
describe('event slugs never collide with a country segment', () => {
  const titles = ['IN', 'us', 'Ca', 'in', '', '!!', 'a', 'Events in Hyderabad'];

  it.each([
    ['EventsService', eventSlug],
    ['movie listings', movieListingSlug],
  ])('%s: always a hyphen and six hex digits, never two letters', (_label, slugify) => {
    for (const title of titles) {
      const slug = slugify(title);
      expect(slug).toMatch(/-[0-9a-f]{6}$/);
      expect(slug.length).toBeGreaterThanOrEqual(7);
      expect(slug).not.toMatch(/^[a-z]{2}$/);
    }
  });
});
