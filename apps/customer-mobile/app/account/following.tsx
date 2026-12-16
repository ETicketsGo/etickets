import { useState } from 'react';
import { FlatList, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { AuthGate } from '@/components/auth-gate';
import { EmptyState, ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { Button, Card, Text, Toggle } from '@/ui';
import { palette } from '@/theme';
import {
  fetchFollowing,
  followedSince,
  followingKeys,
  setFollowPreferences,
  unfollowOrganizer,
  type FollowedOrganizer,
} from '@/features/following/following';

/**
 * The organizers this person follows, from the API (the website's Following page). A guest is
 * asked to sign in: the list belongs to an account.
 */
export default function FollowingScreen() {
  const online = useOnline();
  return (
    <Screen padded={false} edges={['top']}>
      <TopBar title="Following" />
      {!online ? <OfflineBanner /> : null}
      <AuthGate
        title="Sign in to see who you follow"
        message="The organizers you follow are part of your ETicketsGo account."
      >
        <FollowingList />
      </AuthGate>
    </Screen>
  );
}

function FollowingList() {
  const list = useQuery({ queryKey: followingKeys.list, queryFn: fetchFollowing });
  if (list.isPending) return <LoadingState label="Loading the organizers you follow..." />;
  if (list.isError) {
    return (
      <ErrorState
        title="We couldn't load the organizers you follow"
        message="Please try again."
        onRetry={() => void list.refetch()}
      />
    );
  }
  if (list.data.items.length === 0) {
    return (
      <EmptyState
        title="You're not following anyone yet"
        message="Follow organizers to see them here."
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
            Following
          </Text>
          <Text variant="ui" tone="secondary" className="mt-2">
            Organizers you follow. Choose what you hear from each one.
          </Text>
        </View>
      }
      renderItem={({ item }) => <FollowedCard item={item} />}
    />
  );
}

function FollowedCard({ item }: { item: FollowedOrganizer }) {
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
    onError: () => setError('We could not save that. Please try again.'),
  });
  const savePref = useMutation({
    mutationFn: (body: Parameters<typeof setFollowPreferences>[1]) =>
      setFollowPreferences(org.id, body),
    onSuccess: () => {
      setError(null);
      void qc.invalidateQueries({ queryKey: followingKeys.list });
    },
    onError: () => setError('We could not save that. Please try again.'),
  });
  const prefs = item.preferences;
  const rows: {
    key: 'newEvents' | 'emailUpdates' | 'earlyAccess' | 'offers';
    label: string;
    hint: string;
  }[] = [
    {
      key: 'newEvents',
      label: 'New events in my account',
      hint: 'Shown in your account only. No email.',
    },
    {
      key: 'emailUpdates',
      label: 'Email me about new events',
      hint: 'This organizer may email you when they add an event.',
    },
    {
      key: 'earlyAccess',
      label: 'Early access by email',
      hint: 'Presales and early tickets from this organizer.',
    },
    { key: 'offers', label: 'Offers by email', hint: 'Discounts and offers from this organizer.' },
  ];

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
                accessibilityLabel="Verified"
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
          label="What you hear"
          variant="secondary"
          size="sm"
          fullWidth={false}
          icon={open ? 'chevron-up' : 'chevron-down'}
          onPress={() => setOpen((v) => !v)}
          accessibilityState={{ expanded: open }}
        />
        <Button
          label="Unfollow"
          variant="secondary"
          size="sm"
          fullWidth={false}
          loading={unfollow.isPending}
          accessibilityLabel={`Stop following ${org.name}`}
          onPress={() => unfollow.mutate()}
        />
      </View>
      {open ? (
        <View className="gap-3 border-t border-border pt-3">
          {rows.map((r) => (
            <View key={r.key} className="flex-row items-center justify-between gap-4">
              <View className="flex-1">
                <Text variant="ui">{r.label}</Text>
                <Text variant="meta" tone="secondary">
                  {r.hint}
                </Text>
              </View>
              <Toggle
                value={prefs[r.key]}
                disabled={savePref.isPending}
                accessibilityLabel={r.label}
                onValueChange={(v) => savePref.mutate({ [r.key]: v })}
              />
            </View>
          ))}
          <Text variant="meta" tone="muted">
            Following does not turn on email. Email starts only if you turn it on here. You can stop
            it at any time.
          </Text>
        </View>
      ) : null}
      {error ? (
        <Text variant="footnote" tone="danger" accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </Card>
  );
}
