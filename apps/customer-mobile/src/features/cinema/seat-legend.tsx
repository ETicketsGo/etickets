import { View } from 'react-native';
import { useTheme } from '@/theme';
import { formatMoney } from '@/services/locale';
import { Text } from '@/ui';
import {
  isAllIn,
  priceAtCheckoutText,
  seatPriceMinor,
  type SeatLayoutPriceInput,
} from '@/features/pricing/price-display';
import { t, useT } from '@/i18n';
import { seatStyle } from './seat-colors';
import type { SeatCategory, SeatVisualState } from './schema';

/**
 * Legend for seat states and price zones.
 *
 * Not optional decoration: nothing else on the screen explains that amber means someone
 * else is midway through buying that seat, and a user who does not know that reads it as
 * a fault.
 */
export function SeatLegend({
  categories,
  currency,
  layout,
}: {
  categories: SeatCategory[];
  currency: string | null;
  /** The seat map's all-in price table (#785); absent shows face prices as before. */
  layout?: SeatLayoutPriceInput | null;
}) {
  const { scheme } = useTheme();
  const t = useT();

  const states: { state: SeatVisualState; label: string }[] = [
    { state: 'available', label: t('showtimes.legend.available') },
    { state: 'selected', label: t('mobileEvents.seat.legend.selected') },
    { state: 'held', label: t('mobileEvents.seat.legend.held') },
    { state: 'sold', label: t('mobileEvents.seat.legend.sold') },
  ];

  return (
    <View className="gap-3">
      <View
        className="flex-row flex-wrap gap-x-4 gap-y-2"
        accessibilityLabel={t('mobileEvents.seat.legend.stateLabel')}
      >
        {states.map(({ state, label }) => {
          const style = seatStyle(state, scheme);
          return (
            <View key={state} className="flex-row items-center gap-1.5">
              <View
                style={{
                  width: 14,
                  height: 14,
                  borderRadius: 3,
                  backgroundColor: style.fill,
                  borderColor: style.border,
                  borderWidth: state === 'selected' ? 2 : 1,
                  opacity: style.opacity,
                }}
              />
              <Text variant="meta" tone="onStage2">
                {label}
              </Text>
            </View>
          );
        })}
      </View>

      {categories.length > 0 ? (
        <View
          className="flex-row flex-wrap gap-x-4 gap-y-2"
          accessibilityLabel={t('mobileEvents.seat.legend.priceZones')}
        >
          {categories.map((c) => (
            <View key={c.id} className="flex-row items-center gap-1.5">
              <View
                style={{
                  width: 14,
                  height: 14,
                  borderRadius: 7,
                  // The server supplies a zone colour; fall back to a neutral dot rather
                  // than inventing one, so a missing colour is visibly missing.
                  backgroundColor: c.colorHex ?? '#ADA497',
                }}
              />
              <Text variant="meta" tone="onStage2">
                {t(
                  c.ticketTypeId
                    ? 'mobileEvents.seat.legend.zone'
                    : 'mobileEvents.seat.legend.zoneNotOnSale',
                  { name: c.name, price: categoryPriceLabel(c.priceMinor, currency, layout) },
                )}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** A category's price: all-in where the market shows it, and never a number we do not have. */
export function categoryPriceLabel(
  faceMinor: number,
  currency: string | null,
  layout: SeatLayoutPriceInput | null | undefined,
): string {
  const minor = seatPriceMinor(faceMinor, layout);
  if (minor == null) return priceAtCheckoutText();
  const inclFees = isAllIn(layout?.priceDisplayMode) && faceMinor > 0;
  const price = formatMoney(minor, currency);
  return inclFees ? t('mobileEvents.price.inclFees', { price }) : price;
}
