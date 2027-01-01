import AsyncStorage from '@react-native-async-storage/async-storage';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { create } from 'zustand';
import { z } from 'zod';
import { getParsed } from '@/services/http';
import { deviceLocale } from '@/services/locale';
import { t, useLocale } from '@/i18n';
import { countryName } from '@/features/account/country-name';

/**
 * Which city the customer is shopping in, on a phone.
 *
 * ── WHY THIS IS NOT expo-location ──────────────────────────────────────────────────
 * The obvious move is a GPS permission prompt on first launch, and it is the wrong one for
 * two reasons. It costs a native module and therefore a new build for every store release,
 * and — the real reason — a permission prompt before the customer has seen a single event
 * is the fastest way to get told no, permanently. iOS gives one chance.
 *
 * So the phone uses the two signals it already has for free: the device's configured region
 * (`expo-localization`, already a dependency) and the network the request arrives on, which
 * the server reads. Neither needs permission and neither is precise, which is exactly why
 * the answer is offered rather than applied — see the web's `useCityPreference`, which makes
 * the same call for the same reason so the two clients behave identically.
 *
 * If precise location is wanted later, the server side already accepts coordinates: add
 * expo-location, send lat/lng, and the answer comes back `confident` and applies itself.
 */
const STORAGE_KEY = 'etg.city';

/** Stored when the customer deliberately chose everywhere, so we stop suggesting. */
const ALL_CITIES = '__all__';

export const sellableCitySchema = z.object({
  city: z.string(),
  country: z.string(),
  /** The market's ISO code ("IN"). Optional: an older API did not send it. */
  countryCode: z.string().nullish(),
  eventCount: z.number(),
});

/**
 * ── THIS SCHEMA HAD DRIFTED FROM THE ENDPOINT ──────────────────────────────────────
 * It still asked for `cities`, which the API renamed to `topCities` when the response
 * stopped being every sellable city and became a short list to offer — and a required Zod
 * field that is never sent makes `getParsed` throw, so this call could only ever fail.
 * Nothing noticed because nothing on a screen imports this module yet.
 *
 * `scopeCountry` is the other half and is the one that carries the rule: the country to
 * filter by, set whether or not we sell there. Whoever wires this into a screen must apply
 * it — the phone showing a customer in the United States a comedy night in Hyderabad is the
 * exact defect the web side was just fixed for.
 */
export const resolvedLocationSchema = z.object({
  country: z.string().nullable(),
  city: z.string().nullable(),
  source: z.enum(['coordinates', 'network', 'device-region', 'none']),
  confident: z.boolean(),
  scopeCountry: z.string().nullable(),
  topCities: z.array(sellableCitySchema),
});

export type SellableCity = z.infer<typeof sellableCitySchema>;
export type ResolvedLocation = z.infer<typeof resolvedLocationSchema>;

export const locationKeys = {
  all: ['location'] as const,
  resolve: (region: string) => [...locationKeys.all, 'resolve', region] as const,
};

/**
 * The countries discovery works in, in the order the city sheet offers them. Mirrors the
 * API's `DISCOVERY_COUNTRIES` (discovery/location.service.ts) and the website's
 * (web-kit place-groups.ts): a city outside these is not offered by the picker.
 */
export const DISCOVERY_COUNTRIES = ['IN', 'US', 'CA'] as const;

/** The discovery country for a code or an English name ("IN", "India"), or null. */
export function discoveryMarket(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = value.trim().toUpperCase();
  for (const code of DISCOVERY_COUNTRIES) {
    if (v === code || v === COUNTRY_LABEL[code]?.toUpperCase()) return code;
  }
  return null;
}

/** Whether a city from the API belongs to a market (by its code, else by its English name). */
export function cityInMarket(c: SellableCity, market: string): boolean {
  return (discoveryMarket(c.countryCode) ?? discoveryMarket(c.country)) === market;
}

/**
 * The cities of ONE country with something on sale, most events first; `q` narrows by name.
 *
 * Always for one country. It was asked with no country at all, and the sheet listed Indian and
 * US cities in one list: a customer chooses a market first (the switch at the top of the sheet,
 * which works from anywhere in the world), then a city in it. The country is in the query key,
 * so switching never shows the previous country's list.
 */
