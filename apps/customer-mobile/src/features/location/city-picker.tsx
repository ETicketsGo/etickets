import { useState } from 'react';
import { Modal, Pressable, ScrollView, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Chip, Field, Text } from '@/ui';
import { useDebounced } from '@/hooks/use-debounced';
import { useTheme } from '@/theme';
import { useT } from '@/i18n';
import {
  DISCOVERY_COUNTRIES,
  cityInMarket,
  discoveryMarket,
  countryLabel,
  useSellableCities,
  type CityPreference,
} from './api';

/**
 * The city control and the sheet behind it.
 *
 * A chip in the header rather than a filter tucked into a search screen, for the same
 * reason as on the web: a customer who does not notice they are filtered to Delhi reports
 * the Mumbai show as missing. Whatever is applied has to be readable from the screen they
 * are already on.
 */
export function CityChip({
  preference,
  className = '',
}: {
  preference: CityPreference;
  className?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { colors } = useTheme();
  // "Hyderabad", "India" (chosen, or detected before any choice) or "All cities".
  const { label } = preference;

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('mobileAccount.location.chipLabel', { label })}
        onPress={() => setOpen(true)}
        // The storefront's city button: an outlined pill, always visible in the top bar.
        style={{ minHeight: 44 }}
        className={`flex-row items-center gap-1.5 rounded-full border border-border-strong bg-paper px-3.5 active:bg-sunken ${className}`}
      >
        <Ionicons name="location-outline" size={17} color={colors.text} />
        <Text variant="ui" className="font-semibold" numberOfLines={1} style={{ maxWidth: 150 }}>
          {label}
        </Text>
      </Pressable>

      <Modal
        visible={open}
        animationType="slide"
        // Full screen, and padded for the status bar below: with target SDK 35+ Android
        // draws every window edge to edge, so a modal's title sat under the clock.
        statusBarTranslucent
        onRequestClose={() => setOpen(false)}
      >
        {open ? <CitySheet preference={preference} onClose={() => setOpen(false)} /> : null}
      </Modal>
    </>
  );
}

/**
 * The storefront's city sheet: a country switch, search, then the cities of THAT country with
 * something on sale, led by "All of <country>".
 *
 * One country at a time. It listed every country's cities in one list, so Hyderabad sat
 * beside Boise; a customer chooses a market first and a city in it. The switch is a manual
 * choice that works from anywhere in the world: it opens on the market already applied
 * (chosen, else detected), never forces it.
 */
