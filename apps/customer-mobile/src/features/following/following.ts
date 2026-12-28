import { apiClient } from '@/services/api-client';
import { t } from '@/i18n';
import { formatTag } from '@/services/locale';

/**
 * Following organizers, the same calls the website makes
 * (packages/web-kit api.following): GET/PUT/DELETE /me/following/:organizationId and the list.
 * Following grants NO email consent: each email is off until the person turns it on.
 */

export type FollowSource = 'ORGANIZER_PAGE' | 'BOOKING_CONFIRMATION' | 'EVENT_PAGE';

export interface FollowStatus {
  organizationId: string;
  following: boolean;
}

export interface FollowPreferences {
  organizationId: string;
  /** In the account. On by default: the person asked by following. */
  newEvents: boolean;
  earlyAccess: boolean;
  offers: boolean;
  cadence: 'INSTANT' | 'WEEKLY_DIGEST';
  emailUpdates: boolean;
  /**
   * "Notify me in the app about new events from {organizer}": the account's own push permission
   * for this organizer. Off until the person turns it on; email consent never turns it on.
   */
  appUpdates?: boolean;
  globalMarketingUnsubscribed?: boolean;
}

export interface FollowedOrganizer {
  followedAt: string;
  organization: {
    id: string;
    name: string;
    logoUrl: string | null;
    verified: boolean;
    memberSince: string;
    eventCount: number;
  };
  preferences: FollowPreferences;
}

export interface FollowingList {
  items: FollowedOrganizer[];
  total: number;
  page: number;
  pageSize: number;
}

const base = (organizationId: string) => `/me/following/${encodeURIComponent(organizationId)}`;

export const followingKeys = {
  list: ['following'] as const,
  status: (organizationId: string) => ['follow', organizationId] as const,
  preferences: (organizationId: string) => ['follow', organizationId, 'preferences'] as const,
};

export const fetchFollowing = () =>
  apiClient.get<FollowingList>('/me/following', { params: { pageSize: 50 } }).then((r) => r.data);

export const fetchFollowStatus = (organizationId: string) =>
  apiClient.get<FollowStatus>(base(organizationId)).then((r) => r.data);

export const followOrganizer = (organizationId: string, source: FollowSource) =>
  apiClient.put<FollowStatus>(base(organizationId), { source }).then((r) => r.data);

export const unfollowOrganizer = (organizationId: string) =>
  apiClient.delete<FollowStatus>(base(organizationId)).then((r) => r.data);

export const fetchFollowPreferences = (organizationId: string) =>
  apiClient.get<FollowPreferences>(`${base(organizationId)}/preferences`).then((r) => r.data);

export const setFollowPreferences = (
  organizationId: string,
  body: Partial<Omit<FollowPreferences, 'organizationId'>>,
) =>
  apiClient.put<FollowPreferences>(`${base(organizationId)}/preferences`, body).then((r) => r.data);

/** The button's label, as on the website: "Follow" or "Following". */
export const followLabel = (following: boolean) =>
  following ? t('storefront.follow.following') : t('storefront.follow.follow');

/** The accessibility label, as on the website. */
export const followAccessibilityLabel = (following: boolean, name: string) =>
  following
    ? t('storefront.follow.manageLabel', { name })
    : t('storefront.follow.followLabel', { name });

/** What the list says under a name: "Since 3 Jan 2026 - 2 live events". */
export function followedSince(date: string, count: number): string {
  const d = new Date(date);
  const when = Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(formatTag(), { day: 'numeric', month: 'short', year: 'numeric' });
  return t('storefront.following.since', { date: when, count });
}

/**
 * The follow state after pressing the button, optimistically. A failed save puts the previous
 * state back, so the button never shows "Following" for a follow that did not save.
 */
export function nextFollowState(current: boolean): boolean {
  return !current;
}
