import { render, waitFor, act } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { deviceLocale } from '@/services/locale';
import {
  chooseCountryFromLink,
  parseStoredChoice,
  resetCityStoreForTests,
  scopeFor,
  useCityPreference,
} from '../api';

/** In-memory AsyncStorage. The real module is a native shim with no JS fallback. */
// jest hoists mock factories above this declaration, so the name needs the `mock` prefix
// jest whitelists.
/*
  React needs telling it is in a test before `act` will work.

  `render` sets this for itself, which is why every other spec here gets away without it —
  `renderHook` does not, and without it every state update from the hook's effects warns and
  the hook never settles.
*/
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockStore = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => mockStore.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => void mockStore.set(k, v)),
    removeItem: jest.fn(async (k: string) => void mockStore.delete(k)),
    clear: jest.fn(async () => void mockStore.clear()),
  },
}));

/**
 * Which city the customer is shopping in, on a phone.
 *
 * The rule this file exists to pin: on mobile the app NEVER applies a guess on its own. It
 * has only the device's configured region and the network the request arrived on, and
 * neither knows where the phone actually is — a region says where it was set up, an IP says
 * where the carrier egresses. Filtering somebody's homepage on either would hide events
 * they can reach without ever telling them why.
 *
 * So a guess is offered and a choice is obeyed, and these tests are written to fail if that
 * ever inverts.
 */

const resolved = {
  country: 'IN',
  city: 'Mumbai',
  source: 'network' as const,
  confident: false,
  scopeCountry: 'IN',
  topCities: [
    { city: 'Mumbai', country: 'India', countryCode: 'IN', eventCount: 4 },
    { city: 'Bengaluru', country: 'India', countryCode: 'IN', eventCount: 2 },
  ],
};

/** The catalogue /public/location/cities searches: two markets, as on QA. */
const catalogue = [
  { city: 'Hyderabad', country: 'India', countryCode: 'IN', eventCount: 23 },
  { city: 'Meridian', country: 'United States', countryCode: 'US', eventCount: 11 },
  { city: 'Bengaluru', country: 'India', countryCode: 'IN', eventCount: 2 },
  // One name in two markets, the busier one first, as the endpoint orders them.
  { city: 'Vancouver', country: 'United States', countryCode: 'US', eventCount: 5 },
  { city: 'Vancouver', country: 'Canada', countryCode: 'CA', eventCount: 1 },
];

/*
  The fixture is PARSED by the real schema rather than handed back whole.

  It used to be returned as-is, and that is how this file went on passing for months after
  the endpoint renamed `cities` to `topCities`: the mock never checked, so a module that
  could only ever throw against the live API had a green test. Parsing costs nothing and
  turns this fixture into a statement about the endpoint instead of a statement about itself.
*/
jest.mock('@/services/http', () => ({
  getParsed: jest.fn(
    async (
      path: string,
      schema: { parse: (v: unknown) => unknown },
      params?: { q?: string; country?: string },
    ) =>
      path === '/public/location/cities'
        ? schema.parse(
            catalogue.filter(
              (c) =>
                (!params?.country || c.countryCode === params.country) &&
                (!params?.q || c.city.toLowerCase().startsWith(params.q.toLowerCase())),
            ),
          )
        : schema.parse(resolved),
  ),
}));

jest.mock('@/services/locale', () => ({
  deviceLocale: { region: 'IN', country: 'IN', tag: 'en-IN', timeZone: 'Asia/Kolkata' },
}));

/**
 * Drive the hook through a throwaway component instead of `renderHook`.
 *
 * RNTL's `renderHook` returns an empty object under this preset — no `result`, no
 * `rerender` — so every assertion against it reads `undefined.current`. `render` works
 * (every other spec here uses it), so the hook is mounted inside a component that does
 * nothing but publish what it returned.
 */
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const seen: { current: ReturnType<typeof useCityPreference> | null } = { current: null };

  function Probe() {
    seen.current = useCityPreference();
    return null;
  }

  render(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
  return seen as { current: ReturnType<typeof useCityPreference> };
}

