import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import { Text, Toggle } from '@/ui';
import { t as tNow, tk, translate, useT } from '@/i18n';
import { palette } from '@/theme';
import { followingKeys, setFollowPreferences, type FollowPreferences } from './following';

type Change = Partial<Omit<FollowPreferences, 'organizationId'>>;

const ROWS: {
  key: 'newEvents' | 'emailUpdates' | 'earlyAccess' | 'offers';
  label: string;
  hint: string;
}[] = [
  {
    key: 'newEvents',
    label: tk('storefront.following.prefNewEvents'),
    hint: tk('storefront.following.prefNewEventsHint'),
  },
  {
    key: 'emailUpdates',
    label: tk('storefront.following.prefEmailUpdates'),
    hint: tk('storefront.following.prefEmailUpdatesHint'),
  },
  {
    key: 'earlyAccess',
    label: tk('storefront.following.prefEarlyAccess'),
    hint: tk('storefront.following.prefEarlyAccessHint'),
  },
  {
    key: 'offers',
    label: tk('storefront.following.prefOffers'),
    hint: tk('storefront.following.prefOffersHint'),
  },
];

export const CADENCES = [
  { value: 'INSTANT', label: tk('storefront.following.cadenceInstant') },
  { value: 'WEEKLY_DIGEST', label: tk('storefront.following.cadenceWeekly') },
] as const;

/** The English wording of the "all marketing email is off" note (what tests compare against). */
export const GLOBAL_OFF_NOTE = translate('en', 'mobileAccount.following.globalOff');

/** What the saved line says: the website's two sentences. */
export const savedNote = (globalOff: boolean) =>
  globalOff ? tNow('storefront.following.savedGlobalOff') : tNow('storefront.following.saved');

/**
 * What you hear from one organizer (the website's FollowPreferences): the four switches, the
 * Instant / Weekly digest choice, and the note that says so when "unsubscribe from all marketing
 * email" stands, so an email switch never silently does nothing.
 */
export function FollowPreferencesPanel({
  organizationId,
  organizationName,
  initial,
}: {
  organizationId: string;
  /** Given, the panel also offers the app (push) switch for this organizer, off by default. */
  organizationName?: string;
  initial: FollowPreferences;
}) {
  const t = useT();
  const qc = useQueryClient();
  const router = useRouter();
  const [prefs, setPrefs] = useState(initial);
  const [status, setStatus] = useState<'saved' | 'error' | null>(null);
  // Fresh preferences from the server replace the local copy (React's "adjust state when a
  // prop changes" pattern, without an effect and its extra render).
  const [seenInitial, setSeenInitial] = useState(initial);
  if (initial !== seenInitial) {
    setSeenInitial(initial);
    setPrefs(initial);
  }
  const globalOff = prefs.globalMarketingUnsubscribed === true;

  const save = useMutation({
    mutationFn: (body: Change) => setFollowPreferences(organizationId, body),
    onMutate: (body) => {
      const before = prefs;
      setStatus(null);
      setPrefs({ ...prefs, ...body });
      return { before };
    },
    onSuccess: (next) => {
      setPrefs(next);
      setStatus('saved');
      void qc.invalidateQueries({ queryKey: followingKeys.list });
    },
    onError: (_e, _body, ctx) => {
      if (ctx?.before) setPrefs(ctx.before);
      setStatus('error');
    },
  });

  return (
    <View className="gap-3 border-t border-border pt-3">
      {globalOff ? (
        <View
          className="gap-2 rounded-card border border-border bg-sunken p-3"
          testID="follow-global-off"
        >
          <Text variant="meta">{t('mobileAccount.following.globalOff')}</Text>
          <Text
            variant="meta"
            className="underline"
            accessibilityRole="link"
            onPress={() => router.push('/account/notifications')}
          >
            {t('storefront.notificationSettings.heading')}
          </Text>
        </View>
      ) : null}
      {ROWS.map((r) => (
        <View key={r.key} className="flex-row items-center justify-between gap-4">
          <View className="flex-1">
            <Text variant="ui">{t(r.label)}</Text>
            <Text variant="meta" tone="secondary">
              {t(r.hint)}
            </Text>
          </View>
          <Toggle
            value={prefs[r.key]}
            disabled={save.isPending}
            accessibilityLabel={t(r.label)}
            onValueChange={(v) => save.mutate({ [r.key]: v })}
          />
        </View>
      ))}
      {organizationName ? (
        <View className="flex-row items-center justify-between gap-4">
          <View className="flex-1">
            <Text variant="ui">
              {t('mobileAccount.following.appUpdates', { name: organizationName })}
            </Text>
            <Text variant="meta" tone="secondary">
              {t('mobileAccount.following.appUpdatesHint')}
            </Text>
          </View>
          <Toggle
            value={prefs.appUpdates === true}
            disabled={save.isPending}
            accessibilityLabel={t('mobileAccount.following.appUpdates', { name: organizationName })}
            onValueChange={(v) => save.mutate({ appUpdates: v })}
          />
        </View>
      ) : null}
      <View className="gap-1" accessibilityRole="radiogroup">
        <Text variant="ui" className="font-semibold">
          {t('storefront.following.cadenceLabel')}
        </Text>
        {CADENCES.map((c) => {
          const checked = prefs.cadence === c.value;
          return (
            <Pressable
              key={c.value}
              accessibilityRole="radio"
              accessibilityState={{ checked, disabled: save.isPending }}
              accessibilityLabel={t(c.label)}
              disabled={save.isPending}
              onPress={() => save.mutate({ cadence: c.value })}
              className="min-h-11 flex-row items-center gap-3"
            >
              <Ionicons
                name={checked ? 'radio-button-on' : 'radio-button-off'}
                size={22}
                color={palette.text}
              />
              <Text variant="ui">{t(c.label)}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text variant="meta" tone="muted">
        {t('storefront.following.consentNote')}
      </Text>
      {status ? (
        <Text
          variant="footnote"
          tone={status === 'error' ? 'danger' : 'secondary'}
          accessibilityRole={status === 'error' ? 'alert' : undefined}
        >
          {status === 'error' ? t('storefront.following.saveError') : savedNote(globalOff)}
        </Text>
      ) : null}
    </View>
  );
}
