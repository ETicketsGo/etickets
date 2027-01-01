import { useMemo, useRef, useState } from 'react';
import { Linking, Pressable, ScrollView, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Image } from 'expo-image';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { EmptyState, ErrorState, OfflineBanner, Skeleton } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { useNow } from '@/hooks/use-now';
import { Button, Card, StageBand, StageTag, Text, haptics } from '@/ui';
import { activeLocale, useT, type TFunction } from '@/i18n';
import { palette } from '@/theme';
import { formatMoney, formatShortTime, formatTag } from '@/services/locale';
import { isAllIn, listingPriceText } from '@/features/pricing/price-display';
import { useMovie, useMovieShows } from '@/features/cinema/movie-api';
import { useCityPreference } from '@/features/location/api';
import { CountryPrompt } from '@/features/location/city-picker';
import { MovieRatings } from '@/features/cinema/movie-ratings';
import {
  hasRating,
  ratingOutOf5,
  ratingSummaryText,
  safeTrailerUrl,
  votesText,
} from '@/features/cinema/ratings';
import { ContentLabelPill } from '@/features/events/content-label';
import { EventArtworkFallback } from '@/features/events/event-artwork';
import {
  availableDates,
  groupShowsByCinema,
  isShowBookable,
  localDateKey,
  showDateKey,
  type PublicShow,
} from '@/features/cinema/movie-schema';

/**
 * A film and its showtimes, as the storefront's film page: the film on a stage band
 * (poster, certificate and language, title, runtime and genres, synopsis), then the
 * showtimes on paper, by date and cinema.
 *
 * poster -> this screen -> date -> cinema -> showtime -> seat map -> hold -> checkout.
 */