describe('useCityPreference', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    resetCityStoreForTests();
    jest.clearAllMocks();
  });

  it('offers the guess instead of applying it', async () => {
    const result = mount();

    await waitFor(() => expect(result.current.ready).toBe(true));
    await waitFor(() => expect(result.current.suggestion).not.toBeNull());

    // Offered…
    expect(result.current.suggestion?.city).toBe('Mumbai');
    // …and emphatically NOT applied. Nothing is filtered until the customer says so.
    expect(result.current.city).toBeNull();
  });

  it('applies a city the customer picks, and remembers it', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      result.current.setCity('Bengaluru', 'IN');
    });

    expect(result.current.city).toBe('Bengaluru');
    // The city keeps its country: the market, and the request's `cityCountry`.
    expect(result.current.cityCountry).toBe('IN');
    expect(result.current.market).toBe('IN');
    // Written through, so the next launch does not start guessing again.
    await waitFor(async () =>
      expect(await AsyncStorage.getItem('etg.city')).toBe('city:IN:Bengaluru'),
    );
  });

  it('a city picked in another market keeps that market, whatever was detected', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.market).toBe('IN');

    await act(async () => {
      result.current.setCity('Meridian', 'US');
    });
    expect(result.current.market).toBe('US');
    expect(result.current.cityCountry).toBe('US');

    // A restart reads the city back WITH its country.
    resetCityStoreForTests();
    const again = mount();
    await waitFor(() => expect(again.current.city).toBe('Meridian'));
    expect(again.current.cityCountry).toBe('US');
    expect(again.current.market).toBe('US');
  });

  it('stops suggesting once a choice has been made', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.suggestion).not.toBeNull());

    await act(async () => {
      result.current.setCity('Bengaluru', 'IN');
    });

    // Continuing to offer Mumbai after they chose Bengaluru would read as the app arguing.
    expect(result.current.suggestion).toBeNull();
  });

  it('"All of <country>" is a real choice of that country and is remembered', async () => {
    /*
      Storing nothing for "all cities" is indistinguishable from having no preference, so the
      next launch would suggest a city at somebody who already answered. The country is stored.
    */
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      result.current.setCountry('US');
    });

    expect(result.current.city).toBeNull();
    expect(result.current.scopeCountry).toBe('US');
    await waitFor(async () => expect(await AsyncStorage.getItem('etg.city')).toBe('country:US'));
    expect(result.current.suggestion).toBeNull();
  });

  it('scopes to the guessed country only until somebody chooses', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    await waitFor(() => expect(result.current.scopeCountry).toBe('IN'));
  });

  it('a choice of another country beats the guessed one (manual, from anywhere)', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.scopeCountry).toBe('IN'));

    await act(async () => {
      result.current.setCountry('US');
    });
    expect(result.current.scopeCountry).toBe('US');
    expect(result.current.market).toBe('US');
    expect(result.current.label).toBe('United States');
  });

  it('an older "All cities" (__all__) becomes all cities in the detected country, never every country', async () => {
    await AsyncStorage.setItem('etg.city', '__all__');
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.city).toBeNull();
    expect(result.current.scopeCountry).toBe('IN');
    expect(result.current.label).toBe('India');
    // Still an answer: not offered a city again.
    expect(result.current.suggestion).toBeNull();
  });

  it('an older bare city is honoured, then given its country from the catalogue', async () => {
    await AsyncStorage.setItem('etg.city', 'Bengaluru');

    const result = mount();
    await waitFor(() => expect(result.current.city).toBe('Bengaluru'));
    // The server still guesses Mumbai. It must not surface: their answer already stands.
    expect(result.current.suggestion).toBeNull();

    await waitFor(() => expect(result.current.cityCountry).toBe('IN'));
    await waitFor(async () =>
      expect(await AsyncStorage.getItem('etg.city')).toBe('city:IN:Bengaluru'),
    );
  });

  it('an older bare city found in two markets keeps the one in the phone region', async () => {
    const was = deviceLocale.country;
    (deviceLocale as { country: string | null }).country = 'CA';
    try {
      await AsyncStorage.setItem('etg.city', 'Vancouver');
      const result = mount();
      await waitFor(() => expect(result.current.cityCountry).toBe('CA'));
      await waitFor(async () =>
        expect(await AsyncStorage.getItem('etg.city')).toBe('city:CA:Vancouver'),
      );
    } finally {
      (deviceLocale as { country: string | null }).country = was;
    }
  });

  it('an older bare city not in the catalogue stays applied, with the detected market', async () => {
    await AsyncStorage.setItem('etg.city', 'Atlantis');
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    await waitFor(() => expect(result.current.city).toBe('Atlantis'));
    expect(result.current.cityCountry).toBeNull();
    expect(result.current.market).toBe('IN');
  });

  it('offers the cities to choose from', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.topCities).toHaveLength(2));
    expect(result.current.topCities.map((c) => c.city)).toEqual(['Mumbai', 'Bengaluru']);
  });

  it('dismissing the suggestion leaves the customer browsing everywhere', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.suggestion).not.toBeNull());

    await act(async () => {
      result.current.dismissSuggestion();
    });

    expect(result.current.suggestion).toBeNull();
    // "Not now" is not "no, and filter me to Mumbai anyway".
    expect(result.current.city).toBeNull();
  });
});

