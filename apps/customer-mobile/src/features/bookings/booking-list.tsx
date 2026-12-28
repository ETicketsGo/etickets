import { useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, View } from 'react-native';
import { useRouter } from 'expo-router';
import { EmptyState, ErrorState, Skeleton } from '@/components/states';
import { Badge, Button, Chip, Text, haptics } from '@/ui';
import { useTheme } from '@/theme';
import { useT } from '@/i18n';
import { useNow } from '@/hooks/use-now';
import { formatEventWhen, formatMoney, formatShortTime, dateParts } from '@/services/locale';
import { useBookings } from './api';
import { useOfflineTickets } from './use-offline-tickets';
import { OfflineWallet } from './offline-wallet';
import {
  bookingStatusLabel,
  bookingTone,
  cancelledShow,
  isLiveBooking,
  type Booking,
} from './schema';
import { receivedGroups, showHasEnded, type ReceivedGroup } from './transfer';
import type { CachedTicket } from '@/services/ticket-cache';

type Filter = 'upcoming' | 'past';

/**
 * The customer's bookings, split into what is still to come and what has been.
 *
 * The split is by SESSION time, not by booking status: a confirmed booking for last
 * month and a confirmed booking for tomorrow are the same status but the user is
 * looking for exactly one of them, and it is always the upcoming one.
 *
 * With one exception, added after seeing it on a real device: a booking whose hold lapsed
 * or was cancelled is never "upcoming", whatever its session date says. See isLiveBooking.
 */
