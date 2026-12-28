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
 * Every city with something on sale, most events first; `q` narrows by name. The sheet
 * offers these as well as the nearby ones, because the nearby list is scoped to the country
 * the server resolved: a customer in the United States could not otherwise choose Bengaluru.
 */
export function useSellableCities(q: string, enabled: boolean) {
  const term = q.trim();
  return useQuery({
    queryKey: [...locationKeys.all, 'cities', term] as const,
    queryFn: () =>
      getParsed(
        '/public/location/cities',
        z.array(sellableCitySchema.extend({ countryCode: z.string().nullish() })),
        term ? { q: term } : undefined,
      ),
    enabled,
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
  | { kind: 'all' }
  | { kind: 'country'; country: string }
  | { kind: 'city'; city: string };

export interface CityPreference {
  /** The city to filter by, or null when the scope is a country or everywhere. */
  city: string | null;
  /** What the customer explicitly chose, or `auto`. */
  choice: LocationChoice;
  /** A few cities worth offering. Named to match the endpoint, which caps it. */
  topCities: SellableCity[];
  /** A guess not yet applied, worth offering. Null once accepted, dismissed, or chosen. */
  suggestion: ResolvedLocation | null;
  /**
   * The country discovery is filtered to when no city is chosen: the one the customer chose,
   * or before any choice the detected one. Null means every country.
   */
  scopeCountry: string | null;
  /** What the city button and the Account screen say: "Hyderabad", "India", "All cities". */
  label: string;
  setCity: (city: string | null) => void;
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

export function parseStoredChoice(stored: string | null): LocationChoice {
  if (!stored) return { kind: 'auto' };
  if (stored === ALL_CITIES) return { kind: 'all' };
  if (stored.startsWith(COUNTRY_PREFIX)) {
    const country = stored.slice(COUNTRY_PREFIX.length).trim().toUpperCase();
    return country ? { kind: 'country', country } : { kind: 'auto' };
  }
  return { kind: 'city', city: stored };
}

function storedValue(choice: LocationChoice): string | null {
  switch (choice.kind) {
    case 'all':
      return ALL_CITIES;
    case 'country':
      return `${COUNTRY_PREFIX}${choice.country}`;
    case 'city':
      return choice.city;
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
 * - A city: that city.
 * - A country: that country.
 * - "All cities": every country. It was once narrowed to the detected country, and a phone
 *   detected as US showed "All cities" over an empty page while Hyderabad had events.
 * - No choice yet: the detected country (from the clock, never the language), named on the
 *   city button so the filter is never invisible. Nothing detected: every country.
 */
export function scopeFor(
  choice: LocationChoice,
  detectedCountry: string | null,
): { city: string | null; country: string | null; label: string } {
  switch (choice.kind) {
    case 'city':
      return { city: choice.city, country: null, label: choice.city };
    case 'country':
      return { city: null, country: choice.country, label: countryLabel(choice.country) };
    case 'all':
      return { city: null, country: null, label: t('common.nav.allCities') };
    default:
      return detectedCountry
        ? { city: null, country: detectedCountry, label: countryLabel(detectedCountry) }
        : { city: null, country: null, label: t('common.nav.allCities') };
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

  const setCity = useCallback((next: string | null) => {
    choose(next === null ? { kind: 'all' } : { kind: 'city', city: next });
  }, []);
  const setCountry = useCallback((country: string) => {
    choose({ kind: 'country', country: country.toUpperCase() });
  }, []);

  const guess = resolved.data ?? null;
  const scope = scopeFor(choice, guess?.scopeCountry ?? null);
  /*
    With no choice yet the scope depends on the server's guess, so wait for it (or for it to
    fail, which means everywhere). Otherwise a fresh install showed every country's events
    and "All cities" for a moment, then switched to "India".
  */
  const settled = choice.kind !== 'auto' || !resolved.isPending;
  return {
    city: scope.city,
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
    ready: ready && settled,
  };
}