describe('scopeFor (the rule Home, Explore and Account all read)', () => {
  it("a chosen city beats any detection, and carries the city's own country", () => {
    expect(scopeFor({ kind: 'city', city: 'Hyderabad', country: 'IN' }, 'US')).toEqual({
      city: 'Hyderabad',
      country: null,
      cityCountry: 'IN',
      market: 'IN',
      label: 'Hyderabad',
    });
  });

  it('a city with no known country (an older install) uses the detected market', () => {
    expect(scopeFor({ kind: 'city', city: 'Boise', country: null }, 'US')).toMatchObject({
      city: 'Boise',
      cityCountry: null,
      market: 'US',
    });
  });

  it('a chosen country beats the detected one (a traveller who wants home)', () => {
    expect(scopeFor({ kind: 'country', country: 'IN' }, 'US')).toEqual({
      city: null,
      country: 'IN',
      cityCountry: null,
      market: 'IN',
      label: 'India',
    });
  });

  it('an older "All cities" is all cities in the detected country, never every country', () => {
    expect(scopeFor({ kind: 'all' }, 'IN')).toEqual({
      city: null,
      country: 'IN',
      cityCountry: null,
      market: 'IN',
      label: 'India',
    });
  });

  it('before any choice: the phone region; unknown or not a market: no market, so the customer is asked', () => {
    expect(scopeFor({ kind: 'auto' }, 'CA').label).toBe('Canada');
    expect(scopeFor({ kind: 'auto' }, 'US')).toEqual({
      city: null,
      country: 'US',
      cityCountry: null,
      market: 'US',
      label: 'United States',
    });
    for (const detected of [null, 'GB']) {
      // Neither India nor the United States is assumed: both would be wrong for someone.
      expect(scopeFor({ kind: 'auto' }, detected)).toEqual({
        city: null,
        country: null,
        cityCountry: null,
        market: null,
        label: 'Choose country',
      });
      expect(scopeFor({ kind: 'all' }, detected).market).toBeNull();
    }
  });
});

describe('parseStoredChoice', () => {
  it('reads every stored form, including what older versions wrote', () => {
    expect(parseStoredChoice(null)).toEqual({ kind: 'auto' });
    expect(parseStoredChoice('__all__')).toEqual({ kind: 'all' });
    expect(parseStoredChoice('country:in')).toEqual({ kind: 'country', country: 'IN' });
    // An older version's bare name: the city, its country not known yet.
    expect(parseStoredChoice('Hyderabad')).toEqual({
      kind: 'city',
      city: 'Hyderabad',
      country: null,
    });
    expect(parseStoredChoice('city:IN:Hyderabad')).toEqual({
      kind: 'city',
      city: 'Hyderabad',
      country: 'IN',
    });
    expect(parseStoredChoice('city:us:St. Louis: Downtown')).toEqual({
      kind: 'city',
      city: 'St. Louis: Downtown',
      country: 'US',
    });
    expect(parseStoredChoice('city:IN:')).toEqual({ kind: 'auto' });
    expect(parseStoredChoice('country:')).toEqual({ kind: 'auto' });
  });
});

