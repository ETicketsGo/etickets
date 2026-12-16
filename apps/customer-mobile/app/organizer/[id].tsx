import { Linking, ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { EmptyState, ErrorState, OfflineBanner, Skeleton } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { palette } from '@/theme';
import { Button, Card, Text } from '@/ui';
import { env } from '@/services/env';
import { formatDate } from '@/services/locale';
import { ORGANIZER_ID } from '@/services/deep-links';
import { isEventUnavailable } from '@/services/errors';
import { apiAssetUrl } from '@/features/events/event-image';
import { EventRow } from '@/features/discovery/event-card';
import { useOrganizer } from '@/features/organizers/api';
import { FollowButton } from '@/features/following/follow-button';
import { followerCountText, liveEventsText, socialLinks } from '@/features/organizers/schema';

/**
 * An organizer's public page, as the website's: who they are (name, verified, since when, how
 * many live events, followers), what they say about themselves, how to reach them, and the
 * events they have on.
 */
export default function OrganizerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const online = useOnline();
  const validId = ORGANIZER_ID.test(id ?? '');
  const { data: org, isPending, isError, error, refetch } = useOrganizer(id ?? '');

  // A disabled query stays "pending" forever: a malformed id is "not available", not a skeleton.
  if (!validId) {
    return (
      <Screen padded={false}>
        <Stack.Screen options={{ headerShown: false }} />
        <TopBar />
        <EmptyState
          icon="people-outline"
          title="This organizer is not available"
          message="They may no longer be listed."
        />
      </Screen>
    );
  }

  if (isPending && !isError) {
    return (
      <Screen padded={false} edges={['top']}>
        <Stack.Screen options={{ headerShown: false }} />
        <TopBar />
        <View
          className="gap-4 px-4 pt-2"
          accessibilityRole="progressbar"
          accessibilityLabel="Loading organizer"
        >
          <Skeleton className="h-32 w-full rounded-card" />
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </View>
      </Screen>
    );
  }

  if (isError || !org) {
    const gone = isEventUnavailable(error);
    return (
      <Screen padded={false}>
        <Stack.Screen options={{ headerShown: false }} />
        <TopBar />
        {gone ? (
          <EmptyState
            icon="people-outline"
            title="This organizer is not available"
            message="They may no longer be listed."
          />
        ) : (
          <ErrorState
            title="We could not load this organizer"
            message={online ? 'Please try again.' : 'You are offline. Reconnect and try again.'}
            onRetry={() => void refetch()}
          />
        )}
      </Screen>
    );
  }

  const cover = apiAssetUrl(org.coverImageUrl, env.apiUrl);
  const logo = apiAssetUrl(org.logoUrl, env.apiUrl);
  const links = socialLinks(org);
  const hasAbout =
    !!org.description || links.length > 0 || !!org.contactEmail || !!org.contactPhone;

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar />
      {!online ? <OfflineBanner /> : null}
      <ScrollView contentContainerClassName="gap-8 pb-12" showsVerticalScrollIndicator={false}>
        <View className="gap-4">
          {cover ? (
            <View className="px-4">
              <View
                style={{ aspectRatio: 3 }}
                className="overflow-hidden rounded-card bg-image-fallback"
              >
                <Image
                  source={{ uri: cover }}
                  style={{ width: '100%', height: '100%' }}
                  contentFit="cover"
                  accessible={false}
                />
              </View>
            </View>
          ) : null}
          <View className="flex-row items-center gap-4 px-4">
            {logo ? (
              <Image
                source={{ uri: logo }}
                style={{ width: 72, height: 72, borderRadius: 36 }}
                contentFit="cover"
                accessibilityLabel={`${org.name} logo`}
              />
            ) : (
              <View
                style={{ width: 72, height: 72, borderRadius: 36 }}
                className="items-center justify-center bg-ink"
              >
                <Text variant="d3" tone="onAccent">
                  {org.name.charAt(0)}
                </Text>
              </View>
            )}
            <View className="flex-1 gap-1">
              <View className="flex-row flex-wrap items-center gap-1.5">
                <Text variant="d2" accessibilityRole="header">
                  {org.name}
                </Text>
                {org.verified ? (
                  <View
                    className="flex-row items-center gap-1"
                    accessible
                    accessibilityLabel="Verified organizer"
                  >
                    <Ionicons name="checkmark-circle" size={17} color={palette.positive} />
                    <Text variant="meta" tone="secondary">
                      Verified
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text variant="meta" tone="secondary">
                {org.memberSince ? `Organizer since ${formatDate(org.memberSince)} - ` : ''}
                {liveEventsText(org.eventCount)}
              </Text>
              {typeof org.followerCount === 'number' ? (
                <Text variant="meta" tone="secondary">
                  {followerCountText(org.followerCount)}
                </Text>
              ) : null}
              <View className="pt-1.5">
                <FollowButton
                  organizationId={org.id}
                  organizationName={org.name}
                  source="ORGANIZER_PAGE"
                />
              </View>
            </View>
          </View>
        </View>

        {hasAbout ? (
          <View className="gap-3 px-4">
            {org.description ? (
              <Text variant="body" tone="secondary">
                {org.description}
              </Text>
            ) : null}
            <View className="flex-row flex-wrap gap-2">
              {links.map((l) => (
                <Button
                  key={l.label}
                  label={l.label}
                  variant="secondary"
                  size="sm"
                  fullWidth={false}
                  icon="open-outline"
                  accessibilityHint="Opens in your browser"
                  onPress={() => void Linking.openURL(l.href).catch(() => undefined)}
                />
              ))}
              {org.contactEmail ? (
                <Button
                  label={org.contactEmail}
                  variant="secondary"
                  size="sm"
                  fullWidth={false}
                  icon="mail-outline"
                  onPress={() =>
                    void Linking.openURL(`mailto:${org.contactEmail}`).catch(() => undefined)
                  }
                />
              ) : null}
            </View>
            {org.contactPhone ? (
              <Text variant="ui" tone="secondary">
                {org.contactPhone}
              </Text>
            ) : null}
          </View>
        ) : null}

        <View className="gap-2 px-4">
          <Text variant="d3" accessibilityRole="header">
            Events by {org.name}
          </Text>
          {org.events.length > 0 ? (
            <View>
              {org.events.map((e) => (
                <EventRow key={e.id} event={e} />
              ))}
            </View>
          ) : (
            <Card tone="sunken" className="gap-1">
              <Text variant="card">No live events right now</Text>
              <Text variant="ui" tone="secondary">
                Check back soon for new events from this organizer.
              </Text>
            </Card>
          )}
        </View>
      </ScrollView>
    </Screen>
  );
}