export function useSellableCities(q: string, country: string | null, enabled: boolean) {
  const term = q.trim();
  return useQuery({
    queryKey: [...locationKeys.all, 'cities', country ?? '', term] as const,
    queryFn: () =>
      getParsed('/public/location/cities', z.array(sellableCitySchema), {
        ...(country ? { country } : {}),
        limit: 50,
        ...(term ? { q: term } : {}),
      }),
    enabled: enabled && Boolean(country),
    staleTime: 10 * 60_000,
  });
}

/** A city name looked up in every market: only to give an older stored city its country. */
function useSellableCitiesAnywhere(q: string, enabled: boolean) {
  const term = q.trim();
  return useQuery({
    queryKey: [...locationKeys.all, 'cities', 'anywhere', term] as const,
    queryFn: () =>
      getParsed('/public/location/cities', z.array(sellableCitySchema), { q: term, limit: 50 }),
    enabled: enabled && term.length > 0,
    staleTime: 10 * 60_000,
  });
}

/** The server's guess, with the country from the phone's clock as the fallback hint. */
export function useResolvedLocation() {
  return useQuery({
    queryKey: locationKeys.resolve(deviceLocale.country ?? 'none'),
    queryFn: () =>
      getParsed(
        '/public/location/resolve',
        resolvedLocationSchema,
        // No hint at all beats a wrong one: with none the server scopes to nothing.
        deviceLocale.country ? { region: deviceLocale.country } : undefined,
      ),
    // Where somebody is changes on the scale of a journey, not a screen.
    staleTime: 30 * 60_000,
  });
}

/**
 * What the customer chose. `auto` until they choose; then a city, a whole country, or
 * everywhere. A choice always beats detection, and survives restarts and signing in or out
 * (it is a device setting in AsyncStorage, which sign-out does not clear).
 */
export type LocationChoice =
  | { kind: 'auto' }
  /** Written by older versions as "everywhere"; read as every city in the detected market. */
  | { kind: 'all' }
  | { kind: 'country'; country: string }
  /** `country` is the CITY's own country; null only for a city stored by an older version. */
  | { kind: 'city'; city: string; country: string | null };

export interface CityPreference {
  /** The city to filter by, or null when the scope is a whole country. */
  city: string | null;
  /** The chosen city's own country (`cityCountry` on /public/events), when known. */
  cityCountry: string | null;
  /**
   * The market the customer is shopping in, one of DISCOVERY_COUNTRIES: the chosen city's
   * country, else the chosen country, else the phone's own region. Null when none of those
   * names a market: then the customer is asked (`needsCountry`), never assumed into one.
   * What the city sheet opens on.
   */
  market: string | null;
  /**
   * True when nothing chosen or detected names a market. Screens then ask for a country
   * instead of showing one: guessing India or the United States shows the wrong events and
   * prices to everyone the guess is wrong for (owner rule, 2027-01-01).
   */
  needsCountry: boolean;
  /** What the customer explicitly chose, or `auto`. */
  choice: LocationChoice;
  /** A few cities worth offering. Named to match the endpoint, which caps it. */
  topCities: SellableCity[];
  /** A guess not yet applied, worth offering. Null once accepted, dismissed, or chosen. */
  suggestion: ResolvedLocation | null;
  /**
   * The country discovery is filtered to when no city is chosen: the one the customer chose,
   * or before any choice the phone's region. Null while a city is chosen, and while no market
   * is known (`needsCountry`).
   */
  scopeCountry: string | null;
  /** What the city button and the Account screen say: "Hyderabad", "India", "Choose country". */
  label: string;
  /** A city in a country. Both are kept, so Hyderabad never loses which market it is in. */
  setCity: (city: string, country: string | null) => void;
  /** Every city in one country ("All of India"). */
  setCountry: (country: string) => void;
  dismissSuggestion: () => void;
  /** False until storage has been read, so nothing renders a wrong city first. */
  ready: boolean;
}

const COUNTRY_LABEL: Record<string, string> = {
  IN: 'India',
  US: 'United States',
  CA: 'Canada',
  GB: 'United Kingdom',
  AE: 'United Arab Emirates',
  AU: 'Australia',
  SG: 'Singapore',
  NZ: 'New Zealand',
  DE: 'Germany',
  FR: 'France',
  IE: 'Ireland',
  MY: 'Malaysia',
  SA: 'Saudi Arabia',
  QA: 'Qatar',
};

