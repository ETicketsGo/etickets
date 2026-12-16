import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { AxiosError } from 'axios';
import { palette } from '@/theme';
import { Button, Card, Field, Text } from '@/ui';
import { useAuth } from '@/hooks/use-auth';
import { messageForError } from '@/services/errors';
import { formatDate } from '@/services/locale';
import { ErrorState, Skeleton } from '@/components/states';
import { useMovieReviews, useMyMovieReview, useRateMovie } from './reviews-api';
import {
  RATING_WORDS,
  REVIEW_COMMENT_MAX,
  canBeFirst,
  formatRatingAverage,
  rateState,
  ratingDistribution,
  roundedStars,
  type MyMovieReview,
  type ReviewSummary,
} from './ratings';

/**
 * The film page's "Ratings & reviews", as the website's: the average across every cinema, the
 * 5 to 1 breakdown, the recent reviews, and the place to rate (or why you cannot yet).
 *
 * It loads on its own and fails on its own: the showtimes are why somebody is here, so a
 * reviews outage is one line with a retry, never an error that takes the page.
 */
export function MovieRatings({ slug }: { slug: string }) {
  const reviews = useMovieReviews(slug);
  const { isAuthenticated } = useAuth();
  const mine = useMyMovieReview(slug);

  return (
    <View className="gap-4">
      <Text variant="d2" accessibilityRole="header">
        Ratings & reviews
      </Text>

      {reviews.isPending ? (
        <View
          className="gap-3"
          accessibilityRole="progressbar"
          accessibilityLabel="Loading ratings"
        >
          <Skeleton className="h-12 w-40" />
          <Skeleton className="h-2 w-full" />
          <Skeleton className="h-2 w-full" />
        </View>
      ) : reviews.isError ? (
        <ErrorState
          title="We could not load ratings for this film."
          message="Please try again."
          onRetry={() => void reviews.refetch()}
        />
      ) : reviews.data.count > 0 ? (
        <RatingSummaryView summary={reviews.data} />
      ) : (
        <NoRatingsYet first={canBeFirst(isAuthenticated, mine.data)} />
      )}

      <RatePanel slug={slug} mine={mine.data} loading={isAuthenticated && mine.isPending} />

      {reviews.data && reviews.data.count > 0 ? (
        <RecentReviews items={reviews.data.items} total={reviews.data.count} />
      ) : null}
    </View>
  );
}

function Stars({ value, size = 16 }: { value: number; size?: number }) {
  return (
    <View className="flex-row gap-0.5" accessibilityElementsHidden importantForAccessibility="no">
      {[1, 2, 3, 4, 5].map((n) => (
        <Ionicons
          key={n}
          name={n <= value ? 'star' : 'star-outline'}
          size={size}
          color={palette.gold}
        />
      ))}
    </View>
  );
}

function RatingSummaryView({ summary }: { summary: ReviewSummary }) {
  const buckets = ratingDistribution(summary.distribution);
  return (
    <View className="gap-4">
      <View
        className="flex-row items-end gap-4"
        accessible
        accessibilityLabel={`Rated ${formatRatingAverage(summary.average)} out of 5 by ${summary.count} ${
          summary.count === 1 ? 'person' : 'people'
        }`}
      >
        <Text variant="hero" tabular>
          {formatRatingAverage(summary.average)}
          <Text variant="figureSm" tone="muted">
            /5
          </Text>
        </Text>
        <View className="gap-1 pb-2">
          <Stars value={roundedStars(summary.average)} />
          <Text variant="meta" tone="muted" tabular>
            {summary.count} {summary.count === 1 ? 'rating' : 'ratings'}
          </Text>
        </View>
      </View>

      <View className="gap-1.5" accessibilityLabel="Rating breakdown">
        {buckets.map((b) => (
          <View
            key={b.stars}
            className="flex-row items-center gap-2"
            accessible
            accessibilityLabel={`${b.stars} ${b.stars === 1 ? 'star' : 'stars'}: ${b.count} ${
              b.count === 1 ? 'rating' : 'ratings'
            } (${b.percent}%)`}
          >
            <Text variant="meta" tone="secondary" tabular className="w-6">
              {b.stars}
            </Text>
            <View className="h-2 flex-1 overflow-hidden rounded-full bg-sunken">
              <View className="h-full rounded-full bg-ink" style={{ width: `${b.percent}%` }} />
            </View>
            <Text variant="meta" tone="muted" tabular className="w-10 text-right">
              {b.percent}%
            </Text>
          </View>
        ))}
      </View>

      <Text variant="meta" tone="muted">
        Only people who booked and watched this film can rate it, once each.
      </Text>
    </View>
  );
}

/** "Be the first" only to someone who actually can be; everyone else gets a neutral line. */
function NoRatingsYet({ first }: { first: boolean }) {
  return (
    <Card tone="sunken" className="gap-1">
      <Text variant="card">{first ? 'Be the first to rate this film' : 'No ratings yet'}</Text>
      <Text variant="ui" tone="secondary">
        {first
          ? 'Tell other people what you thought of this film.'
          : 'Ratings appear here once people who watched this film share theirs.'}
      </Text>
    </Card>
  );
}

