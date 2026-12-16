import { useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useRouter } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, haptics } from '@/ui';
import { useT } from '@/i18n';
import { useAuth } from '@/hooks/use-auth';
import { organizerKeys } from '@/features/organizers/api';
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
let pendingFollow: { id: string; at: number } | null = null;

/**
 * How long a follow asked for before sign-in stays wanted. Backing out of sign-in leaves it set;
 * without a limit a much later sign-in would follow without a second press (#818 review).
 */
export const PENDING_FOLLOW_TTL_MS = 5 * 60 * 1000;

/** The organizer whose follow is still wanted, or null once it is stale. */
export function livePendingFollowId(
  pending: { id: string; at: number } | null,
  now: number,
): string | null {
  return pending && now - pending.at <= PENDING_FOLLOW_TTL_MS ? pending.id : null;
}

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
  const t = useT();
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
      Alert.alert(t('mobileAccount.following.saveFailedTitle'), t('mobileAccount.common.tryAgain'));
    },
    onSuccess: () => haptics.success(),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: followingKeys.list });
      // The organizer page's follower count, so "0 followers" does not stay after a follow.
      void qc.invalidateQueries({ queryKey: organizerKeys.detail(organizationId) });
    },
  });

  const completed = useRef(false);
  useEffect(() => {
    const finish = shouldFinishPendingFollow({
      isAuthenticated,
      alreadyDone: completed.current,
      pendingId: livePendingFollowId(pendingFollow, Date.now()),
      organizationId,
      busy: status.isPending || toggle.isPending,
    });
    if (!finish) return;
    completed.current = true;
    pendingFollow = null;
    if (!status.data?.following) toggle.mutate(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, status.isPending, status.data]);

  const onPress = () => {
    if (!isAuthenticated) {
      pendingFollow = { id: organizationId, at: Date.now() };
      Alert.alert(
        t('mobileAccount.following.signInToFollow'),
        t('mobileAccount.following.signInToFollowBody'),
        [
          {
            text: t('mobileAccount.common.notNow'),
            style: 'cancel',
            onPress: () => (pendingFollow = null),
          },
          { text: t('common.action.signIn'), onPress: () => router.push('/(auth)/login') },
        ],
      );
      return;
    }
    if (following) {
      Alert.alert(
        t('mobileAccount.following.stopTitle', { name: organizationName }),
        t('mobileAccount.following.stopBody'),
        [
          { text: t('mobileAccount.following.keep'), style: 'cancel' },
          {
            text: t('storefront.follow.unfollowAction', { name: organizationName }),
            style: 'destructive',
            onPress: () => toggle.mutate(nextFollowState(true)),
          },
        ],
      );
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