export function BookingList() {
  const t = useT();
  const router = useRouter();
  const { colors } = useTheme();
  const [filter, setFilter] = useState<Filter>('upcoming');
  const {
    data,
    isPending,
    isError,
    isPaused,
    refetch,
    isRefetching,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useBookings();
  const saved = useOfflineTickets();

  // A minute's granularity is ample for an upcoming/past split, and keeps this list
  // from re-partitioning once a second while the user scrolls it.
  const now = useNow(60_000);

  const { upcoming, past } = useMemo(() => {
    const all = data?.pages.flatMap((p) => p.data) ?? [];
    return {
      upcoming: all
        .filter(
          (b) => new Date(b.eventSession.startsAt).getTime() >= now && isLiveBooking(b.status),
        )
        .sort(
          (a, b) =>
            new Date(a.eventSession.startsAt).getTime() -
            new Date(b.eventSession.startsAt).getTime(),
        ),
      // Most recent first — the thing someone wants a receipt for is the last one.
      // The exact complement of `upcoming`, deliberately: a dead hold for a future date
      // is excluded from Upcoming, and if Past also filtered on time alone it would fall
      // out of both tabs and be unreachable.
      past: all
        .filter(
          (b) => !(new Date(b.eventSession.startsAt).getTime() >= now && isLiveBooking(b.status)),
        )
        .sort(
          (a, b) =>
            new Date(b.eventSession.startsAt).getTime() -
            new Date(a.eventSession.startsAt).getTime(),
        ),
    };
  }, [data, now]);

  /**
   * Offline with nothing fetched yet is NOT a loading state, and showing skeletons for it
   * is a lie that never resolves.
   *
   * TanStack Query's default networkMode pauses a query while the device is offline, so it
   * sits at `status: 'pending'` with `fetchStatus: 'paused'` indefinitely — it is not
   * waiting on a slow server, it is waiting on a network that is not coming back until the
   * user does something. Observed on a device in aeroplane mode after a cold start: three
   * skeleton cards, forever, with no way to tell whether the app was working.
   *
   * The check is on `isPaused` rather than a general offline flag, so a genuinely slow
   * request still gets skeletons.
   */
  // No signal and nothing fetched, or the fetch failed: show what is saved on the phone.
  if ((isPending && isPaused) || isError) {
    if (saved.tickets.length > 0) {
      return (
        <OfflineWallet tickets={saved.tickets} syncedAt={saved.syncedAt} stale={saved.stale} />
      );
    }
  }

  if (isPending && isPaused) {
    return (
      <ErrorState
        title={t('mobileBooking.list.offlineTitle')}
        message={t('mobileBooking.list.offlineBody')}
        onRetry={() => void refetch()}
      />
    );
  }

  if (isPending) {
    return (
      <View className="gap-3 px-4 pt-3">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-[104px] w-full rounded-card" />
        ))}
      </View>
    );
  }

  if (isError) {
    return (
      <ErrorState
        title={t('mobileBooking.list.errorTitle')}
        message={t('mobileBooking.list.errorBody')}
        onRetry={() => void refetch()}
      />
    );
  }

  const shown = filter === 'upcoming' ? upcoming : past;
  // Tickets given to this person from somebody else's booking (an accepted transfer).
  const received = receivedGroups(
    saved.tickets,
    new Set((data?.pages ?? []).flatMap((p) => p.data.map((b) => b.id))),
    !hasNextPage,
  ).filter((g) => (filter === 'upcoming') !== showHasEnded(g.startsAt, now));

  return (
    <FlatList
      data={shown}
      keyExtractor={(b) => b.id}
      renderItem={({ item }) => <BookingCard booking={item} />}
      contentContainerClassName="pb-8"
      refreshControl={
        <RefreshControl
          refreshing={isRefetching}
          onRefresh={() => void refetch()}
          tintColor={colors.textMuted}
        />
      }
      ListFooterComponent={
        hasNextPage ? (
          <View className="px-4 pt-2">
            <Button
              label={t('mobileBooking.list.loadOlder')}
              variant="secondary"
              loading={isFetchingNextPage}
              onPress={() => void fetchNextPage()}
            />
          </View>
        ) : null
      }
      ListHeaderComponent={
        <View>
          <View className="flex-row gap-2 px-4 pb-4 pt-1">
            <Chip
              label={
                upcoming.length
                  ? t('mobileBooking.list.upcomingN', { count: upcoming.length })
                  : t('mobileBooking.list.upcoming')
              }
              selected={filter === 'upcoming'}
              onPress={() => setFilter('upcoming')}
            />
            <Chip
              label={
                past.length
                  ? t('mobileBooking.list.pastN', { count: past.length })
                  : t('mobileBooking.list.past')
              }
              selected={filter === 'past'}
              onPress={() => setFilter('past')}
            />
          </View>
          {received.length > 0 ? (
            <View className="pb-2">
              <Text variant="eyebrow" tone="muted" className="px-4 pb-2">
                {t('mobileBooking.list.received')}
              </Text>
              {received.map((g) => (
                <ReceivedCard key={g.bookingId} group={g} />
              ))}
            </View>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        received.length > 0 ? null : (
          <View className="pt-14">
            {filter === 'upcoming' ? (
              <EmptyState
                icon="ticket-outline"
                title={t('mobileBooking.list.emptyUpcoming')}
                message={t('mobileBooking.list.emptyUpcomingBody')}
                action={
                  <Button
                    label={t('common.nav.browseEvents')}
                    fullWidth={false}
                    onPress={() => router.push('/(tabs)')}
                  />
                }
              />
            ) : (
              <EmptyState
                icon="time-outline"
                title={t('common.state.empty')}
                message={t('mobileBooking.list.emptyPastBody')}
              />
            )}
          </View>
        )
      }
    />
  );
}

/**
 * One booking, as a ticket stub: a date tile at the left (the storefront's date tiles), then
 * the title, time and venue, the reference, and a status pill.
 */
function BookingCard({ booking }: { booking: Booking }) {
  const t = useT();
  const router = useRouter();
  // A cancelled show leaves the booking CONFIRMED until the refund: the row says so instead.
  const cancelled = cancelledShow(booking);
  const tone = cancelled ? 'error' : bookingTone(booking.status);
  const statusLabel = cancelled ? cancelled.title : bookingStatusLabel(booking.status);
  /*
    Issued tickets, which an unpaid hold does not have yet: the row said "0 tickets -
    Rs 1,440.24 - Waiting for payment" for a hold of three (QA, 2026-12-05). The list carries
    no order lines, so with nothing issued the row leaves the count out; the booking screen
    counts what was ordered.
  */
  const count = booking._count.tickets;
  const countLabel = count > 0 ? t('mobileBooking.list.ticketCount', { count }) : null;
  const total = formatMoney(booking.totalMinor, booking.currency);
  const tz = booking.timeZone ?? undefined;
  const when = formatEventWhen(booking.eventSession.startsAt, tz);
  const { weekday, day, month } = dateParts(booking.eventSession.startsAt, tz);
  const live = isLiveBooking(booking.status);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        booking.event.title,
        when,
        countLabel,
        total,
        statusLabel,
        booking.reference
          ? t('mobileBooking.list.reference', { reference: booking.reference })
          : null,
      ]
        .filter(Boolean)
        .join('. ')}
      accessibilityHint={t('mobileBooking.list.openHint')}
      onPress={() => {
        haptics.tap();
        router.push({ pathname: '/booking/[id]', params: { id: booking.id } });
      }}
      className="mx-4 mb-3 flex-row overflow-hidden rounded-card border border-border bg-background-surface active:bg-sunken"
    >
      <View
        style={{ width: 76 }}
        className={`items-center justify-center gap-0.5 border-r border-dashed border-border-strong py-4 ${
          live ? 'bg-ink' : 'bg-sunken'
        }`}
      >
        <Text variant="eyebrow" tone={live ? 'goldOnStage' : 'muted'}>
          {month ?? ''}
        </Text>
        <Text variant="figure" tone={live ? 'onStage' : 'secondary'}>
          {day ?? ''}
        </Text>
        <Text variant="meta" tone={live ? 'onStage2' : 'muted'}>
          {weekday ?? ''}
        </Text>
      </View>
      <View className="flex-1 gap-1 p-4">
        <Text variant="card" numberOfLines={2}>
          {booking.event.title}
        </Text>
        <Text variant="meta" tone="secondary" numberOfLines={1}>
          {formatShortTime(booking.eventSession.startsAt, tz)}
          {' - '}
          {countLabel ? `${countLabel} - ` : ''}
          {total}
        </Text>
        <View className="mt-1 flex-row items-center justify-between gap-2">
          {booking.reference ? (
            <Text variant="meta" tone="muted" numberOfLines={1} className="flex-1">
              {booking.reference}
            </Text>
          ) : (
            <View className="flex-1" />
          )}
          <Badge label={statusLabel} tone={tone} />
        </View>
      </View>
    </Pressable>
  );
}

/** Tickets somebody transferred to this person: their event, when, and how many. */
function ReceivedCard({ group }: { group: ReceivedGroup<CachedTicket> }) {
  const t = useT();
  const router = useRouter();
  const tz = group.timezone ?? undefined;
  const count = group.tickets.length;
  const countLabel = t('mobileBooking.list.ticketCount', { count });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${group.title}. ${formatEventWhen(group.startsAt, tz)}. ${countLabel}. ${t('mobileBooking.list.received')}`}
      accessibilityHint={t('mobileBooking.list.openTickets')}
      onPress={() => {
        haptics.tap();
        router.push({ pathname: '/booking/[id]', params: { id: group.bookingId } });
      }}
      className="mx-4 mb-3 gap-1 rounded-card border border-border bg-background-surface p-4 active:bg-sunken"
    >
      <Text variant="card" numberOfLines={2}>
        {group.title}
      </Text>
      <Text variant="meta" tone="secondary" numberOfLines={1}>
        {formatEventWhen(group.startsAt, tz)}
        {' - '}
        {countLabel}
      </Text>
    </Pressable>
  );
}
