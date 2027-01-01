import { View } from 'react-native';
import { Button, Text } from '@/ui';
import { useT } from '@/i18n';
import { useSellableCities, type CityPreference } from './api';

/**
 * Under an empty page that is narrowed to a city or a country: where events ARE on sale in
 * the same market, and one tap to see the whole country. "Try another city" alone left people
 * stuck on an empty screen with no idea that Hyderabad had events. Other countries are one tap
 * away in the city sheet's country switch; this never mixes markets.
 */
export function ElsewhereAction({ preference }: { preference: CityPreference }) {
  const t = useT();
  const narrowed = preference.city !== null || preference.scopeCountry !== null;
  const cities = useSellableCities('', preference.market, narrowed);
  if (!narrowed) return null;

  const elsewhere = (cities.data ?? [])
    .filter((c) => c.city.toLowerCase() !== preference.city?.toLowerCase())
    .slice(0, 3);
  // Already the whole country with nothing in it: there is nowhere wider in this market.
  const wholeCountry = preference.city === null;
  return (
    <View className="mt-4 items-center gap-3">
      {elsewhere.length > 0 ? (
        <Text variant="ui" tone="muted" className="text-center">
          {t('mobileAccount.location.onSaleIn', {
            cities: elsewhere.map((c) => c.city).join(', '),
          })}
        </Text>
      ) : null}
      {wholeCountry || !preference.market ? null : (
        <Button
          label={t('mobileAccount.location.seeAll')}
          variant="secondary"
          onPress={() => preference.market && preference.setCountry(preference.market)}
        />
      )}
    </View>
  );
}
