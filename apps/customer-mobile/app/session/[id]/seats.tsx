import { useCallback, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { BookingBar } from '@/components/booking-bar';
import { EmptyState, ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { useT, type TFunction } from '@/i18n';
import { Badge, Button, Chip, IconButton, Text, haptics } from '@/ui';
import { formatDate, formatMoney } from '@/services/locale';
import { messageForError } from '@/services/errors';
import { useEvent } from '@/features/events/api';
import { useQuote } from '@/features/checkout/api';
import { bookingBarTotal, seatPriceMinor } from '@/features/pricing/price-display';
import {
  endedBrowseText,
  endedMessage,
  endedTitleText,
  isEventEnded,
} from '@/features/events/event-status';
import {
  cinemaKeys,
  fetchSeatLayout,
  findSeatConflicts,
  maxSelectableSeats,
  useSeatLayout,
} from '@/features/cinema/api';
import { SeatMapView } from '@/features/cinema/seat-map-view';
import { SeatListView } from '@/features/cinema/seat-list-view';
import { SeatLegend } from '@/features/cinema/seat-legend';
import {
  seatVisualState,
  type Seat,
  type SeatMap,
  type SeatRow,
  type SeatSection,
  type VenueOverview,
} from '@/features/cinema/schema';
import {
  applySeatTap,
  MAX_SEATS_PER_BOOKING,
  bookingItemsFromSelection,
  describeSection,
  rememberSeats,
  seatDisplayName,
  ticketCountApplies,
  sectionPickable,
  sectionsOfSelection,
  selectionDisplayTotal,
  selectionNames,
  type KnownSeat,
} from '@/features/cinema/selection';

/**
 * Reserved-seat selection for one show: a cinema screening, or a seated event in a theatre,
 * arena or stadium.
 *
 * A cinema or a small room comes back whole and goes straight to its seats. A SECTIONED venue
 * comes back as an overview of blocks: the buyer chooses an area, picks seats in it, and can
 * open another area to add more, keeping what they already chose, as on the website.
 *
 * The rule this screen is built around: the SERVER owns seat state. Selection here is purely
 * local intent. Nothing is held until POST /bookings succeeds at checkout, and every block the
 * selection is in is read again immediately before that.
 */
export default function SeatSelectionScreen() {
  const t = useT();
  const { id: sessionId } = useLocalSearchParams<{ id: string }>();
  const { slug } = useLocalSearchParams<{ slug?: string }>();
  const router = useRouter();
  const online = useOnline();
  const queryClient = useQueryClient();

  // Which block of a large venue is open; null is "the venue" (and a cinema, always).
  const [sectionId, setSectionId] = useState<string | null>(null);
  const [selectedSeatIds, setSelectedSeatIds] = useState<string[]>([]);
  // The ticket count the buyer chose (null = pick seat by seat), as the website's number row.
  const [quantity, setQuantity] = useState<number | null>(null);
  const [mode, setMode] = useState<'map' | 'list'>('map');
  const [checking, setChecking] = useState(false);

  const { data: event } = useEvent(slug ?? '');
  const session = event?.sessions.find((s) => s.id === sessionId);
  // A shared or saved seats link to an event that is over: say so, and offer no seats.
  const eventEnded = !!event && isEventEnded(event);

  const layoutQ = useSeatLayout(sessionId ?? '', sectionId);
  // The overview, kept beside an open block so the buyer can move to another area.
  const overviewQ = useSeatLayout(sessionId ?? '', null);
  const overview: VenueOverview | null =
    overviewQ.data?.view === 'overview' ? overviewQ.data : null;
  // The seats on screen: never the placeholder of a different block while the next one loads.
  const map: SeatMap | null =
    layoutQ.data?.view === 'seats' && !layoutQ.isPlaceholderData ? layoutQ.data : null;
  const choosingArea = sectionId === null && layoutQ.data?.view === 'overview';

  /*
    Remember every seat seen, so seats chosen in one block survive opening another. Updated
    while rendering when a new map arrives (React's "adjust state when a prop changes"), so the
    basket never renders a frame without the seats just loaded.
  */
  const [seen, setSeen] = useState<{ map: SeatMap | null; known: Map<string, KnownSeat> }>(() => ({
    map: null,
    known: new Map(),
  }));
  if (map && seen.map !== map) {
    setSeen({ map, known: rememberSeats(seen.known, map, sectionId) });
  }
  const known = seen.known;

  // The seat map carries prices but no currency; the session's ticket types do.
  // Never assumed: without it formatMoney prints a dash, not a rupee price.
  const currency = session?.ticketTypes[0]?.currency ?? null;
  const maxSeats = useMemo(
    () =>
      maxSelectableSeats(
        (session?.ticketTypes ?? [])
          .filter((tt) => tt.inventoryKind !== 'ZONE')
          .map((tt) => tt.maxPerOrder),
      ),
    [session],
  );
  const categories = useMemo(() => map?.categories ?? overview?.categories ?? [], [map, overview]);
  const priceLayout = map ?? overview;

  // The per-seat sum: only a stand-in while the server's quote loads, or if it fails.
  const fallbackTotalMinor = useMemo(
    () => selectionDisplayTotal(selectedSeatIds, known, categories, priceLayout),
    [selectedSeatIds, known, categories, priceLayout],
  );
  /*
    The real total, priced by the server for exactly the lines the booking will send, as the
    website's show page does. Per-order fees are charged once, so N x the one-seat all-in price
    is not what the buyer pays. staleTime 0: a price from a minute ago must not show as current.
  */
  const quoteItems = useMemo(
    () => bookingItemsFromSelection(selectedSeatIds, known, categories),
    [selectedSeatIds, known, categories],
  );
  const quote = useQuote(sessionId, event?.isFree ? [] : quoteItems, null, { staleTime: 0 });
  const bar = bookingBarTotal({
    quotedTotalMinor: quote.data && !quote.isFetching ? quote.data.fees.totalMinor : null,
    fallbackTotalMinor,
    mode: priceLayout?.priceDisplayMode,
  });
  const totalMinor = bar.minor;
  const selectedNames = useMemo(
    () => selectionNames(selectedSeatIds, known),
    [selectedSeatIds, known],
  );

  const toggleSeat = useCallback(
    (seat: Seat, row: SeatRow, section: SeatSection) => {
      setSelectedSeatIds((current) => {
        const result = applySeatTap({
          selected: current,
          row: row.seats,
          seatId: seat.id,
          soldWhole: section.soldWhole,
          quantity,
          max: maxSeats,
        });
        if (result.limitReached) {
          haptics.warning();
          Alert.alert(
            t('mobileEvents.seat.limitTitle'),
            t('mobileEvents.seat.limitMessage', { max: maxSeats }),
          );
          return current;
        }
        haptics.select();
        return result.selected;
      });
    },
    [maxSeats, quantity, t],
  );

  const chooseQuantity = (count: number | null) => {
    haptics.select();
    setQuantity(count);
    // Fewer tickets than seats already chosen: keep the first ones, in the order chosen.
    if (count !== null) setSelectedSeatIds((prev) => prev.slice(0, count));
  };

  /** Tapping a seat you cannot have should say why, not do nothing. */
  const explainBlocked = useCallback(
    (seat: Seat, row: SeatRow, section: SeatSection) => {
      const category = map?.categories.find((c) => c.id === seat.categoryId);
      const state = seatVisualState(seat, category, false);
      haptics.warning();
      Alert.alert(
        t('mobileEvents.seat.list.seat', { name: seatDisplayName(section, row, seat) }),
        state === 'held'
          ? t('mobileEvents.seat.blocked.held')
          : state === 'sold'
            ? t('mobileEvents.seat.blocked.sold')
            : section.soldWhole
              ? t('mobileEvents.seat.blocked.partTaken')
              : t('mobileEvents.seat.blocked.notOnSale'),
      );
    },
    [map, t],
  );

  const chooseSection = (id: string | null) => {
    haptics.select();
    setSectionId(id);
  };

  /**
   * Read every block the selection is in again, and verify the seats, before checkout.
   *
   * Without this the buyer learns their seat went five minutes ago from a refused booking that
   * names nothing. With it they get "B7 is now sold" and the dead seats removed.
   */
  const onContinue = async () => {
    if (selectedSeatIds.length === 0 || !sessionId) return;
    setChecking(true);
    try {
      const fresh = await Promise.all(
        sectionsOfSelection(selectedSeatIds, known).map((sid) =>
          queryClient.fetchQuery({
            queryKey: cinemaKeys.seats(sessionId, sid),
            queryFn: () => fetchSeatLayout(sessionId, sid),
            staleTime: 0,
          }),
        ),
      );
      const freshMaps = fresh.filter((r): r is SeatMap => r.view === 'seats');
      if (freshMaps.length === 0) throw new Error(t('mobileEvents.seat.recheckFailed'));
      const combined: SeatMap = {
        ...freshMaps[0],
        sections: freshMaps.flatMap((m) => m.sections),
      };

      const conflicts = findSeatConflicts(combined, selectedSeatIds);
      if (conflicts.length > 0) {
        const lost = new Set(conflicts.map((c) => c.seatId));
        setSelectedSeatIds((current) => current.filter((id) => !lost.has(id)));
        haptics.error();
        Alert.alert(
          t(
            conflicts.length === 1
              ? 'mobileEvents.seat.conflictTitleOne'
              : 'mobileEvents.seat.conflictTitleMany',
          ),
          t(
            conflicts.length === 1
              ? 'mobileEvents.seat.conflictMessageOne'
              : 'mobileEvents.seat.conflictMessageMany',
            { list: conflicts.map((c) => describeConflict(t, c.status, c.name)).join('. ') },
          ),
        );
        return;
      }

      const items = bookingItemsFromSelection(selectedSeatIds, known, combined.categories);
      if (items.length === 0) throw new Error(t('mobileEvents.seat.cannotBook'));

      router.push({
        pathname: '/checkout',
        params: {
          sessionId,
          slug: slug ?? '',
          items: JSON.stringify(items),
          seatNames: selectedNames.join(', '),
        },
      });
    } catch (err) {
      Alert.alert(t('mobileEvents.seat.continueFailed'), messageForError(err));
    } finally {
      setChecking(false);
    }
  };

  const loadingSeats = !choosingArea && !map;

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar
        title={event ? event.title : t('storefront.event.seatedHeading')}
        right={
          eventEnded || !map ? undefined : (
            <IconButton
              icon={mode === 'map' ? 'list-outline' : 'grid-outline'}
              tone="outlined"
              size={20}
              accessibilityLabel={
                mode === 'map'
                  ? t('mobileEvents.seat.switchToList')
                  : t('mobileEvents.seat.switchToMap')
              }
              onPress={() => setMode((m) => (m === 'map' ? 'list' : 'map'))}
            />
          )
        }
      />
      {!online ? <OfflineBanner /> : null}

      {eventEnded && event ? (
        <EmptyState
          icon="calendar-outline"
          title={endedTitleText()}
          message={endedMessage(event.endedAt, (v) => formatDate(v, event.timeZone ?? undefined))}
          action={
            <Button
              label={endedBrowseText()}
              fullWidth={false}
              onPress={() => router.push('/(tabs)')}
            />
          }
        />
      ) : layoutQ.isError && loadingSeats ? (
        <ErrorState
          title={t('mobileEvents.seat.loadErrorTitle')}
          message={
            online ? t('mobileEvents.common.tryAgain') : t('mobileEvents.seat.offlineMessage')
          }
          onRetry={() => void layoutQ.refetch()}
        />
      ) : loadingSeats ? (
        <LoadingState label={t('mobileEvents.seat.loading')} />
      ) : (
        <>
          <ScrollView contentContainerClassName="gap-4 px-4 pb-6 pt-1">
            {choosingArea && overview ? (
              <AreaList
                overview={overview}
                currency={currency}
                selectedCount={selectedSeatIds.length}
                onChoose={(id) => chooseSection(id)}
              />
            ) : map ? (
              <>
                <View className="gap-1">
                  <Text variant="d2" accessibilityRole="header">
                    {sectionId && map.sections[0]
                      ? map.sections[0].name
                      : t('storefront.event.seatedHeading')}
                  </Text>
                  <View className="flex-row items-center justify-between">
                    <Text variant="ui" tone="muted">
                      {t('mobileEvents.seat.upTo', { max: maxSeats })}
                    </Text>
                    {layoutQ.isRefetching ? (
                      <Badge label={t('mobileEvents.seat.refreshing')} tone="neutral" />
                    ) : null}
                  </View>
                </View>

                {ticketCountApplies(map.sections) ? (
                  <TicketCount value={quantity} max={maxSeats} onChange={chooseQuantity} />
                ) : null}

                {mode === 'map' ? (
                  <View className="gap-4 overflow-hidden rounded-card bg-stage px-1 pb-5 pt-2">
                    <SeatMapView
                      map={map}
                      selectedSeatIds={selectedSeatIds}
                      onToggleSeat={toggleSeat}
                      onSeatBlocked={explainBlocked}
                    />
                    <View className="px-3">
                      <SeatLegend categories={map.categories} currency={currency} layout={map} />
                    </View>
                  </View>
                ) : (
                  <SeatListView
                    map={map}
                    selectedSeatIds={selectedSeatIds}
                    onToggleSeat={toggleSeat}
                    currency={currency}
                  />
                )}

                <View className="flex-row flex-wrap gap-3">
                  {overview ? (
                    <Button
                      label={t('mobileEvents.seat.changeArea', { count: overview.sections.length })}
                      variant="secondary"
                      icon="map-outline"
                      fullWidth={false}
                      onPress={() => chooseSection(null)}
                    />
                  ) : null}
                  <Button
                    label={t('mobileEvents.seat.refresh')}
                    variant="secondary"
                    icon="refresh"
                    fullWidth={false}
                    onPress={() => void layoutQ.refetch()}
                  />
                </View>
              </>
            ) : null}
          </ScrollView>

          <BookingBar>
            <View className="flex-row items-center gap-4" accessibilityLiveRegion="polite">
              <View className="flex-1">
                <Text variant="meta" tone="muted" numberOfLines={2}>
                  {selectedSeatIds.length === 0
                    ? t('mobileEvents.seat.noneSelected')
                    : t(
                        event?.isFree
                          ? 'mobileEvents.seat.selectedFree'
                          : 'mobileEvents.seat.selectedWithNote',
                        { names: selectedNames.join(', '), note: bar.note },
                      )}
                </Text>
                <Text variant="figureSm">
                  {selectedSeatIds.length > 0 && totalMinor != null
                    ? formatMoney(totalMinor, currency)
                    : '-'}
                </Text>
              </View>
              <Button
                label={t('mobileEvents.event.continue')}
                size="lg"
                fullWidth={false}
                disabled={selectedSeatIds.length === 0 || !online}
                loading={checking}
                onPress={() => void onContinue()}
              />
            </View>
          </BookingBar>
        </>
      )}
    </Screen>
  );
}

/**
 * "How many tickets?": a row of numbers above the map, the website's TicketCount. Choose one and
 * a tap on a seat picks that many side by side; choose it again to go back to one by one.
 */
function TicketCount({
  value,
  max,
  onChange,
}: {
  value: number | null;
  max: number;
  onChange: (count: number | null) => void;
}) {
  const t = useT();
  return (
    <View className="gap-2">
      <Text variant="eyebrow" tone="secondary">
        {t('mobileEvents.seat.howMany')}
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-2"
      >
        {Array.from({ length: Math.min(max, MAX_SEATS_PER_BOOKING) }, (_, i) => i + 1).map((n) => (
          <Chip
            key={n}
            label={String(n)}
            selected={value === n}
            onPress={() => onChange(value === n ? null : n)}
          />
        ))}
      </ScrollView>
      <Text variant="meta" tone="muted" accessibilityLiveRegion="polite">
        {value === null
          ? t('mobileEvents.seat.tapToAdd')
          : value === 1
            ? t('mobileEvents.seat.tapOne')
            : t('mobileEvents.seat.tapMany', { count: value })}
      </Text>
    </View>
  );
}

/**
 * "Choose your area": the blocks of a large venue as a list, the website's phone view of its
 * venue map. A standing zone is listed for context and is bought by quantity on the event page;
 * a sold-out or closed block cannot be opened.
 */
function AreaList({
  overview,
  currency,
  selectedCount,
  onChoose,
}: {
  overview: VenueOverview;
  currency: string | null;
  selectedCount: number;
  onChoose: (sectionId: string) => void;
}) {
  const t = useT();
  // A face price as this market shows it (all-in in the US), or null when there is no figure.
  const formatPrice = (faceMinor: number): string | null => {
    const minor = seatPriceMinor(faceMinor, overview);
    return minor == null ? null : formatMoney(minor, currency);
  };

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text variant="d2" accessibilityRole="header">
          {t('mobileEvents.seat.area.title')}
        </Text>
        <Text variant="ui" tone="secondary">
          {selectedCount > 0
            ? t('mobileEvents.seat.area.another')
            : t('mobileEvents.seat.area.where')}
        </Text>
      </View>
      <View className="overflow-hidden rounded-card border border-border bg-background-surface">
        {overview.sections.map((section, i) => {
          const pickable = sectionPickable(section);
          const line = describeSection(section, formatPrice);
          return (
            <Pressable
              key={section.id}
              accessibilityRole="button"
              accessibilityState={{ disabled: !pickable }}
              accessibilityLabel={line}
              accessibilityHint={pickable ? t('mobileEvents.seat.area.hint') : undefined}
              disabled={!pickable}
              onPress={() => onChoose(section.id)}
              className={`flex-row items-center gap-3 px-4 py-3 active:bg-sunken ${
                i > 0 ? 'border-t border-border' : ''
              }`}
            >
              <View
                style={{
                  width: 14,
                  height: 14,
                  borderRadius: 7,
                  backgroundColor: pickable ? (section.colorHex ?? '#ADA497') : '#D6D0C4',
                }}
              />
              <View className="flex-1 gap-0.5">
                <Text variant="uiStrong" tone={pickable ? 'primary' : 'muted'}>
                  {section.kind === 'ZONE'
                    ? t('mobileEvents.seat.area.standing', { name: section.name })
                    : section.name}
                </Text>
                <Text variant="meta" tone="muted">
                  {line.length > section.name.length ? line.slice(section.name.length + 2) : ''}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/**
 * Plain wording for why a seat was lost between selecting it and continuing. Falls
 * through to a neutral phrase so an unrecognised server state still reads sensibly.
 */
function describeConflict(t: TFunction, status: string, name: string): string {
  switch (status) {
    case 'SOLD':
      return t('mobileEvents.seat.conflict.sold', { name });
    case 'HELD':
      return t('mobileEvents.seat.conflict.held', { name });
    case 'REMOVED':
      return t('mobileEvents.seat.conflict.removed', { name });
    default:
      return t('mobileEvents.seat.conflict.unavailable', { name });
  }
}
