import { describe, expect, it } from 'vitest';
import {
  cityPagePath,
  cityPagePaths,
  eventsInCity,
  isCitySlug,
  marketFromSlug,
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

describe('marketFromSlug / cityPagePath', () => {
  it('knows our markets by their slug and nothing else', () => {
    expect(marketFromSlug('india')?.code).toBe('IN');
    expect(marketFromSlug('united-states')?.code).toBe('US');
    expect(marketFromSlug('in')).toBeNull();
    expect(marketFromSlug('atlantis')).toBeNull();
  });

  it('builds the same path from any spelling of the country', () => {
    expect(cityPagePath('Hyderabad', 'India')).toBe('/events/in/india/hyderabad');
    expect(cityPagePath('Hyderabad', 'IN')).toBe('/events/in/india/hyderabad');
    expect(cityPagePath('Boise', 'United States')).toBe('/events/in/united-states/boise');
    expect(cityPagePath('Boise', 'USA')).toBe('/events/in/united-states/boise');
  });

  it('gives no path for a country that is not ours or a name with nothing in it', () => {
    expect(cityPagePath('Lahore', 'Pakistan')).toBeNull();
    expect(cityPagePath('Somewhere', null)).toBeNull();
    expect(cityPagePath('---', 'India')).toBeNull();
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
  it('lists each city with an in-person event once, and no city with only online events', () => {
    expect(
      cityPagePaths([
        ev({ slug: 'a' }),
        ev({ slug: 'b', venue: { name: 'X', city: 'hyderabad', country: 'IN' } }),
        ev({ slug: 'c', venue: { name: 'Y', city: 'Boise', country: 'United States' } }),
        ev({
          slug: 'd',
          attendanceMode: 'ONLINE',
          venue: { name: 'Online', city: 'Online', country: 'India' },
        }),
        ev({ slug: 'e', venue: { name: 'Z', city: 'Lahore', country: 'Pakistan' } }),
      ]),
    ).toEqual(['/events/in/india/hyderabad', '/events/in/united-states/boise']);
  });
});
