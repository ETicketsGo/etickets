import { useEffect, useRef } from 'react';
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
/**
 * Sign-in opens as a modal over this screen and closes back to it, so the person lands on the
 * event again. Like the website's `?follow=<id>`, the follow they asked for is then finished
 * once. Held here because the sign-in screen is not this component.
 */
let pendingFollowId: string | null = null;

/** Whether the follow asked for before sign-in should be finished now (once, when signed in). */
export function shouldFinishPendingFollow(s: {
  isAuthenticated: boolean;
  alreadyDone: boolean;
  pendingId: string | null;
  organizationId: string;
  busy: boolean;
}): boolean {
  return s.isAuthenticated && !s.alreadyDone && s.pendingId === s.organizationId && !s.busy;
}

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

  const completed = useRef(false);
  useEffect(() => {
    const finish = shouldFinishPendingFollow({
      isAuthenticated,
      alreadyDone: completed.current,
      pendingId: pendingFollowId,
      organizationId,
      busy: status.isPending || toggle.isPending,
    });
    if (!finish) return;
    completed.current = true;
    pendingFollowId = null;
    if (!status.data?.following) toggle.mutate(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, status.isPending, status.data]);

  const onPress = () => {
    if (!isAuthenticated) {
      pendingFollowId = organizationId;
      Alert.alert('Sign in to follow', 'The organizers you follow are part of your account.', [
        { text: 'Not now', style: 'cancel', onPress: () => (pendingFollowId = null) },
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