export default function MovieScreen() {
  const t = useT();
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const router = useRouter();
  const online = useOnline();

  const movieQuery = useMovie(slug ?? '');
  // The header's location, as Home and Explore apply it: a chosen city (with its country),
  // else the market. Waits for it, so the first answer is never every market's screenings.
  const location = useCityPreference();
  const showsQuery = useMovieShows(
    slug ?? '',
    {
      city: location.city,
      country: location.cityCountry ?? location.scopeCountry,
      cityCountry: location.cityCountry,
    },
    // No market known yet: the showtimes ask for a country instead of listing every market's.
    location.ready && !location.needsCountry,
  );

  const scroll = useRef<ScrollView>(null);
  const [ratingsY, setRatingsY] = useState(0);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const now = useNow(60_000);
  const todayKey = localDateKey(new Date(now).toISOString());
  const tomorrowKey = localDateKey(new Date(now + 86_400_000).toISOString());

  const shows = useMemo(() => showsQuery.data?.shows ?? [], [showsQuery.data]);
  const dates = useMemo(() => availableDates(shows), [shows]);
  // Default to the first date that has anything on, once the list arrives.
  const activeDate =
    selectedDate && dates.includes(selectedDate) ? selectedDate : (dates[0] ?? null);

  const groups = useMemo(
    () => groupShowsByCinema(shows.filter((s) => showDateKey(s) === activeDate)),
    [shows, activeDate],
  );

  const movie = movieQuery.data;
  // Organizer-entered: only ever a web page, never a `javascript:` URL.
  const trailerUrl = safeTrailerUrl(movie?.trailerUrl);

  if (movieQuery.isPending) {
    return (
      <Screen padded={false} edges={['top']} tone="stage">
        <Stack.Screen options={{ headerShown: false }} />
        <TopBar onStage />
        <View
          className="flex-row gap-4 px-4 pt-4"
          accessibilityRole="progressbar"
          accessibilityLabel={t('mobileEvents.movie.loading')}
        >
          <Skeleton className="h-[186px] w-[124px] rounded-card bg-stage-sunken" />
          <View className="flex-1 gap-3 pt-2">
            <Skeleton className="h-7 w-full bg-stage-sunken" />
            <Skeleton className="h-7 w-2/3 bg-stage-sunken" />
          </View>
        </View>
      </Screen>
    );
  }

  if (movieQuery.isError || !movie) {
    return (
      <Screen padded={false}>
        <Stack.Screen options={{ headerShown: false }} />
        <TopBar />
        <ErrorState
          title={t('mobileEvents.movie.loadErrorTitle')}
          message={
            online
              ? t('mobileEvents.movie.loadErrorMessage')
              : t('mobileEvents.common.offlineTryAgain')
          }
          onRetry={() => void movieQuery.refetch()}
        />
      </Screen>
    );
  }

  const openShow = (show: PublicShow) => {
    haptics.tap();
    // Reserved seating goes to the seat map; general admission to the event's ticket flow.
    if (show.seatingType === 'RESERVED') {
      router.push({
        pathname: '/session/[id]/seats',
        params: { id: show.sessionId, slug: show.eventSlug },
      });
    } else {
      router.push({ pathname: '/event/[slug]', params: { slug: show.eventSlug } });
    }
  };

  return (
    <Screen padded={false} edges={['top']} tone="stage">
      <Stack.Screen options={{ headerShown: false }} />
      <ScrollView ref={scroll} className="bg-paper" contentContainerClassName="pb-12">
        <StageBand className="pb-8">
          <TopBar onStage />
          {!online ? <OfflineBanner /> : null}
          <View className="flex-row gap-4 px-4 pt-2">
            <View
              style={{ width: 124, aspectRatio: 2 / 3 }}
              className="overflow-hidden rounded-card border border-stage-line-strong bg-image-fallback"
            >
              {movie.posterUrl ? (
                <Image
                  source={{ uri: movie.posterUrl }}
                  style={{ width: '100%', height: '100%' }}
                  contentFit="cover"
                  transition={180}
                  cachePolicy="memory-disk"
                  accessible={false}
                />
              ) : (
                <EventArtworkFallback
                  title={movie.title}
                  category={t('mobileEvents.movie.category')}
                />
              )}
            </View>
            <View className="flex-1 gap-2.5">
              <View className="flex-row flex-wrap gap-1.5">
                {movie.certificate ? <StageTag label={movie.certificate} /> : null}
                {movie.language ? <StageTag label={movie.language} /> : null}
              </View>
              <ContentLabelPill label={movie.contentLabel} onStage />
              {hasRating(movie.rating) ? (
                /*
                  A link to the ratings section rather than a static badge, as on the website:
                  the number invites "says who?", and the answer is further down. 1-5 stars,
                  shown out of 5, never "0/5" for a film nobody has rated.
                */
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={t('mobileEvents.rating.linkLabel', {
                    summary: ratingSummaryText(movie.rating),
                  })}
                  onPress={() =>
                    scroll.current?.scrollTo({ y: Math.max(ratingsY - 12, 0), animated: true })
                  }
                  className="flex-row items-center gap-1.5 self-start rounded-full border border-stage-line-strong px-3 py-1"
                  style={{ minHeight: 32 }}
                >
                  <Ionicons name="star" size={14} color={palette.gold} />
                  <Text variant="meta" tone="onStage" tabular>
                    <Text variant="meta" tone="onStage" className="font-semibold">
                      {ratingOutOf5(movie.rating.average)}
                    </Text>
                    {` - ${votesText(movie.rating.count)}`}
                  </Text>
                </Pressable>
              ) : null}
              <Text variant="d1" tone="onStage" accessibilityRole="header">
                {movie.title}
              </Text>
            </View>
          </View>
          <View className="flex-row flex-wrap gap-1.5 px-4 pt-4">
            <StageTag label={formatRuntime(t, movie.runtimeMinutes)} icon="time-outline" />
            {movie.genres.map((g) => (
              <StageTag key={g} label={g} />
            ))}
          </View>
          {movie.synopsis ? (
            <Text variant="body" tone="onStage2" className="px-4 pt-5">
              {movie.synopsis}
            </Text>
          ) : null}
          {trailerUrl ? (
            <View className="px-4 pt-4">
              <Button
                label={t('showtimes.movie.trailer')}
                variant="secondary"
                icon="play-outline"
                fullWidth={false}
                accessibilityHint={t('mobileEvents.movie.trailerHint')}
                onPress={() => void Linking.openURL(trailerUrl).catch(() => undefined)}
              />
            </View>
          ) : null}
          {movie.director || movie.cast.length > 0 ? (
            <View className="gap-1 px-4 pt-4">
              {movie.director ? (
                <Text variant="meta" tone="onStage3">
                  {t('mobileEvents.movie.directedBy')}{' '}
                  <Text variant="meta" tone="onStage">
                    {movie.director}
                  </Text>
                </Text>
              ) : null}
              {movie.cast.length > 0 ? (
                <Text variant="meta" tone="onStage3" numberOfLines={2}>
                  {t('mobileEvents.movie.with')}{' '}
                  <Text variant="meta" tone="onStage">
                    {movie.cast.slice(0, 4).join(', ')}
                  </Text>
                </Text>
              ) : null}
            </View>
          ) : null}
        </StageBand>

        <View className="gap-4 px-4 pt-8">
          <Text variant="d2" accessibilityRole="header">
            {t('showtimes.heading')}
          </Text>
          <Legend />

          {location.ready && location.needsCountry ? (
            <CountryPrompt preference={location} />
          ) : showsQuery.isPending ? (
            <View className="gap-3">
              <Skeleton className="h-[84px] w-full" />
              <Skeleton className="h-32 w-full rounded-card" />
            </View>
          ) : showsQuery.isError ? (
            <ErrorState
              title={t('mobileEvents.movie.showsErrorTitle')}
              message={t('mobileEvents.common.tryAgain')}
              onRetry={() => void showsQuery.refetch()}
            />
          ) : shows.length === 0 ? (
            <EmptyState
              icon="calendar-outline"
              title={t('mobileEvents.movie.noScreeningsTitle')}
              message={t('mobileEvents.movie.noScreeningsMessage', { title: movie.title })}
            />
          ) : (
            <>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerClassName="gap-2"
                accessibilityLabel={t('showtimes.dates.label')}
              >
                {dates.map((date) => (
                  <DateTile
                    key={date}
                    dateKey={date}
                    todayKey={todayKey}
                    tomorrowKey={tomorrowKey}
                    selected={date === activeDate}
                    onPress={() => setSelectedDate(date)}
                  />
                ))}
              </ScrollView>

              {groups.map((group) => (
                <Card key={group.key} className="gap-4 p-5">
                  <View className="gap-0.5">
                    <Text variant="card">{group.cinemaName}</Text>
                    <Text variant="meta" tone="muted">
                      {group.city}
                    </Text>
                  </View>
                  <View className="flex-row flex-wrap gap-2">
                    {group.shows.map((show) => (
                      <ShowtimeButton
                        key={show.sessionId}
                        show={show}
                        onPress={() => openShow(show)}
                      />
                    ))}
                  </View>
                </Card>
              ))}
              <Text variant="meta" tone="muted">
                {t('mobileEvents.movie.timeNote')}
              </Text>
            </>
          )}
        </View>

        <View className="px-4 pt-12" onLayout={(e) => setRatingsY(e.nativeEvent.layout.y)}>
          <MovieRatings slug={movie.slug} />
        </View>
      </ScrollView>
    </Screen>
  );
}

