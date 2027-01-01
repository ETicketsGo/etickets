import { placeKey, venueInScope } from './scope';

/**
 * The one place rule every Explore section uses.
 *
 * Explore was the page the country rule never reached: each section filtered by `ctx.city`
 * alone, so a visitor scoped to a country with no city chosen got sections filtered by
 * nothing, and the owner saw Hyderabad, Mumbai, Boise and Meridian from the United States.
 */
describe('venueInScope', () => {
  it('filters by the chosen city', () => {
    expect(venueInScope({ city: 'Hyderabad' })).toEqual({
      city: { equals: 'Hyderabad', mode: 'insensitive' },
    });
  });

  it('filters by the country when no city is chosen, in every spelling', () => {
    // The scope is an ISO code; a venue carries whatever its organizer typed.
    const where = venueInScope({ country: 'IN' }) as { country: { in: string[] } };
    expect(where.country.in).toEqual(expect.arrayContaining(['in', 'india']));
  });

  it('lets the city win when both are present', () => {
    // A US visitor who searched for and picked Hyderabad must get Hyderabad, not a
    // Hyderabad in America and an empty page.
    expect(venueInScope({ city: 'Hyderabad', country: 'US' })).toEqual({
      city: { equals: 'Hyderabad', mode: 'insensitive' },
    });
  });

  it('filters by nothing only when we could not place the visitor at all', () => {
    expect(venueInScope({})).toEqual({});
  });

  /*
    A city name is not a place. Vancouver is in Canada and in Washington: with only the name,
    a visitor who picked Vancouver, Canada was shown the American one's events in dollars.
  */
  it("keeps a chosen city to the city's own country", () => {
    const where = venueInScope({ city: 'Vancouver', cityCountry: 'CA', country: 'US' }) as {
      city: unknown;
      country: { in: string[] };
    };
    expect(where.city).toEqual({ equals: 'Vancouver', mode: 'insensitive' });
    expect(where.country.in).toEqual(expect.arrayContaining(['ca', 'canada']));
    expect(where.country.in).not.toContain('us');
  });

  it('splits two same-named cities in one country by state, keeping venues with none on file', () => {
    expect(venueInScope({ city: 'Springfield', cityCountry: 'US', region: 'IL' })).toMatchObject({
      OR: [{ region: { equals: 'IL', mode: 'insensitive' } }, { region: null }],
    });
  });

  it('ignores the city fields when no city is chosen', () => {
    expect(venueInScope({ cityCountry: 'CA', region: 'BC' })).toEqual({});
  });
});

describe('placeKey', () => {
  it('gives same-named cities in different countries different cache keys', () => {
    expect(placeKey({ city: 'Vancouver', cityCountry: 'CA' })).not.toBe(
      placeKey({ city: 'Vancouver', cityCountry: 'US' }),
    );
  });

  it('ignores the visitor country once a city is chosen, as the answer does', () => {
    expect(placeKey({ city: 'Hyderabad', cityCountry: 'IN', country: 'US' })).toBe(
      placeKey({ city: 'Hyderabad', cityCountry: 'in' }),
    );
  });

  it('keys a country scope by its code', () => {
    expect(placeKey({ country: 'us' })).toBe('country:US');
    expect(placeKey({})).toBe('all');
  });
});
