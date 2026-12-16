import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import { Text, Toggle } from '@/ui';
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

export const CADENCES = [
  { value: 'INSTANT', label: 'When it happens' },
  { value: 'WEEKLY_DIGEST', label: 'One summary each week' },
] as const;

export const GLOBAL_OFF_NOTE =
  'Email from organizers is off because you unsubscribed from all marketing email. We save your choices here, but we send no email until you turn marketing email on again in your notification settings.';
export const SAVED_GLOBAL_OFF =
  'Saved. We send no email from organizers until you turn marketing email on again.';

/** What the saved line says: the website's two sentences. */
export const savedNote = (globalOff: boolean) => (globalOff ? SAVED_GLOBAL_OFF : 'Saved.');

/**
 * What you hear from one organizer (the website's FollowPreferences): the four switches, the
 * Instant / Weekly digest choice, and the note that says so when "unsubscribe from all marketing
 * email" stands, so an email switch never silently does nothing.
 */
export function FollowPreferencesPanel({
  organizationId,
  initial,
}: {
  organizationId: string;
  initial: FollowPreferences;
}) {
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
      void qc.invalidateQueries({ queryKey: ['communication-consent'] });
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
          <Text variant="meta">{GLOBAL_OFF_NOTE}</Text>
          <Text
            variant="meta"
            className="underline"
            accessibilityRole="link"
            onPress={() => router.push('/account/notifications')}
          >
            Notification settings
          </Text>
        </View>
      ) : null}
      {ROWS.map((r) => (
        <View key={r.key} className="flex-row items-center justify-between gap-4">
          <View className="flex-1">
            <Text variant="ui">{r.label}</Text>
            <Text variant="meta" tone="secondary">
              {r.hint}
            </Text>
          </View>
          <Toggle
            value={prefs[r.key]}
            disabled={save.isPending}
            accessibilityLabel={r.label}
            onValueChange={(v) => save.mutate({ [r.key]: v })}
          />
        </View>
      ))}
      <View className="gap-1" accessibilityRole="radiogroup">
        <Text variant="ui" className="font-semibold">
          How often
        </Text>
        {CADENCES.map((c) => {
          const checked = prefs.cadence === c.value;
          return (
            <Pressable
              key={c.value}
              accessibilityRole="radio"
              accessibilityState={{ checked, disabled: save.isPending }}
              accessibilityLabel={c.label}
              disabled={save.isPending}
              onPress={() => save.mutate({ cadence: c.value })}
              className="min-h-11 flex-row items-center gap-3"
            >
              <Ionicons
                name={checked ? 'radio-button-on' : 'radio-button-off'}
                size={22}
                color={palette.text}
              />
              <Text variant="ui">{c.label}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text variant="meta" tone="muted">
        Following does not turn on email. Email starts only if you turn it on here. You can stop it
        at any time.
      </Text>
      {status ? (
        <Text
          variant="footnote"
          tone={status === 'error' ? 'danger' : 'secondary'}
          accessibilityRole={status === 'error' ? 'alert' : undefined}
        >
          {status === 'error' ? 'We could not save that. Please try again.' : savedNote(globalOff)}
        </Text>
      ) : null}
    </View>
  );
}
