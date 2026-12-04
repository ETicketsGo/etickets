import { describe, expect, it } from 'vitest';
import { CITY_PAGE_COUNTRIES, cityPageCountry, cityPageRedirect } from './city-page-routes';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const LOCALES = ['fr-CA'];
const go = (path: string) => cityPageRedirect(path, LOCALES);

describe('cityPageRedirect', () => {
  it('leaves the canonical address alone', () => {
    expect(go('/events/in/hyderabad')).toBeNull();
    expect(go('/events/us/boise')).toBeNull();
    expect(go('/events/ca/montreal')).toBeNull();
    expect(go('/fr-CA/events/ca/montreal')).toBeNull();
    expect(go('/events/in/new-delhi')).toBeNull();
  });

  it('moves the old /events/in/<country>/<city> to /events/<code>/<city>', () => {
    expect(go('/events/in/india/hyderabad')).toBe('/events/in/hyderabad');
    expect(go('/events/in/united-states/boise')).toBe('/events/us/boise');
    expect(go('/events/in/canada/montreal')).toBe('/events/ca/montreal');
    expect(go('/fr-CA/events/in/canada/montreal')).toBe('/fr-CA/events/ca/montreal');
    // Old format, other spellings at once.
    expect(go('/events/in/India/New_Delhi')).toBe('/events/in/new-delhi');
  });

  it('lower-cases the country code and the city', () => {
    expect(go('/events/IN/Hyderabad')).toBe('/events/in/hyderabad');
    expect(go('/events/Us/BOISE')).toBe('/events/us/boise');
    expect(go('/fr-CA/events/CA/Montreal')).toBe('/fr-CA/events/ca/montreal');
  });

  it('normalises any other spelling of the city to its slug', () => {
    expect(go('/events/in/new%20delhi')).toBe('/events/in/new-delhi');
    expect(go('/events/in/new_delhi')).toBe('/events/in/new-delhi');
    expect(go('/events/in/new--delhi')).toBe('/events/in/new-delhi');
    expect(go('/events/ca/Montr%C3%A9al')).toBe('/events/ca/montreal');
    expect(go('/events/us/st.%20louis')).toBe('/events/us/st-louis');
  });

  it('does not touch event pages, other sections or countries without city pages', () => {
    expect(go('/events')).toBeNull();
    expect(go('/events/jazz-night-a1b2c3')).toBeNull();
    expect(go('/events/gb/london')).toBeNull();
    expect(go('/events/in/atlantis/city')).toBeNull();
    expect(go('/movies/in/hyderabad')).toBeNull();
    expect(go('/events/in/---')).toBeNull();
    expect(go('/events/in/%E0%A4')).toBeNull();
  });
});

describe('cityPageCountry', () => {
  it('accepts only the lower-case codes the canonical URL uses', () => {
    expect(cityPageCountry('in')).toBe('in');
    expect(cityPageCountry('IN')).toBeNull();
    expect(cityPageCountry('gb')).toBeNull();
  });
});

describe('each country with city pages has its route folder', () => {
  it.each(CITY_PAGE_COUNTRIES.map((c) => c.code))('app/[locale]/events/%s/[city]', (code) => {
    expect(
      existsSync(join(__dirname, '..', 'app', '[locale]', 'events', code, '[city]', 'page.tsx')),
    ).toBe(true);
  });
});