function CitySheet({ preference, onClose }: { preference: CityPreference; onClose: () => void }) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const { city, cityCountry, scopeCountry, market, topCities, setCity, setCountry } = preference;
  // Null when no market is known yet: the sheet then asks for a country before any city.
  const [country, setSheetCountry] = useState<string | null>(market);
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query, 250);
  const all = useSellableCities(debounced, country, true);

  const choose = (next: string) => {
    setCity(next, country);
    onClose();
  };
  const chooseCountry = () => {
    if (!country) return;
    setCountry(country);
    onClose();
  };

  const searching = debounced.trim().length > 0;
  // "Near you" is the server's guess for the detected country: shown only under that country.
  const nearby = searching || !country ? [] : topCities.filter((c) => cityInMarket(c, country));
  const nearbyKeys = new Set(nearby.map((c) => c.city.toLowerCase()));
  const list = country ? (all.data ?? []).filter((c) => cityInMarket(c, country)) : [];
  const rest = list.filter((c) => !nearbyKeys.has(c.city.toLowerCase()));
  const name = country ? countryLabel(country) : '';
  // A city is ticked only in its own country: Hyderabad (IN) is not ticked under Canada.
  const cityHere = (c: string) =>
    city !== null && city.toLowerCase() === c.toLowerCase() && (cityCountry ?? market) === country;

  return (
    <View className="flex-1 bg-paper" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center justify-between px-4 pb-2 pt-3">
        <Text variant="d2" accessibilityRole="header">
          {t('mobileAccount.location.chooseCity')}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('common.action.close')}
          onPress={onClose}
          hitSlop={12}
          style={{ minHeight: 44, minWidth: 44 }}
          className="items-center justify-center rounded-full border border-border-strong"
        >
          <Ionicons name="close" size={22} color={colors.text} />
        </Pressable>
      </View>

      <ScrollView
        horizontal
        style={{ flexGrow: 0, flexShrink: 0 }}
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-2 px-4 pb-3"
        accessibilityRole="tablist"
      >
        {DISCOVERY_COUNTRIES.map((code) => (
          <Chip
            key={code}
            label={countryLabel(code)}
            selected={country === code}
            onPress={() => setSheetCountry(code)}
          />
        ))}
      </ScrollView>

      {!country ? (
        <Text variant="ui" tone="muted" className="px-4 py-6">
          {t('mobileAccount.location.chooseCountryHint')}
        </Text>
      ) : null}

      {country ? (
        <View className="px-4 pb-3">
          <Field
            label={t('mobileAccount.location.searchCities')}
            placeholder={t('mobileAccount.location.cityName')}
            icon="search"
            value={query}
            onChangeText={setQuery}
            autoCorrect={false}
            returnKeyType="search"
          />
        </View>
      ) : null}

      <ScrollView
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {!searching && country ? (
          <CityRow
            label={
              /^united /i.test(name)
                ? t('mobileAccount.location.allOfTheCountry', { country: name })
                : t('mobileAccount.location.allOfCountry', { country: name })
            }
            icon="flag-outline"
            trailing={
              all.isSuccess
                ? t('mobileAccount.location.eventCount', {
                    count: list.reduce((n, c) => n + c.eventCount, 0),
                  })
                : undefined
            }
            selected={city === null && scopeCountry === country}
            onPress={chooseCountry}
          />
        ) : null}

        {nearby.length > 0 ? (
          <View>
            <Text variant="eyebrow" tone="muted" className="px-4 pb-1 pt-5">
              {t('mobileAccount.location.nearYou')}
            </Text>
            {nearby.map((c) => (
              <CityRow
                key={`near-${c.city}`}
                label={c.city}
                // The count is the honest reason to pick one city over another.
                trailing={t('mobileAccount.location.eventCount', { count: c.eventCount })}
                selected={cityHere(c.city)}
                onPress={() => choose(c.city)}
              />
            ))}
          </View>
        ) : null}

        {rest.length > 0 ? (
          <View>
            <Text variant="eyebrow" tone="muted" className="px-4 pb-1 pt-5">
              {name}
            </Text>
            {rest.map((c) => (
              <CityRow
                key={c.city}
                label={c.city}
                trailing={t('mobileAccount.location.eventCount', { count: c.eventCount })}
                selected={cityHere(c.city)}
                onPress={() => choose(c.city)}
              />
            ))}
          </View>
        ) : null}

        {country && all.isSuccess && rest.length === 0 && nearby.length === 0 ? (
          <Text variant="ui" tone="muted" className="px-4 py-6">
            {searching
              ? t('mobileAccount.location.noMatch', { query: debounced.trim() })
              : t('mobileAccount.location.noCities')}
          </Text>
        ) : null}
        {all.isError ? (
          <Text variant="ui" tone="muted" className="px-4 py-6">
            {t('mobileAccount.location.loadError')}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

/**
 * Shown in place of a market's events when no market is known: nothing chosen, and the
 * phone's region is not one discovery covers. Asks, rather than guessing India or the United
 * States (owner rule, 2027-01-01). One tap applies that whole country; the city button then
 * narrows it as usual.
 */
export function CountryPrompt({ preference }: { preference: CityPreference }) {
  const t = useT();
  return (
    <View className="gap-3 px-4 pt-10" accessibilityRole="summary">
      <Text variant="d2" accessibilityRole="header">
        {t('mobileAccount.location.chooseCountry')}
      </Text>
      <Text variant="body" tone="muted">
        {t('mobileAccount.location.chooseCountryHint')}
      </Text>
      <View className="flex-row flex-wrap gap-2 pt-2">
        {DISCOVERY_COUNTRIES.map((code) => (
          <Chip
            key={code}
            label={countryLabel(code)}
            selected={false}
            onPress={() => preference.setCountry(code)}
          />
        ))}
      </View>
    </View>
  );
}

function CityRow({
  label,
  trailing,
  icon,
  selected,
  onPress,
}: {
  label: string;
  trailing?: string;
  icon?: keyof typeof Ionicons.glyphMap;
  selected: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={trailing ? `${label}, ${trailing}` : label}
      onPress={onPress}
      style={{ minHeight: 52 }}
      className="flex-row items-center gap-3 border-b border-border px-4 active:bg-sunken"
    >
      {icon ? <Ionicons name={icon} size={19} color={colors.textMuted} /> : null}
      <Text variant="body" className={`flex-1 ${selected ? 'font-semibold' : ''}`}>
        {label}
      </Text>
      {trailing ? (
        <Text variant="meta" tone="muted">
          {trailing}
        </Text>
      ) : null}
      {selected ? <Ionicons name="checkmark" size={19} color={colors.text} /> : null}
    </Pressable>
  );
}

/**
 * The "looks like you're in X" bar.
 *
 * Offers both answers. A prompt that only offers "yes" is a prompt people learn to
 * dismiss, and the guess behind this one — a device region or an IP — is wrong often
 * enough that accepting it has to be a choice.
 */
export function CitySuggestionBar({ preference }: { preference: CityPreference }) {
  const { suggestion, setCity, dismissSuggestion } = preference;
  const t = useT();
  const { colors } = useTheme();
  const suggested = suggestion?.city;
  if (!suggestion || !suggested) return null;

  return (
    <View
      accessibilityRole="alert"
      className="flex-row items-center gap-3 border-b border-border bg-background-surface px-5 py-3"
    >
      <Ionicons name="location-outline" size={18} color={colors.textMuted} />
      <Text variant="footnote" className="flex-1">
        {t('mobileAccount.location.nearSuggestion', { city: suggested })}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          setCity(
            suggested,
            discoveryMarket(suggestion.country) ?? discoveryMarket(suggestion.scopeCountry),
          )
        }
        hitSlop={8}
      >
        <Text variant="footnote" className="font-semibold" style={{ color: colors.primary }}>
          {t('mobileAccount.location.showIt')}
        </Text>
      </Pressable>
      <Pressable accessibilityRole="button" onPress={dismissSuggestion} hitSlop={8}>
        <Text variant="footnote" tone="muted">
          {t('mobileAccount.common.notNow')}
        </Text>
      </Pressable>
    </View>
  );
}