/** The storefront's showtime legend: a green dot, a gold dot, a dashed ring. */
function Legend() {
  const t = useT();
  return (
    <View className="flex-row flex-wrap items-center gap-x-5 gap-y-2">
      <View className="flex-row items-center gap-2">
        <View className="h-2.5 w-2.5 rounded-full bg-positive-dot" />
        <Text variant="ui" tone="secondary">
          {t('showtimes.legend.available')}
        </Text>
      </View>
      <View className="flex-row items-center gap-2">
        <View className="h-2.5 w-2.5 rounded-full bg-gold" />
        <Text variant="ui" tone="secondary">
          {t('showtimes.legend.fillingFast')}
        </Text>
      </View>
      <View className="flex-row items-center gap-2">
        <View className="h-2.5 w-2.5 rounded-full border border-dashed border-ink-3" />
        <Text variant="ui" tone="secondary">
          {t('showtimes.legend.soldOut')}
        </Text>
      </View>
    </View>
  );
}

function ShowtimeButton({ show, onPress }: { show: PublicShow; onPress: () => void }) {
  const t = useT();
  const bookable = isShowBookable(show);
  const soldOut = show.availability === 'SOLD_OUT';
  // Only shown when the SERVER says LIMITED. Nothing here infers urgency.
  const limited = show.availability === 'LIMITED';
  const time = formatShortTime(show.startsAt, show.cinema?.timezone ?? undefined);
  // All-in markets (#785) get "From $X incl. fees", "Free" or "See prices"; others as before.
  const fmt = (m: number) => formatMoney(m, show.currency);
  const price = isAllIn(show.priceDisplayMode)
    ? listingPriceText(show, fmt)
    : show.fromPriceMinor != null
      ? fmt(show.fromPriceMinor)
      : null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !bookable }}
      accessibilityLabel={[
        time,
        show.screen?.name,
        show.format,
        // An all-in price already reads as a phrase ("From $X incl. fees"); a plain one gets "from".
        price
          ? isAllIn(show.priceDisplayMode)
            ? price
            : t('showtimes.pill.from', { price })
          : null,
        soldOut
          ? t('mobileEvents.movie.a11ySoldOut')
          : limited
            ? t('mobileEvents.movie.a11yFillingFast')
            : t('mobileEvents.movie.a11yAvailable'),
      ]
        .filter(Boolean)
        .join(', ')}
      disabled={!bookable}
      onPress={onPress}
      style={{ minHeight: 64, minWidth: 96 }}
      className={[
        'justify-center gap-0.5 rounded-control px-3 py-2',
        soldOut
          ? 'border border-dashed border-border-strong opacity-60'
          : 'border border-ink bg-background-surface active:bg-sunken',
      ].join(' ')}
    >
      <View className="flex-row items-center gap-1.5">
        {!soldOut ? (
          <View className={`h-2 w-2 rounded-full ${limited ? 'bg-gold' : 'bg-positive-dot'}`} />
        ) : null}
        <Text variant="body" className="font-semibold" tabular>
          {time}
        </Text>
      </View>
      <Text variant="meta" tone="muted" numberOfLines={1}>
        {[show.format, show.screen?.name].filter(Boolean).join(' - ') ||
          t('mobileEvents.movie.screening')}
      </Text>
      <Text variant="meta" tone={soldOut ? 'muted' : 'secondary'} tabular>
        {soldOut ? t('common.state.soldOut') : (price ?? '')}
      </Text>
    </Pressable>
  );
}

