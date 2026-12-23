import { View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Text, Toggle } from '@/ui';
import { useT } from '@/i18n';
import { useAuth } from '@/hooks/use-auth';
import {
  fetchFollowPreferences,
  fetchFollowStatus,
  followingKeys,
  setFollowPreferences,
  type FollowPreferences,
} from './following';

/**
 * "Notify me in the app about new events from {organizer}" - the account's own permission for
 * that organizer's follower pushes (ORGANIZER_UPDATES on channel push).
 *
 * Shown only to a signed-in follower. OFF unless the server says the person turned it on: never
 * preselected, and nothing is recorded until they switch it. Switching it off records a stop.
 * Email consent is a different switch and never turns this on.
 */
export function AppUpdatesSwitch({
  organizationId,
  organizationName,
}: {
  organizationId: string;
  organizationName: string;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { isAuthenticated } = useAuth();
  const status = useQuery({
    queryKey: followingKeys.status(organizationId),
    queryFn: () => fetchFollowStatus(organizationId),
    enabled: isAuthenticated,
    retry: false,
  });
  const following = isAuthenticated && status.data?.following === true;
  const key = followingKeys.preferences(organizationId);
  const prefs = useQuery({
    queryKey: key,
    queryFn: () => fetchFollowPreferences(organizationId),
    enabled: following,
    retry: false,
  });
  const save = useMutation({
    mutationFn: (appUpdates: boolean) => setFollowPreferences(organizationId, { appUpdates }),
    onMutate: async (appUpdates) => {
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<FollowPreferences>(key);
      if (previous) qc.setQueryData<FollowPreferences>(key, { ...previous, appUpdates });
      return { previous };
    },
    onError: (_e, _v, ctx) => qc.setQueryData(key, ctx?.previous),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      void qc.invalidateQueries({ queryKey: followingKeys.list });
    },
  });

  if (!following || !prefs.data) return null;
  const label = t('mobileAccount.following.appUpdates', { name: organizationName });
  return (
    <View className="flex-row items-center justify-between gap-4" testID="app-updates-switch">
      <View className="flex-1">
        <Text variant="ui">{label}</Text>
        <Text variant="meta" tone="secondary">
          {t('mobileAccount.following.appUpdatesHint')}
        </Text>
        {save.isError ? (
          <Text variant="footnote" tone="danger" accessibilityRole="alert">
            {t('storefront.following.saveError')}
          </Text>
        ) : null}
      </View>
      <Toggle
        value={prefs.data.appUpdates === true}
        disabled={save.isPending}
        accessibilityLabel={label}
        onValueChange={(v) => save.mutate(v)}
      />
    </View>
  );
}