function RecentReviews({ items, total }: { items: ReviewSummary['items']; total: number }) {
  if (items.length === 0) return null;
  return (
    <View className="gap-3">
      <Text variant="card" accessibilityRole="header">
        Recent reviews
      </Text>
      {total > items.length ? (
        <Text variant="meta" tone="muted">
          The {items.length} most recent of {total} {total === 1 ? 'rating' : 'ratings'}
        </Text>
      ) : null}
      {items.map((r) => (
        <Card key={r.id} className="gap-1.5 p-4">
          <View className="flex-row items-center justify-between gap-3">
            <Text variant="uiStrong" className="flex-1" numberOfLines={1}>
              {r.author}
            </Text>
            <Text variant="meta" tone="muted">
              {formatDate(r.createdAt)}
            </Text>
          </View>
          <View accessible accessibilityLabel={`${r.rating} out of 5 stars`}>
            <Stars value={r.rating} size={14} />
          </View>
          {r.comment ? (
            <Text variant="ui" tone="secondary">
              {r.comment}
            </Text>
          ) : null}
        </Card>
      ))}
    </View>
  );
}

/**
 * Where a viewer rates the film, or learns why they cannot yet. Three honest states before the
 * form (signed out, never booked it, booked but the show has not started), each saying what would
 * change the answer, exactly as the website's panel does.
 */
function RatePanel({
  slug,
  mine,
  loading,
}: {
  slug: string;
  mine: MyMovieReview | undefined;
  loading: boolean;
}) {
  const router = useRouter();
  const { isAuthenticated } = useAuth();

  if (loading) return <Skeleton className="h-24 w-full rounded-card" />;
  const state = rateState(isAuthenticated, mine);

  if (state.kind === 'signed-out') {
    return (
      <Card tone="sunken" className="gap-2">
        <Text variant="card">Rate this film</Text>
        <Text variant="ui" tone="secondary">
          Watched it? Sign in to rate it.
        </Text>
        <Button
          label="Sign in to rate"
          variant="secondary"
          fullWidth={false}
          onPress={() => router.push('/(auth)/login')}
        />
      </Card>
    );
  }

  if (state.kind === 'rate') {
    return <RateForm slug={slug} eventId={state.eventId} review={mine?.review ?? null} />;
  }

  return (
    <Card tone="sunken" className="gap-1">
      <Text variant="card">{mine?.review ? 'Update your rating' : 'Rate this film'}</Text>
      {mine?.review ? (
        <Text variant="ui" tone="secondary">
          You rated it {mine.review.rating} out of 5.
        </Text>
      ) : null}
      <Text variant="ui" tone="secondary">
        {state.kind === 'not-started'
          ? 'You can rate this film once your show has started.'
          : 'Ratings come only from people who booked this film here and watched it.'}
      </Text>
    </Card>
  );
}

function RateForm({
  slug,
  eventId,
  review,
}: {
  slug: string;
  eventId: string;
  review: MyMovieReview['review'];
}) {
  const rate = useRateMovie(slug);
  // Derived from the saved rating with a local override, so a rating that arrives after first
  // paint (a refetch after submitting) refills the form without an effect.
  const [ratingOverride, setRating] = useState<number | null>(null);
  const [commentOverride, setComment] = useState<string | null>(null);
  const rating = ratingOverride ?? review?.rating ?? 0;
  const comment = commentOverride ?? review?.comment ?? '';
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);

  const submit = () => {
    if (rating < 1 || rate.isPending) return;
    setNotice(null);
    rate.mutate(
      { eventId, rating, comment: comment.trim() ? comment.trim() : undefined },
      {
        onSuccess: () =>
          setNotice({
            text: review ? 'Your rating has been updated.' : 'Thanks - your rating is in.',
            ok: true,
          }),
        onError: (error) => {
          const code = error instanceof AxiosError ? error.response?.data?.code : undefined;
          setNotice({
            text:
              code === 'REVIEW_NOT_ELIGIBLE'
                ? "You can't rate this film yet."
                : messageForError(error),
            ok: false,
          });
        },
      },
    );
  };

  return (
    <Card tone="sunken" className="gap-3">
      <Text variant="card">{review ? 'Update your rating' : 'Rate this film'}</Text>
      <View className="flex-row items-center gap-3">
        <View className="flex-row gap-1" accessibilityLabel="Your rating">
          {[1, 2, 3, 4, 5].map((n) => (
            <Pressable
              key={n}
              accessibilityRole="button"
              accessibilityLabel={`${n} ${n === 1 ? 'star' : 'stars'}`}
              accessibilityState={{ selected: rating === n }}
              hitSlop={4}
              style={{
                minWidth: 40,
                minHeight: 44,
                alignItems: 'center',
                justifyContent: 'center',
              }}
              onPress={() => setRating(n)}
            >
              <Ionicons
                name={n <= rating ? 'star' : 'star-outline'}
                size={28}
                color={palette.gold}
              />
            </Pressable>
          ))}
        </View>
      </View>
      <Text variant="ui" tone="secondary" accessibilityLiveRegion="polite">
        {rating >= 1 ? RATING_WORDS[rating] : 'Choose from 1 to 5 stars.'}
      </Text>
      <Field
        label="Your review (optional)"
        placeholder="What did you think? No spoilers, please."
        value={comment}
        onChangeText={setComment}
        multiline
        minHeight={88}
        maxLength={REVIEW_COMMENT_MAX}
        hint={`${comment.length} of ${REVIEW_COMMENT_MAX} characters`}
      />
      {notice ? (
        <Text
          variant="ui"
          tone={notice.ok ? 'secondary' : 'danger'}
          accessibilityLiveRegion="polite"
        >
          {notice.text}
        </Text>
      ) : null}
      <Button
        label={review ? 'Update rating' : 'Submit rating'}
        fullWidth={false}
        disabled={rating < 1}
        loading={rate.isPending}
        onPress={submit}
      />
    </Card>
  );
}