/** "FRI / 13 / Nov", ink when selected; "Today" and "Tomorrow" where clearer. */
function DateTile({
  dateKey,
  todayKey,
  tomorrowKey,
  selected,
  onPress,
}: {
  dateKey: string;
  todayKey: string;
  tomorrowKey: string;
  selected: boolean;
  onPress: () => void;
}) {
  const t = useT();
  // English keeps the website's day-month order (en-GB); French uses fr-CA.
  const tag = activeLocale() === 'fr-CA' ? formatTag() : 'en-GB';
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  const top =
    dateKey === todayKey
      ? t('mobileEvents.movie.today')
      : dateKey === tomorrowKey
        ? t('mobileEvents.movie.tomorrow')
        : date.toLocaleDateString(tag, { weekday: 'short' });
  const monthName = date.toLocaleDateString(tag, { month: 'short' });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={date.toLocaleDateString(tag, {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
      })}
      onPress={() => {
        haptics.select();
        onPress();
      }}
      style={{ width: 68, minHeight: 84 }}
      className={`items-center justify-center rounded-control border ${
        selected ? 'border-ink bg-ink' : 'border-border-strong bg-background-surface'
      }`}
    >
      <Text variant="eyebrow" tone={selected ? 'onAccent' : 'secondary'}>
        {top}
      </Text>
      <Text variant="figureSm" tone={selected ? 'onAccent' : 'primary'}>
        {String(day)}
      </Text>
      <Text variant="meta" tone={selected ? 'onAccent' : 'secondary'}>
        {monthName}
      </Text>
    </Pressable>
  );
}

/** 138 -> "2h 18m". Whole hours drop the minutes. */
function formatRuntime(t: TFunction, minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return t('showtimes.movie.minutesOnly', { minutes: rest });
  return rest === 0
    ? t('showtimes.movie.hoursOnly', { hours })
    : t('showtimes.movie.hoursMinutes', { hours, minutes: rest });
}
