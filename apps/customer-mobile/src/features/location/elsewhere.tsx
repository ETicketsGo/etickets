import { View } from 'react-native';
import { Button, Text } from '@/ui';
import { useT } from '@/i18n';
import { useSellableCities, type CityPreference } from './api';

/**
 * Under an empty page that is narrowed to a city or a country: where events ARE on sale,
 * and one tap to see them all. "Try another city" alone left people stuck on an empty
 * screen with no idea that Hyderabad had events.
 */
export function ElsewhereAction({ preference }: { preference: CityPreference }) {
  const t = useT();
  const narrowed = preference.city !== null || preference.scopeCountry !== null;
  const cities = useSellableCities('', narrowed);
  if (!narrowed) return null;

  const elsewhere = (cities.data ?? []).filter((c) => c.city !== preference.city).slice(0, 3);
  return (
    <View className="mt-4 items-center gap-3">
      {elsewhere.length > 0 ? (
        <Text variant="ui" tone="muted" className="text-center">
          {t('mobileAccount.location.onSaleIn', {
            cities: elsewhere.map((c) => c.city).join(', '),
          })}
        </Text>
      ) : null}
      <Button
        label={t('mobileAccount.location.seeAll')}
        variant="secondary"
        onPress={() => preference.setCity(null)}
      />
    </View>
  );
}