/** A country code as people read it. */
export function countryLabel(code: string): string {
  return countryName(code, COUNTRY_LABEL[code.toUpperCase()] ?? code.toUpperCase());
}

/** Stored as `country:IN` so an older app version reads it as a harmless unknown city. */
const COUNTRY_PREFIX = 'country:';

/**
 * A city with its country: `city:IN:Hyderabad`. The bare name an older version wrote
 * ("Hyderabad") is still read, as a city whose country is not known yet.
 */
const CITY_PREFIX = 'city:';

export function parseStoredChoice(stored: string | null): LocationChoice {
  if (!stored) return { kind: 'auto' };
  if (stored === ALL_CITIES) return { kind: 'all' };
  if (stored.startsWith(COUNTRY_PREFIX)) {
    const country = stored.slice(COUNTRY_PREFIX.length).trim().toUpperCase();
    return country ? { kind: 'country', country } : { kind: 'auto' };
  }
  if (stored.startsWith(CITY_PREFIX)) {
    const rest = stored.slice(CITY_PREFIX.length);
    const sep = rest.indexOf(':');
    const country = sep > 0 ? rest.slice(0, sep).trim().toUpperCase() : '';
    const city = (sep >= 0 ? rest.slice(sep + 1) : rest).trim();
    if (!city) return { kind: 'auto' };
    return { kind: 'city', city, country: country || null };
  }
  return { kind: 'city', city: stored, country: null };
}

function storedValue(choice: LocationChoice): string | null {
  switch (choice.kind) {
    case 'all':
      return ALL_CITIES;
    case 'country':
      return `${COUNTRY_PREFIX}${choice.country}`;
    case 'city':
      return choice.country ? `${CITY_PREFIX}${choice.country}:${choice.city}` : choice.city;
    default:
      return null;
  }
}

/**
 * ONE preference for the whole app. It was per-hook state, so Home and Explore each kept
 * their own copy and a city chosen on one screen did not exist on the other. Loaded from
 * storage once, on first use.
 */
interface CityState {
  choice: LocationChoice;
  ready: boolean;
  dismissed: boolean;
  loading: boolean;
}

const initialCityState: CityState = {
  choice: { kind: 'auto' },
  ready: false,
  dismissed: false,
  loading: false,
};

const useCityStore = create<CityState>(() => ({ ...initialCityState }));

/** Tests start each case from an empty store, as a fresh app launch would. */
export function resetCityStoreForTests(): void {
  useCityStore.setState({ ...initialCityState });
}

function loadStoredCity(): void {
  const state = useCityStore.getState();
  if (state.ready || state.loading) return;
  useCityStore.setState({ loading: true });
  AsyncStorage.getItem(STORAGE_KEY)
    .then((stored) => {
      const choice = parseStoredChoice(stored);
      // A choice made while storage was still loading is newer than what was stored.
      if (choice.kind !== 'auto' && useCityStore.getState().choice.kind === 'auto') {
        useCityStore.setState({ choice });
      }
    })
    .catch(() => {
      /* an unreadable preference is not worth a crash; fall back to detection */
    })
    .finally(() => useCityStore.setState({ ready: true, loading: false }));
}

function choose(choice: LocationChoice): void {
  useCityStore.setState({ choice, dismissed: true });
  const value = storedValue(choice);
  if (value) {
    void AsyncStorage.setItem(STORAGE_KEY, value).catch(() => {
      /* honoured for this session even if it cannot be persisted */
    });
  }
}

/** A link to a web city page chose that country, as if picked in the city sheet. */
export function chooseCountryFromLink(country: string): void {
  const code = country.toUpperCase();
  const current = useCityStore.getState().choice;
  // Already scoped to that country: nothing to change (and no needless write).
  if (current.kind === 'country' && current.country === code) return;
  choose({ kind: 'country', country: code });
}

