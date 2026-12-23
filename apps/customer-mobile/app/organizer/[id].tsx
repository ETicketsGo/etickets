import { Linking, ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { useT } from '@/i18n';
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
import { AppUpdatesSwitch } from '@/features/following/app-updates-switch';
import { followerCountText, liveEventsText, socialLinks } from '@/features/organizers/schema';

/**
 * An organizer's public page, as the website's: who they are (name, verified, since when, how
 * many live events, followers), what they say about themselves, how to reach them, and the
 * events they have on.
 */
export default function OrganizerScreen() {
  const t = useT();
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
          title={t('mobileAccount.organizer.unavailable')}
          message={t('mobileAccount.organizer.unavailableHint')}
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
          accessibilityLabel={t('mobileAccount.organizer.loading')}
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
            title={t('mobileAccount.organizer.unavailable')}
            message={t('mobileAccount.organizer.unavailableHint')}
          />
        ) : (
          <ErrorState
            title={t('mobileAccount.organizer.loadError')}
            message={
              online ? t('mobileAccount.common.tryAgain') : t('mobileEvents.common.offlineTryAgain')
            }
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
                accessibilityLabel={t('mobileAccount.organizer.logo', { name: org.name })}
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
                    accessibilityLabel={t('storefront.event.organizerVerified')}
                  >
                    <Ionicons name="checkmark-circle" size={17} color={palette.positive} />
                    <Text variant="meta" tone="secondary">
                      {t('storefront.following.verified')}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text variant="meta" tone="secondary">
                {org.memberSince
                  ? t('mobileAccount.organizer.since', {
                      date: formatDate(org.memberSince),
                      events: liveEventsText(org.eventCount),
                    })
                  : liveEventsText(org.eventCount)}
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

        <View className="px-4">
          <AppUpdatesSwitch organizationId={org.id} organizationName={org.name} />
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
                  accessibilityHint={t('mobileAccount.organizer.opensBrowser')}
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
            {t('mobileAccount.organizer.eventsBy', { name: org.name })}
          </Text>
          {org.events.length > 0 ? (
            <View>
              {org.events.map((e) => (
                <EventRow key={e.id} event={e} />
              ))}
            </View>
          ) : (
            <Card tone="sunken" className="gap-1">
              <Text variant="card">{t('mobileAccount.organizer.noLive')}</Text>
              <Text variant="ui" tone="secondary">
                {t('mobileAccount.organizer.noLiveHint')}
              </Text>
            </Card>
          )}
        </View>
      </ScrollView>
    </Screen>
  );
}
