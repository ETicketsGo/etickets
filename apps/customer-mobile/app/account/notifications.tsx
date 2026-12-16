import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { ListGroup, ListRow, SectionHeader, Separator, Text, Toggle } from '@/ui';
import {
  SMS_CONSENT_STATEMENT,
  canToggleSmsConsent,
  smsConsentRecord,
} from '@/features/auth/sms-consent';
import { SmsConsentLinks } from '@/features/auth/sms-consent-disclosure';
import {
  fetchConsent,
  fetchNotificationPreferences,
  setConsent as saveConsentApi,
  setNotificationPreference,
} from '@/features/account/notification-settings';

/**
 * Notification settings, matching the web account page.
 *
 * ── WHY THE SAME SEMANTICS AND NOT THE SAME COMPONENTS ─────────────────────────────
 * The rules a customer is subject to must be identical on both surfaces — the same required
 * channels, the same separation of booking updates from offers — because they are properties
 * of the platform, not of the screen. The API returns `required` and `deferred` per channel,
 * so both clients read the same answer rather than each deciding for itself which toggles to
 * grey out. That is where the consistency has to live; a shared component could not span
 * React DOM and React Native anyway.
 *
 * ── WHY THE PLATFORM SWITCH ────────────────────────────────────────────────────────
 * React Native's `Switch` is the real thing: it announces correctly, honours the OS reduce-
 * motion and larger-text settings, and looks like every other switch on the device. Building
 * a custom one to match the web pixel-for-pixel would make it worse in every way somebody
 * using a screen reader would notice.
 */

const TYPE_LABELS: Record<string, string> = {
  BOOKING_CONFIRMED: 'Booking confirmations',
  SHOW_CANCELLED: 'Cancelled shows',
  SHOW_CHANGED: 'Schedule changes',
  BOOKING_CANCELLED: 'Booking cancellations',
  REFUND_COMPLETED: 'Refunds',
  EVENT_REMINDER: 'Reminders',
};

const CHANNEL_LABELS: Record<string, string> = {
  email: 'Email',
  push: 'Push',
  whatsapp: 'WhatsApp',
  sms: 'SMS',
};

