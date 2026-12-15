import { View } from 'react-native';
import { useTheme } from '@/theme';
import { Text } from '@/ui';
import { formatMoney } from '@/services/locale';
import {
  isAllIn,
  PRICE_AT_CHECKOUT,
  seatPriceMinor,
  type SeatLayoutPriceInput,
} from '@/features/pricing/price-display';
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
  currency: string;
  /** The seat map's all-in price table (#785); absent shows face prices as before. */
  layout?: SeatLayoutPriceInput | null;
}) {
  const { scheme } = useTheme();

  const states: { state: SeatVisualState; label: string }[] = [
    { state: 'available', label: 'Available' },
    { state: 'selected', label: 'Selected' },
    { state: 'held', label: 'On hold' },
    { state: 'sold', label: 'Sold' },
  ];

  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap gap-x-4 gap-y-2" accessibilityLabel="Seat state legend">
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
        <View className="flex-row flex-wrap gap-x-4 gap-y-2" accessibilityLabel="Price zones">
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
                {c.name} - {categoryPriceLabel(c.priceMinor, currency, layout)}
                {c.ticketTypeId ? '' : ' (not on sale)'}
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
  currency: string,
  layout: SeatLayoutPriceInput | null | undefined,
): string {
  const minor = seatPriceMinor(faceMinor, layout);
  if (minor == null) return PRICE_AT_CHECKOUT;
  const inclFees = isAllIn(layout?.priceDisplayMode) && faceMinor > 0;
  return `${formatMoney(minor, currency)}${inclFees ? ' incl. fees' : ''}`;
}
