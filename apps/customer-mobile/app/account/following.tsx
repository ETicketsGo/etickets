import { useState } from 'react';
import { FlatList, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { AuthGate } from '@/components/auth-gate';
import { EmptyState, ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { Button, Card, Text } from '@/ui';
import { FollowPreferencesPanel } from '@/features/following/follow-preferences';
import { useT } from '@/i18n';
import { palette } from '@/theme';
import {
  fetchFollowing,
  followedSince,
  followingKeys,
  unfollowOrganizer,
  type FollowedOrganizer,
} from '@/features/following/following';

/**
 * The organizers this person follows, from the API (the website's Following page). A guest is
 * asked to sign in: the list belongs to an account.
 */
export default function FollowingScreen() {
  const t = useT();
  const online = useOnline();
  return (
    <Screen padded={false} edges={['top']}>
      <TopBar title={t('storefront.following.heading')} />
      {!online ? <OfflineBanner /> : null}
      <AuthGate
        title={t('storefront.following.signInTitle')}
        message={t('storefront.following.signInDescription')}
      >
        <FollowingList />
      </AuthGate>
    </Screen>
  );
}

function FollowingList() {
  const t = useT();
  const list = useQuery({ queryKey: followingKeys.list, queryFn: fetchFollowing });
  if (list.isPending) return <LoadingState label={t('mobileAccount.following.loading')} />;
  if (list.isError) {
    return (
      <ErrorState
        title={t('mobileAccount.following.loadError')}
        message={t('mobileAccount.common.tryAgain')}
        onRetry={() => void list.refetch()}
      />
    );
  }
  if (list.data.items.length === 0) {
    return (
      <EmptyState
        title={t('storefront.following.emptyTitle')}
        message={t('storefront.following.emptyHint')}
      />
    );
  }
  return (
    <FlatList
      data={list.data.items}
      keyExtractor={(i) => i.organization.id}
      contentContainerClassName="gap-3 px-4 pb-12"
      ListHeaderComponent={
        <View className="pb-2 pt-1">
          <Text variant="d1" accessibilityRole="header">
            {t('storefront.following.heading')}
          </Text>
          <Text variant="ui" tone="secondary" className="mt-2">
            {t('storefront.following.lead')}
          </Text>
        </View>
      }
      renderItem={({ item }) => <FollowedCard item={item} />}
    />
  );
}

function FollowedCard({ item }: { item: FollowedOrganizer }) {
  const t = useT();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const org = item.organization;

  const unfollow = useMutation({
    mutationFn: () => unfollowOrganizer(org.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: followingKeys.list });
      void qc.invalidateQueries({ queryKey: followingKeys.status(org.id) });
    },
    onError: () => setError(t('storefront.following.saveError')),
  });
  return (
    <Card className="gap-3">
      <View className="flex-row items-center gap-3">
        <View className="h-11 w-11 items-center justify-center rounded-full bg-ink">
          <Text variant="uiStrong" tone="onAccent">
            {org.name.charAt(0)}
          </Text>
        </View>
        <View className="flex-1">
          <View className="flex-row items-center gap-1.5">
            <Text variant="card" numberOfLines={1} className="flex-shrink">
              {org.name}
            </Text>
            {org.verified ? (
              <Ionicons
                name="checkmark-circle"
                size={16}
                color={palette.positive}
                accessibilityLabel={t('storefront.following.verified')}
              />
            ) : null}
          </View>
          <Text variant="meta" tone="secondary">
            {followedSince(org.memberSince, org.eventCount)}
          </Text>
        </View>
      </View>
      <View className="flex-row gap-3">
        <Button
          label={t('storefront.following.choose')}
          variant="secondary"
          size="sm"
          fullWidth={false}
          icon={open ? 'chevron-up' : 'chevron-down'}
          onPress={() => setOpen((v) => !v)}
          accessibilityState={{ expanded: open }}
        />
        <Button
          label={t('storefront.following.unfollow')}
          variant="secondary"
          size="sm"
          fullWidth={false}
          loading={unfollow.isPending}
          accessibilityLabel={t('storefront.following.unfollowLabel', { name: org.name })}
          onPress={() => unfollow.mutate()}
        />
      </View>
      {open ? (
        <FollowPreferencesPanel
          organizationId={org.id}
          organizationName={org.name}
          initial={item.preferences}
        />
      ) : null}
      {error ? (
        <Text variant="footnote" tone="danger" accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </Card>
  );
}
