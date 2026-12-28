import { Alert, ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import Constants from 'expo-constants';
import * as WebBrowser from 'expo-web-browser';
import { Screen } from '@/components/screen';
import { BrandMark } from '@/components/brand-mark';
import { OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { useAuth } from '@/hooks/use-auth';
import { Button, ListGroup, ListRow, Separator, Text } from '@/ui';
import { deviceLocale } from '@/services/locale';
import { LanguageRow } from '@/features/account/language-picker';
import { useT } from '@/i18n';
import { useCityPreference } from '@/features/location/api';
import { legalLinks, webUrl } from '@/services/legal';
import { env } from '@/services/env';

/**
 * Account and settings.
 *
 * Readable signed out — the legal and support rows are exactly what someone deciding
 * whether to create an account wants to read first, so gating them behind sign-in would
 * be backwards. Only the identity block and Sign out depend on a session.
 */
export default function ProfileScreen() {
  const online = useOnline();
  const router = useRouter();
  const { user, isAuthenticated, logout } = useAuth();
  const location = useCityPreference();
  const t = useT();

  const confirmSignOut = () => {
    Alert.alert(t('mobile.profile.signOutTitle'), t('mobile.profile.signOutMessage'), [
      { text: t('common.action.cancel'), style: 'cancel' },
      { text: t('common.action.signOut'), style: 'destructive', onPress: () => void logout() },
    ]);
  };

  return (
    <Screen padded={false} edges={['top']}>
      {!online ? <OfflineBanner /> : null}
      <ScrollView contentContainerClassName="pb-12" showsVerticalScrollIndicator={false}>
        <View className="px-4 pb-5 pt-4">
          <Text variant="d1" accessibilityRole="header">
            {t('mobile.profile.title')}
          </Text>
        </View>

        {isAuthenticated && user ? (
          <View className="mx-4 mb-8 flex-row items-center gap-4 rounded-card border border-border bg-background-surface p-5">
            {/* The storefront's avatar: initials on ink. */}
            <View className="h-14 w-14 items-center justify-center rounded-full bg-ink">
              <Text variant="uiStrong" tone="onAccent">
                {initials(user.fullName)}
              </Text>
            </View>
            <View className="flex-1 gap-0.5">
              <Text variant="card" numberOfLines={1}>
                {user.fullName}
              </Text>
              <Text variant="ui" tone="muted" numberOfLines={1}>
                {user.email}
              </Text>
            </View>
          </View>
        ) : (
          <View className="mx-4 mb-8 gap-3 rounded-card bg-sunken p-5">
            <Text variant="d3">{t('mobile.profile.guestTitle')}</Text>
            <Text variant="ui" tone="secondary">
              {t('mobile.profile.guestMessage')}
            </Text>
            <Button
              label={t('common.action.signIn')}
              onPress={() => router.push('/(auth)/login')}
            />
            <Button
              label={t('common.action.register')}
              variant="secondary"
              onPress={() => router.push('/(auth)/register')}
            />
          </View>
        )}

        <View className="gap-7">
          <Section title={t('mobile.profile.preferences')}>
            <ListRow
              label={t('mobile.profile.location')}
              // The same words as the city button on Home and Explore, so the two never
              // disagree. It was the language's region, and an Indian phone set to
              // English (US) read "US" here while Hyderabad had events.
              value={location.label}
              showChevron={false}
            />
            <Separator inset />
            <LanguageRow />
            <Separator inset />
            <ListRow
              label={t('mobile.profile.timeZone')}
              value={deviceLocale.timeZone}
              showChevron={false}
            />
          </Section>

          {isAuthenticated ? (
            <Section title={t('mobile.profile.notifications')}>
              {/*
                Where somebody decides what reaches them, and the only place the platform can
                ask whether it may use WhatsApp for their booking updates. Signed-in only:
                there is no preference to hold for somebody with no account.
              */}
              <ListRow
                label={t('mobile.profile.notificationSettings')}
                icon="notifications-outline"
                accessibilityHint={t('mobile.profile.notificationHint')}
                onPress={() => router.push('/account/notifications')}
              />
            </Section>
          ) : null}

          {isAuthenticated ? (
            <Section title={t('mobile.profile.profileSection')}>
              <ListRow
                label={t('mobile.profile.editProfile')}
                icon="person-outline"
                accessibilityHint={t('mobile.profile.editProfileHint')}
                onPress={() => router.push('/account/profile')}
              />
            </Section>
          ) : null}

          <Section title={t('mobile.profile.saved')}>
            {/* Saved events live on the account (the same list as the website), so a guest is
                asked to sign in on the screen itself rather than the row being hidden. */}
            <ListRow
              label={t('mobile.profile.savedEvents')}
              icon="heart-outline"
              accessibilityHint={t('mobile.profile.savedHint')}
              onPress={() => router.push('/account/saved')}
            />
            <Separator inset />
            {/* The organizers followed on the account (the same list as the website). */}
            <ListRow
              label={t('mobile.profile.following')}
              icon="people-outline"
              accessibilityHint={t('mobile.profile.followingHint')}
              onPress={() => router.push('/account/following')}
            />
          </Section>

          <Section title={t('mobile.profile.legal')}>
            {legalLinks().map((link, index) => (
              <View key={link.key}>
                {index > 0 ? <Separator inset /> : null}
                <ListRow
                  label={link.label}
                  icon="document-text-outline"
                  accessibilityHint={t('mobile.profile.opensBrowser')}
                  onPress={() => {
                    // System browser, not a WebView: a legal document should show the
                    // real address bar so the reader can see whose terms these are.
                    void WebBrowser.openBrowserAsync(link.url);
                  }}
                />
              </View>
            ))}
          </Section>

          <Section title={t('mobile.profile.support')}>
            <ListRow
              label={t('mobile.profile.help')}
              icon="help-circle-outline"
              onPress={() => router.push('/support')}
              accessibilityHint={t('mobile.profile.helpHint')}
            />
          </Section>

          {isAuthenticated ? (
            <Section title={t('mobile.profile.selling')}>
              {/* Where somebody realises they want it. Previously reachable only from the
                  website, so an existing customer on a phone had nowhere to start. */}
              <ListRow
                label={t('mobile.profile.becomeOrganizer')}
                icon="briefcase-outline"
                accessibilityHint={t('mobile.profile.becomeOrganizerHint')}
                onPress={() => router.push('/account/become-organizer')}
              />
            </Section>
          ) : null}

          {isAuthenticated ? (
            <Section title={t('mobile.profile.account')}>
              {/* The file is built and saved on the website, where the person is asked to sign
                  in if they are not already; the app does not save files itself. */}
              <ListRow
                label={t('mobile.profile.downloadData')}
                icon="download-outline"
                accessibilityHint={t('mobile.profile.downloadDataHint')}
                onPress={() =>
                  void WebBrowser.openBrowserAsync(webUrl('/account/profile#your-data'))
                }
              />
              <Separator inset />
              <ListRow
                label={t('mobile.profile.deleteAccount')}
                icon="trash-outline"
                destructive
                accessibilityHint={t('mobile.profile.deleteAccountHint')}
                onPress={() => router.push('/account/delete')}
              />
              <Separator inset />
              <ListRow
                label={t('common.action.signOut')}
                icon="log-out-outline"
                destructive
                showChevron={false}
                onPress={confirmSignOut}
              />
            </Section>
          ) : null}

          <View className="items-center gap-2 px-4 pt-4">
            <BrandMark />
            <Text variant="meta" tone="muted">
              ETicketsGo {Constants.expoConfig?.version ?? '-'}
            </Text>
            {/* The environment is worth surfacing on non-production builds: it is the
                first question in every "it works on mine" support thread. */}
            {env.env !== 'production' ? (
              <Text variant="eyebrow" tone="muted">
                {t('mobile.profile.build', { env: env.env.toUpperCase() })}
              </Text>
            ) : null}
          </View>
        </View>
      </ScrollView>
    </Screen>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View className="gap-2.5">
      <Text variant="eyebrow" tone="muted" className="px-4" accessibilityRole="header">
        {title}
      </Text>
      <ListGroup className="mx-4">{children}</ListGroup>
    </View>
  );
}

/** "Riya Rao" -> "RR"; a single name gives one letter. */
function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase() || '?';
}