describe('useCityPreference: a whole country', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    resetCityStoreForTests();
  });

  it('applies a chosen country, remembers it, and the next launch keeps it', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      result.current.setCountry('ca');
    });
    expect(result.current.scopeCountry).toBe('CA');
    expect(result.current.city).toBeNull();
    expect(result.current.label).toBe('Canada');
    await waitFor(async () => expect(await AsyncStorage.getItem('etg.city')).toBe('country:CA'));

    // A restart: the store starts empty and reads storage back.
    resetCityStoreForTests();
    const again = mount();
    await waitFor(() => expect(again.current.ready).toBe(true));
    await waitFor(() => expect(again.current.scopeCountry).toBe('CA'));
    expect(again.current.suggestion).toBeNull();
  });
});

describe('useCityPreference: timing', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    resetCityStoreForTests();
  });

  it('with no choice, the phone region applies as soon as storage is read', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    // Never "ready" with an everywhere scope: the region is on the device, not on its way.
    expect(result.current.scopeCountry).toBe('IN');
    expect(result.current.label).toBe('India');
    expect(result.current.needsCountry).toBe(false);
  });
});

describe('useCityPreference: no saved choice and no usable phone region', () => {
  const region = deviceLocale.country;
  beforeEach(async () => {
    await AsyncStorage.clear();
    resetCityStoreForTests();
    (deviceLocale as { country: string | null }).country = null;
  });
  afterEach(() => {
    (deviceLocale as { country: string | null }).country = region;
  });

  it('asks for a country instead of assuming one, even though the server guesses India', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.needsCountry).toBe(true);
    expect(result.current.market).toBeNull();
    expect(result.current.scopeCountry).toBeNull();
    expect(result.current.label).toBe('Choose country');
  });

  it('a country picked from the prompt applies, is saved, and survives a restart', async () => {
    const result = mount();
    await waitFor(() => expect(result.current.needsCountry).toBe(true));
    await act(async () => {
      result.current.setCountry('CA');
    });
    expect(result.current.needsCountry).toBe(false);
    expect(result.current.scopeCountry).toBe('CA');
    await waitFor(async () => expect(await AsyncStorage.getItem('etg.city')).toBe('country:CA'));

    resetCityStoreForTests();
    const again = mount();
    await waitFor(() => expect(again.current.ready).toBe(true));
    expect(again.current.scopeCountry).toBe('CA');
    expect(again.current.needsCountry).toBe(false);
  });

  it('a saved country is kept: nothing is asked again', async () => {
    await AsyncStorage.setItem('etg.city', 'country:US');
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.needsCountry).toBe(false);
    expect(result.current.market).toBe('US');
  });

  it('a saved city is kept too, even one an older version stored without its country', async () => {
    await AsyncStorage.setItem('etg.city', 'Atlantis');
    const result = mount();
    await waitFor(() => expect(result.current.city).toBe('Atlantis'));
    expect(result.current.needsCountry).toBe(false);
  });
});

describe('useCityPreference: a saved country beats the phone region', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    resetCityStoreForTests();
  });

  it('a phone set up in India keeps the United States the customer saved', async () => {
    await AsyncStorage.setItem('etg.city', 'country:US');
    const result = mount();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(deviceLocale.country).toBe('IN');
    expect(result.current.scopeCountry).toBe('US');
    expect(result.current.market).toBe('US');
  });
});

describe('chooseCountryFromLink', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    resetCityStoreForTests();
  });

  it('a web city link chooses its country and persists it', async () => {
    chooseCountryFromLink('in');
    await waitFor(async () => expect(await AsyncStorage.getItem('etg.city')).toBe('country:IN'));
  });

  it('does nothing when that country is already chosen', async () => {
    chooseCountryFromLink('US');
    await waitFor(async () => expect(await AsyncStorage.getItem('etg.city')).toBe('country:US'));
    const spy = jest.spyOn(AsyncStorage, 'setItem');
    spy.mockClear();
    chooseCountryFromLink('us');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
