import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { tk, useT } from '@/i18n';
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
  BOOKING_CONFIRMED: tk('storefront.notificationSettings.types.BOOKING_CONFIRMED.title'),
  SHOW_CANCELLED: tk('storefront.notificationSettings.types.SHOW_CANCELLED.title'),
  SHOW_CHANGED: tk('storefront.notificationSettings.types.SHOW_CHANGED.title'),
  BOOKING_CANCELLED: tk('storefront.notificationSettings.types.BOOKING_CANCELLED.title'),
  REFUND_COMPLETED: tk('storefront.notificationSettings.types.REFUND_COMPLETED.title'),
  EVENT_REMINDER: tk('storefront.notificationSettings.types.EVENT_REMINDER.title'),
  ORGANIZER_ANNOUNCEMENT: tk('storefront.notificationSettings.types.ORGANIZER_ANNOUNCEMENT.title'),
};

const CHANNEL_LABELS: Record<string, string> = {
  email: tk('storefront.notificationSettings.channels.email'),
  push: tk('storefront.notificationSettings.channels.push'),
  whatsapp: tk('storefront.notificationSettings.channels.whatsapp'),
  sms: tk('storefront.notificationSettings.channels.sms'),
};

export default function NotificationSettingsScreen() {
  const t = useT();
  const channelName = (channel: string) =>
    CHANNEL_LABELS[channel] ? t(CHANNEL_LABELS[channel]) : channel;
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
    onError: () => setError(t('storefront.notificationSettings.saveError')),
  });
  const saveConsent = useMutation({
    mutationFn: (body: { channel: string; granted: boolean; country?: string }) =>
      saveConsentApi(body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-consent'] }),
    onError: () => setError(t('storefront.notificationSettings.saveError')),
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
        <ErrorState
          message={t('mobileAccount.notifications.loadError')}
          onRetry={() => prefs.refetch()}
        />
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
            {t('home.header.notifications')}
          </Text>
          <Text variant="ui" tone="secondary" className="mt-2">
            {t('mobileAccount.notifications.lead')}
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
            <SectionHeader
              title={t('storefront.notificationSettings.smsHeading')}
              className="mb-3 mt-4"
            />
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
                    accessibilityLabel={t('storefront.notificationSettings.smsToggleLabel')}
                    onValueChange={(granted) => saveConsent.mutate(smsConsentRecord(granted))}
                  />
                </View>
                <SmsConsentLinks />
                {!phoneVerified ? (
                  <Text variant="meta" tone="secondary">
                    {t('mobileAccount.notifications.verifyFirst')}
                  </Text>
                ) : null}
              </View>
            </ListGroup>
          </>
        ) : null}

        <SectionHeader
          title={t('storefront.notificationSettings.whatsappToggleText')}
          className="mb-3 mt-4"
        />
        <ListGroup>
          <ListRow
            label={t('storefront.notificationSettings.whatsappToggleText')}
            /* Deliberately spells out what it is NOT: the marketing switch below is a
               different decision, and bundling them is how somebody who declined offers
               stops receiving their tickets. */
            accessibilityHint={t('mobileAccount.notifications.whatsappHint')}
            showChevron={false}
            right={
              <Toggle
                value={consentFor('whatsapp:transactional')}
                disabled={!hasPhone || saveConsent.isPending}
                accessibilityLabel={t('storefront.notificationSettings.whatsappToggleLabel')}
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
                label={t('mobileAccount.notifications.addPhone')}
                icon="call-outline"
                accessibilityHint={t('mobileAccount.notifications.addPhoneHint')}
                // The profile screen adds a number the same way the website does: a code is
                // texted, and only a confirmed code stores the number.
                onPress={() => router.push('/account/profile')}
              />
            </>
          ) : null}
        </ListGroup>

        <SectionHeader
          title={t('storefront.notificationSettings.whatWeSend')}
          className="mb-3 mt-8"
        />
        {prefs.data?.types.map((entry) => {
          const typeKey = TYPE_LABELS[entry.type];
          if (!typeKey) return null;
          const label = t(typeKey);
          return (
            <View key={entry.type} className="mb-4">
              <ListGroup>
                {entry.channels.map((c, i) => (
                  <View key={c.channel}>
                    {i > 0 ? <Separator inset /> : null}
                    <ListRow
                      label={t('mobileAccount.notifications.typeChannel', {
                        type: label,
                        channel: channelName(c.channel),
                      })}
                      showChevron={false}
                      /*
                        The emergency SMS is not a preference: it opens only if a cancelled
                        show reached you nowhere else. Shown as a statement rather than a
                        switch, because offering to disable the message that exists to catch
                        every other message failing is not a choice worth offering.
                      */
                      value={
                        c.deferred
                          ? t('mobileAccount.notifications.emergencyOnly')
                          : c.required
                            ? t('mobileAccount.notifications.required')
                            : undefined
                      }
                      right={
                        c.deferred || c.required ? undefined : (
                          <Toggle
                            value={c.enabled}
                            disabled={savePreference.isPending}
                            accessibilityLabel={t('storefront.notificationSettings.channelFor', {
                              channel: channelName(c.channel),
                              type: label,
                            })}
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

        <SectionHeader
          title={t('storefront.notificationSettings.offersHeading')}
          className="mb-3 mt-4"
        />
        <ListGroup>
          {(['email', 'push', 'whatsapp'] as const).map((channel, i) => (
            <View key={channel}>
              {i > 0 ? <Separator inset /> : null}
              <ListRow
                label={channelName(channel)}
                showChevron={false}
                right={
                  <Toggle
                    value={consentFor(channel)}
                    disabled={consent.isLoading || saveConsent.isPending}
                    accessibilityLabel={t('storefront.notificationSettings.marketingOn', {
                      channel: channelName(channel),
                    })}
                    onValueChange={(granted) => saveConsent.mutate({ channel, granted })}
                  />
                }
              />
            </View>
          ))}
        </ListGroup>
        <View className="pt-3">
          <Text variant="footnote" tone="muted">
            {t('mobileAccount.notifications.offersNote')}
          </Text>
        </View>
      </ScrollView>
    </Screen>
  );
}