export default function NotificationSettingsScreen() {
  const online = useOnline();
  const router = useRouter();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const prefs = useQuery({
    queryKey: ['notification-preferences'],
    queryFn: fetchNotificationPreferences,
  });
  const consent = useQuery({
    queryKey: ['marketing-consent'],
    queryFn: fetchConsent,
  });

  const savePreference = useMutation({
    mutationFn: (body: { type: string; channel: string; enabled: boolean }) =>
      setNotificationPreference(body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notification-preferences'] }),
    onError: () => setError('Could not save that. Please try again.'),
  });
  const saveConsent = useMutation({
    mutationFn: (body: { channel: string; granted: boolean; country?: string }) =>
      saveConsentApi(body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-consent'] }),
    onError: () => setError('Could not save that. Please try again.'),
  });

  const consentFor = (channel: string) =>
    consent.data?.channels.find((c) => c.channel === channel)?.granted ?? false;
  const hasPhone = prefs.data?.destinations.hasPhone ?? false;
  const phoneVerified = prefs.data?.destinations.phoneVerified ?? false;
  // Offered only where a text needs the person's own consent (a US or Canadian number).
  const smsConsentRequired = prefs.data?.destinations.smsConsentRequired ?? false;

  if (prefs.isLoading) {
    return (
      <Screen padded={false} edges={['top']}>
        <TopBar />
        <LoadingState />
      </Screen>
    );
  }
  if (prefs.isError) {
    return (
      <Screen padded={false} edges={['top']}>
        <TopBar />
        <ErrorState message="We couldn't load your settings." onRetry={() => prefs.refetch()} />
      </Screen>
    );
  }

  return (
    <Screen padded={false} edges={['top']}>
      <TopBar />
      {!online ? <OfflineBanner /> : null}
      <ScrollView contentContainerClassName="px-4 pb-12" showsVerticalScrollIndicator={false}>
        <View className="pb-4 pt-1">
          <Text variant="d1" accessibilityRole="header">
            Notifications
          </Text>
          <Text variant="ui" tone="secondary" className="mt-2">
            Critical booking and show updates are always sent on at least one required channel, so
            you never miss a cancellation.
          </Text>
        </View>

        {error ? (
          <View className="mb-4">
            <Text variant="footnote" tone="danger">
              {error}
            </Text>
          </View>
        ) : null}

        {smsConsentRequired ? (
          <>
            <SectionHeader title="Text messages about my bookings" className="mb-3 mt-4" />
            {/* The registered disclosure sits with the switch so nobody agrees to text they
                have not read. OFF unless consent exists for the current verified number. */}
            <ListGroup>
              <View className="gap-3 p-4" testID="sms-booking-consent">
                <View className="flex-row items-start justify-between gap-4">
                  <Text variant="meta" tone="secondary" className="flex-1">
                    {SMS_CONSENT_STATEMENT}
                  </Text>
                  <Toggle
                    value={consentFor('sms:transactional')}
                    disabled={!canToggleSmsConsent(phoneVerified, saveConsent.isPending)}
                    accessibilityLabel="SMS about my bookings"
                    onValueChange={(granted) => saveConsent.mutate(smsConsentRecord(granted))}
                  />
                </View>
                <SmsConsentLinks />
                {!phoneVerified ? (
                  <Text variant="meta" tone="secondary">
                    Verify your mobile number in your profile first. Then you can turn this on.
                  </Text>
                ) : null}
              </View>
            </ListGroup>
          </>
        ) : null}

        <SectionHeader title="Booking updates on WhatsApp" className="mb-3 mt-4" />
        <ListGroup>
          <ListRow
            label="Booking updates on WhatsApp"
            /* Deliberately spells out what it is NOT: the marketing switch below is a
               different decision, and bundling them is how somebody who declined offers
               stops receiving their tickets. */
            accessibilityHint="Confirmations, ticket updates, show changes and refunds. Never offers."
            showChevron={false}
            right={
              <Toggle
                value={consentFor('whatsapp:transactional')}
                disabled={!hasPhone || saveConsent.isPending}
                accessibilityLabel="Receive booking updates on WhatsApp"
                onValueChange={(granted) =>
                  saveConsent.mutate({ channel: 'whatsapp:transactional', granted })
                }
              />
            }
          />
          {!hasPhone ? (
            <>
              <Separator inset />
              <ListRow
                label="Add a phone number"
                icon="call-outline"
                accessibilityHint="Needed before WhatsApp updates can be sent"
                // The profile screen adds a number the same way the website does: a code is
                // texted, and only a confirmed code stores the number.
                onPress={() => router.push('/account/profile')}
              />
            </>
          ) : null}
        </ListGroup>

        <SectionHeader title="What we send you" className="mb-3 mt-8" />
        {prefs.data?.types.map((entry) => {
          const label = TYPE_LABELS[entry.type];
          if (!label) return null;
          return (
            <View key={entry.type} className="mb-4">
              <ListGroup>
                {entry.channels.map((c, i) => (
                  <View key={c.channel}>
                    {i > 0 ? <Separator inset /> : null}
                    <ListRow
                      label={`${label} - ${CHANNEL_LABELS[c.channel] ?? c.channel}`}
                      showChevron={false}
                      /*
                        The emergency SMS is not a preference: it opens only if a cancelled
                        show reached you nowhere else. Shown as a statement rather than a
                        switch, because offering to disable the message that exists to catch
                        every other message failing is not a choice worth offering.
                      */
                      value={c.deferred ? 'Emergency only' : c.required ? 'Required' : undefined}
                      right={
                        c.deferred || c.required ? undefined : (
                          <Toggle
                            value={c.enabled}
                            disabled={savePreference.isPending}
                            accessibilityLabel={`${CHANNEL_LABELS[c.channel] ?? c.channel} for ${label}`}
                            onValueChange={(enabled) =>
                              savePreference.mutate({
                                type: entry.type,
                                channel: c.channel,
                                enabled,
                              })
                            }
                          />
                        )
                      }
                    />
                  </View>
                ))}
              </ListGroup>
            </View>
          );
        })}

        <SectionHeader title="Offers and recommendations" className="mb-3 mt-4" />
        <ListGroup>
          {(['email', 'push', 'whatsapp'] as const).map((channel, i) => (
            <View key={channel}>
              {i > 0 ? <Separator inset /> : null}
              <ListRow
                label={CHANNEL_LABELS[channel]}
                showChevron={false}
                right={
                  <Toggle
                    value={consentFor(channel)}
                    disabled={consent.isLoading || saveConsent.isPending}
                    accessibilityLabel={`Marketing on ${CHANNEL_LABELS[channel]}`}
                    onValueChange={(granted) => saveConsent.mutate({ channel, granted })}
                  />
                }
              />
            </View>
          ))}
        </ListGroup>
        <View className="pt-3">
          <Text variant="footnote" tone="muted">
            Turning these off never affects your tickets, booking updates, or anything about a show
            you have paid for.
          </Text>
        </View>
      </ScrollView>
    </Screen>
  );
}
