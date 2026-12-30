import { useMemo, useState, type ReactNode } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { useT } from '@/i18n';
import { Chip, ListRow, Text } from '@/ui';
import { categoryPriceLabel } from './seat-legend';
import { seatStateLabel } from './seat-colors';
import { seatVisualState, type Seat, type SeatMap, type SeatRow, type SeatSection } from './schema';
import { isGap, seatDisplayName, seatPickable, wholeUnitName } from './selection';

/**
 * The seat map as a list, row by row.
 *
 * This is the accessible equivalent of the graphical map, not a lesser fallback. A
 * pinch-to-zoom grid of 80 unlabelled squares is close to unusable with a screen reader
 * — the spatial arrangement that makes it work for a sighted user carries no meaning
 * when read linearly, and the tap targets are below the reliable minimum when zoomed out.
 *
 * It is offered to everyone via a visible toggle rather than being hidden behind a
 * screen-reader check: it is genuinely faster for "I want any two seats together in the
 * back row", and it works with a keyboard and with switch control.
 */
export function SeatListView({
  map,
  selectedSeatIds,
  onToggleSeat,
  currency,
}: {
  map: SeatMap;
  selectedSeatIds: string[];
  onToggleSeat: (seat: Seat, row: SeatRow, section: SeatSection) => void;
  currency: string | null;
}) {
  const t = useT();
  const selected = useMemo(() => new Set(selectedSeatIds), [selectedSeatIds]);
  const categoryById = useMemo(
    () => new Map(map.categories.map((c) => [c.id, c])),
    [map.categories],
  );
  const [onlyAvailable, setOnlyAvailable] = useState(true);

  const rows = useMemo(
    () =>
      map.sections.flatMap((section) =>
        section.rows.map((row) => {
          const real = row.seats.filter((s) => !isGap(s));
          const seats = onlyAvailable
            ? real.filter(
                (s) =>
                  selected.has(s.id) ||
                  seatPickable(s, row, section.soldWhole, categoryById.get(s.categoryId)),
              )
            : real;
          return { section, row, sectionName: section.name, label: row.label, seats };
        }),
      ),
    [map.sections, onlyAvailable, categoryById, selected],
  );

  const visibleRows = rows.filter((r) => r.seats.length > 0);

  return (
    <View className="gap-3">
      <View className="flex-row gap-2">
        <Chip
          label={t('mobileEvents.seat.list.availableOnly')}
          selected={onlyAvailable}
          onPress={() => setOnlyAvailable(true)}
        />
        <Chip
          label={t('mobileEvents.seat.list.allSeats')}
          selected={!onlyAvailable}
          onPress={() => setOnlyAvailable(false)}
        />
      </View>

      {visibleRows.length === 0 ? (
        <Text variant="subhead" tone="muted">
          {t('mobileEvents.seat.list.none')}
        </Text>
      ) : (
        // iOS: no inner scroller — nestedScrollEnabled is Android-only, so on iOS an inner
        // list captures the drag and the page feels stuck. Android keeps its capped,
        // independently scrolling list.
        <SeatRowsContainer>
          {visibleRows.map((row) => (
            <View key={`${row.sectionName}-${row.label}`} className="mb-3 gap-1">
              <Text variant="footnote" tone="muted" accessibilityRole="header">
                {t(
                  map.sections.length > 1
                    ? 'mobileEvents.seat.list.headerInSection'
                    : 'mobileEvents.seat.list.header',
                  {
                    row: row.section.soldWhole
                      ? t('mobileEvents.seat.list.soldTogether', {
                          unit: wholeUnitName(row.section.arrangement, row.label),
                        })
                      : t('mobileEvents.seat.list.row', { label: row.label }),
                    section: row.sectionName,
                    count: row.seats.length,
                  },
                )}
              </Text>
              <View className="overflow-hidden rounded-card border border-border bg-background-surface">
                {row.seats.map((seat) => {
                  const category = categoryById.get(seat.categoryId);
                  const isSelected = selected.has(seat.id);
                  const selectable = seatPickable(seat, row.row, row.section.soldWhole, category);
                  const state =
                    isSelected || selectable || seat.status !== 'AVAILABLE'
                      ? seatVisualState(seat, category, isSelected)
                      : 'unavailable';
                  const name = seatDisplayName(row.section, row.row, seat);

                  return (
                    <ListRow
                      key={seat.id}
                      label={t('mobileEvents.seat.list.seat', { name })}
                      value={
                        selectable || isSelected
                          ? t(
                              isSelected
                                ? 'mobileEvents.seat.list.valueSelected'
                                : 'mobileEvents.seat.list.value',
                              {
                                category: category?.name ?? '',
                                price: categoryPriceLabel(category?.priceMinor ?? 0, currency, map),
                              },
                            )
                          : seatStateLabel(state)
                      }
                      showChevron={false}
                      // Only selectable seats get a press handler; the rest are read-only
                      // rows, which is what makes them announce as text rather than as
                      // buttons that do nothing.
                      onPress={
                        selectable || isSelected
                          ? () => onToggleSeat(seat, row.row, row.section)
                          : undefined
                      }
                      accessibilityHint={
                        selectable || isSelected
                          ? isSelected
                            ? t('mobileEvents.seat.list.hintDeselect')
                            : t('mobileEvents.seat.list.hintSelect')
                          : undefined
                      }
                    />
                  );
                })}
              </View>
            </View>
          ))}
        </SeatRowsContainer>
      )}
    </View>
  );
}

function SeatRowsContainer({ children }: { children: ReactNode }) {
  if (Platform.OS === 'android') {
    return (
      <ScrollView className="max-h-[420px]" nestedScrollEnabled>
        {children}
      </ScrollView>
    );
  }
  return <View>{children}</View>;
}