/**
 * The scope discovery uses, from a choice and the detected country.
 *
 * - A city: that city, with its own country (`cityCountry`) so a Hyderabad picked in India
 *   is never matched to another market's city of that name.
 * - A country: that country.
 * - No choice yet, or the "All cities" an older version stored: the phone's own region (from
 *   its clock, never the language), named on the city button so the filter is never
 *   invisible. When that is unknown or not a market, no market at all: the screens ask for a
 *   country. There is no every-country scope: it mixed India's and the United States' events
 *   and prices in one list.
 */
export function scopeFor(
  choice: LocationChoice,
  detectedCountry: string | null,
): {
  city: string | null;
  country: string | null;
  cityCountry: string | null;
  market: string | null;
  label: string;
} {
  const detected = discoveryMarket(detectedCountry);
  switch (choice.kind) {
    case 'city':
      return {
        city: choice.city,
        country: null,
        cityCountry: choice.country,
        market: discoveryMarket(choice.country) ?? detected,
        label: choice.city,
      };
    case 'country':
      return {
        city: null,
        country: choice.country,
        cityCountry: null,
        market: discoveryMarket(choice.country) ?? detected,
        label: countryLabel(choice.country),
      };
    default:
      return {
        city: null,
        country: detected,
        cityCountry: null,
        market: detected,
        label: detected ? countryLabel(detected) : t('mobileAccount.location.chooseCountryShort'),
      };
  }
}

export function useCityPreference(): CityPreference {
  // Re-render on a language change, so the label is read again.
  useLocale();
  const { choice, ready, dismissed } = useCityStore();
  const resolved = useResolvedLocation();

  // AsyncStorage is genuinely async on a phone, so there is a moment where the stored city
  // is unknown. `ready` exists so a screen can wait rather than render "All cities" and
  // then visibly change its mind.
  useEffect(() => {
    loadStoredCity();
  }, []);

  const setCity = useCallback((city: string, country: string | null) => {
    choose({ kind: 'city', city, country: country ? country.toUpperCase() : null });
  }, []);
  const setCountry = useCallback((country: string) => {
    choose({ kind: 'country', country: country.toUpperCase() });
  }, []);

  const guess = resolved.data ?? null;
  // The market before any choice is the phone's own region (its clock), read on the device.
  // The server's network guess only offers cities ("Near you", the suggestion bar): an IP
  // address says where a network is, not which market somebody is shopping in.
  const scope = scopeFor(choice, deviceLocale.country);

  /*
    A city stored by an older version has no country. Find it in the catalogue once and keep
    the country with it, so the sheet opens on the right market and the request names the
    city's country. Until then the city is still applied, exactly as before.
  */
  const legacyCity = choice.kind === 'city' && !choice.country ? choice.city : null;
  const lookup = useSellableCitiesAnywhere(legacyCity ?? '', ready && legacyCity !== null);
  useEffect(() => {
    if (!legacyCity || !lookup.data) return;
    // Same-named cities exist in several markets (Vancouver, London...): prefer the one in
    // the phone's own region, then the first sellable match.
    const matches = lookup.data.filter(
      (c) =>
        c.city.toLowerCase() === legacyCity.toLowerCase() &&
        discoveryMarket(c.countryCode ?? c.country),
    );
    const home = discoveryMarket(deviceLocale.country);
    const found =
      matches.find((c) => discoveryMarket(c.countryCode ?? c.country) === home) ?? matches[0];
    const current = useCityStore.getState().choice;
    if (!found || current.kind !== 'city' || current.city !== legacyCity || current.country) return;
    choose({
      kind: 'city',
      city: found.city,
      country: discoveryMarket(found.countryCode ?? found.country),
    });
  }, [legacyCity, lookup.data]);
  return {
    city: scope.city,
    cityCountry: scope.cityCountry,
    market: scope.market,
    needsCountry: scope.market === null && scope.city === null,
    choice,
    topCities: guess?.topCities ?? [],
    // Only ever a suggestion on mobile: neither the clock nor the network is precise
    // enough to silently pick a city.
    suggestion: !ready || choice.kind !== 'auto' || dismissed || !guess?.city ? null : guess,
    scopeCountry: scope.country,
    label: scope.label,
    setCity,
    setCountry,
    dismissSuggestion: () => useCityStore.setState({ dismissed: true }),
    // The scope no longer waits on the network: the stored choice and the phone's region are
    // both on the device, so a fresh install never shows one market and then another.
    ready,
  };
}
