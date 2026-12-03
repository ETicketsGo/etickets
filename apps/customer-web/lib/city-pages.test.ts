import { describe, expect, it } from 'vitest';
import {
  MIN_INDEXABLE_CITY_EVENTS,
  cityPagePath,
  cityPagePaths,
  cityPageVerdict,
  eventsInCity,
  isCitySlug,
  marketForCode,
  nameFromSlug,
  placeSlug,
  summarizeCity,
  type CityEvent,
} from './city-pages';

function ev(overrides: Partial<CityEvent> & { slug: string }): CityEvent {
  return {
    title: overrides.slug,
    category: 'Music',
    venue: { name: 'Blue Room', city: 'Hyderabad', country: 'India' },
    nextSessionAt: '2027-01-10T14:00:00.000Z',
    attendanceMode: 'IN_PERSON',
    ...overrides,
  };
}

describe('placeSlug', () => {
  it('makes a plain ASCII path segment from a place name', () => {
    expect(placeSlug('Hyderabad')).toBe('hyderabad');
    expect(placeSlug('New Delhi')).toBe('new-delhi');
    expect(placeSlug('United States')).toBe('united-states');
    expect(placeSlug('Montréal')).toBe('montreal');
    expect(placeSlug('  Winston-Salem ')).toBe('winston-salem');
    expect(placeSlug('St. Louis')).toBe('st-louis');
  });
});

describe('cityPagePath', () => {
  it('builds /events/<iso2>/<city> from any spelling of the country', () => {
    expect(cityPagePath('Hyderabad', 'India')).toBe('/events/in/hyderabad');
    expect(cityPagePath('Hyderabad', 'IN')).toBe('/events/in/hyderabad');
    expect(cityPagePath('Boise', 'United States')).toBe('/events/us/boise');
    expect(cityPagePath('Boise', 'USA')).toBe('/events/us/boise');
    expect(cityPagePath('Montréal', 'Canada')).toBe('/events/ca/montreal');
  });

  it('gives no path for a country without city pages or a name with nothing in it', () => {
    expect(cityPagePath('Lahore', 'Pakistan')).toBeNull();
    // A market, but not one with city pages (discovery covers IN, US, CA).
    expect(cityPagePath('London', 'United Kingdom')).toBeNull();
    expect(cityPagePath('Somewhere', null)).toBeNull();
    expect(cityPagePath('---', 'India')).toBeNull();
  });

  it('maps each code to its market', () => {
    expect(marketForCode('in').name).toBe('India');
    expect(marketForCode('us').code).toBe('US');
    expect(marketForCode('ca').code).toBe('CA');
  });
});

describe('cityPageVerdict', () => {
  it('is a 404 for a city with no venue on the platform, whatever else is true', () => {
    expect(cityPageVerdict({ known: false, upcomingCount: 0 })).toBe('not-found');
    expect(cityPageVerdict({ known: false, upcomingCount: 10 })).toBe('not-found');
  });

  it('is noindex for a known city below the threshold, including one with nothing on', () => {
    expect(MIN_INDEXABLE_CITY_EVENTS).toBe(3);
    expect(cityPageVerdict({ known: true, upcomingCount: 0 })).toBe('noindex');
    expect(cityPageVerdict({ known: true, upcomingCount: 2 })).toBe('noindex');
  });

  it('is indexed from the threshold up', () => {
    expect(cityPageVerdict({ known: true, upcomingCount: 3 })).toBe('index');
    expect(cityPageVerdict({ known: true, upcomingCount: 40 })).toBe('index');
  });
});

describe('isCitySlug / nameFromSlug', () => {
  it('accepts only what placeSlug could have made', () => {
    expect(isCitySlug('new-delhi')).toBe(true);
    expect(isCitySlug('New-Delhi')).toBe(false);
    expect(isCitySlug('-delhi')).toBe(false);
    expect(isCitySlug('a'.repeat(81))).toBe(false);
  });

  it('prints a slug nobody spelled for us as words', () => {
    expect(nameFromSlug('new-delhi')).toBe('New Delhi');
  });
});

describe('eventsInCity', () => {
  it('keeps in-person and hybrid events in the city, soonest first, and drops online ones', () => {
    const rows = [
      ev({ slug: 'late', nextSessionAt: '2027-02-01T10:00:00.000Z' }),
      ev({ slug: 'early', nextSessionAt: '2027-01-01T10:00:00.000Z' }),
      ev({ slug: 'hybrid', attendanceMode: 'HYBRID' }),
      ev({ slug: 'online', attendanceMode: 'ONLINE' }),
      ev({
        slug: 'elsewhere',
        venue: { name: 'Hall', city: 'Mumbai', country: 'India' },
      }),
      ev({ slug: 'no-date', nextSessionAt: null }),
    ];
    expect(eventsInCity(rows, 'hyderabad').map((e) => e.slug)).toEqual(['early', 'hybrid', 'late']);
  });
});

describe('summarizeCity', () => {
  it('counts what is there and invents nothing', () => {
    const summary = summarizeCity([
      ev({ slug: 'a', category: 'Comedy', nextSessionAt: '2027-03-01T10:00:00.000Z' }),
      ev({
        slug: 'b',
        category: 'Music',
        venue: { name: 'Hall', city: 'Hyderabad', country: 'India' },
      }),
      ev({ slug: 'c', category: 'Music', nextSessionAt: '2027-01-02T10:00:00.000Z' }),
    ]);
    expect(summary).toEqual({
      count: 3,
      categories: [
        { name: 'Music', count: 2 },
        { name: 'Comedy', count: 1 },
      ],
      venues: [
        { name: 'Blue Room', count: 2 },
        { name: 'Hall', count: 1 },
      ],
      firstDate: '2027-01-02T10:00:00.000Z',
      lastDate: '2027-03-01T10:00:00.000Z',
    });
  });

  it('is empty for no events', () => {
    expect(summarizeCity([])).toEqual({
      count: 0,
      categories: [],
      venues: [],
      firstDate: null,
      lastDate: null,
    });
  });
});

describe('cityPagePaths', () => {
  const at = (slug: string, city: string, country = 'India') =>
    ev({ slug, venue: { name: 'X', city, country } });

  it('lists only cities with at least three upcoming in-person events, once each', () => {
    expect(
      cityPagePaths([
        at('a', 'Hyderabad'),
        at('b', 'hyderabad', 'IN'),
        at('c', 'Hyderabad'),
        // Two in Boise: below the threshold, not listed.
        at('d', 'Boise', 'United States'),
        at('e', 'Boise', 'USA'),
        ev({
          slug: 'f',
          attendanceMode: 'ONLINE',
          venue: { name: 'Online', city: 'Online', country: 'India' },
        }),
        at('g', 'Lahore', 'Pakistan'),
        at('h', 'Lahore', 'Pakistan'),
        at('i', 'Lahore', 'Pakistan'),
      ]),
    ).toEqual(['/events/in/hyderabad']);
  });

  it('does not count online events or events with no date toward the threshold', () => {
    expect(
      cityPagePaths([
        at('a', 'Boise', 'US'),
        at('b', 'Boise', 'US'),
        ev({
          slug: 'c',
          attendanceMode: 'ONLINE',
          venue: { name: 'X', city: 'Boise', country: 'US' },
        }),
        ev({ slug: 'd', nextSessionAt: null, venue: { name: 'X', city: 'Boise', country: 'US' } }),
      ]),
    ).toEqual([]);
  });
});
