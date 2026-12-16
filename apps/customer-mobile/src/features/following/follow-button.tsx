import { Alert } from 'react-native';
import { useRouter } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, haptics } from '@/ui';
import { useAuth } from '@/hooks/use-auth';
import {
  fetchFollowStatus,
  followAccessibilityLabel,
  followLabel,
  followOrganizer,
  followingKeys,
  nextFollowState,
  unfollowOrganizer,
  type FollowSource,
  type FollowStatus,
} from './following';

/**
 * Follow / Following, backed by the API (the website's FollowButton). The label changes at
 * once; if the API refuses it changes back and says so. Signed out, it offers to sign in.
 * Pressing "Following" asks before it unfollows (the website opens a dialog with an explicit
 * "Unfollow" there). Following never turns on email.
 */
export function FollowButton({
  organizationId,
  organizationName,
  source = 'EVENT_PAGE',
}: {
  organizationId: string;
  organizationName: string;
  source?: FollowSource;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const { isAuthenticated } = useAuth();
  const key = followingKeys.status(organizationId);

  const status = useQuery({
    queryKey: key,
    queryFn: () => fetchFollowStatus(organizationId),
    enabled: isAuthenticated,
    retry: false,
  });
  const following = status.data?.following ?? false;

  const toggle = useMutation({
    mutationFn: (next: boolean) =>
      next ? followOrganizer(organizationId, source) : unfollowOrganizer(organizationId),
    onMutate: async (next) => {
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<FollowStatus>(key);
      qc.setQueryData<FollowStatus>(key, { organizationId, following: next });
      return { previous };
    },
    onError: (_e, _next, ctx) => {
      qc.setQueryData(key, ctx?.previous);
      Alert.alert('We could not save that', 'Please try again.');
    },
    onSuccess: () => haptics.success(),
    onSettled: () => void qc.invalidateQueries({ queryKey: followingKeys.list }),
  });

  const onPress = () => {
    if (!isAuthenticated) {
      Alert.alert('Sign in to follow', 'The organizers you follow are part of your account.', [
        { text: 'Not now', style: 'cancel' },
        { text: 'Sign in', onPress: () => router.push('/(auth)/login') },
      ]);
      return;
    }
    if (following) {
      Alert.alert(`Stop following ${organizationName}?`, 'You can follow them again at any time.', [
        { text: 'Keep following', style: 'cancel' },
        {
          text: `Unfollow ${organizationName}`,
          style: 'destructive',
          onPress: () => toggle.mutate(nextFollowState(true)),
        },
      ]);
      return;
    }
    toggle.mutate(nextFollowState(false));
  };

  return (
    <Button
      label={followLabel(following)}
      variant={following ? 'secondary' : 'primary'}
      icon={following ? 'checkmark' : 'add'}
      fullWidth={false}
      accessibilityLabel={followAccessibilityLabel(following, organizationName)}
      disabled={(isAuthenticated && status.isPending) || toggle.isPending}
      onPress={onPress}
    />
  );
}
