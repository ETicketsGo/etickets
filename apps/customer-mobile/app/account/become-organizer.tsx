import { useEffect, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { OfflineBanner } from '@/components/states';
import { Button, Card, Field, Text } from '@/ui';
import { useAuth } from '@/hooks/use-auth';
import { useOnline } from '@/hooks/use-online';
import { useT } from '@/i18n';
import {
  alreadyAnOrganizer,
  becomeOrganizer,
  isValidOrganizationName,
  organizerConsoleUrl,
} from '@/features/account/become-organizer';

/**
 * Sell your own tickets, using the account you already have.
 *
 * The customer site gained this and the app did not, so a person could become an organizer
 * on a laptop and nowhere else. It is one form and a handover, so the gap was not worth
 * keeping.
 *
 * The app creates the organization — it is where the session lives, and creating one is
 * what grants the organizer role. Running a cinema afterwards is desk work, so the console
 * itself stays on the web rather than being reimplemented at phone size.
 */
export default function BecomeOrganizerScreen() {
  const t = useT();
  const router = useRouter();
  const online = useOnline();
  const { user, isAuthenticated } = useAuth();

  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [existing, setExisting] = useState<boolean | null>(null);

  useEffect(() => {
    if (!isAuthenticated) {
      router.replace('/(auth)/login');
      return;
    }
    // Somebody who already has an organization does not need the form, and showing it
    // would invite them to create a second one by accident.
    void alreadyAnOrganizer()
      .then(setExisting)
      .catch(() => setExisting(false));
  }, [isAuthenticated, router]);

  const openConsole = () => {
    void WebBrowser.openBrowserAsync(organizerConsoleUrl(user?.email));
  };

  const onSubmit = async () => {
    if (!isValidOrganizationName(name) || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await becomeOrganizer({ name, contactEmail: user?.email });
      setDone(true);
    } catch {
      setError(t('storefront.becomeOrganizer.failed'));
    } finally {
      setSubmitting(false);
    }
  };

  const settled = done || existing === true;

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar title={t('storefront.becomeOrganizer.heading')} />
      {!online ? <OfflineBanner /> : null}
      <ScrollView
        contentContainerClassName="gap-6 p-5 pb-10"
        showsVerticalScrollIndicator={false}
        automaticallyAdjustKeyboardInsets
      >
        {settled ? (
          <Card className="gap-3">
            <Text variant="title3">
              {done
                ? t('storefront.becomeOrganizer.readyTitle')
                : t('storefront.becomeOrganizer.alreadyTitle')}
            </Text>
            <Text variant="subhead" tone="muted">
              {t('mobileAccount.organizerSetup.separateSignIn')}
            </Text>
            <Button label={t('storefront.becomeOrganizer.openConsole')} onPress={openConsole} />
            {done ? (
              <Text variant="footnote" tone="muted">
                {t('mobileAccount.organizerSetup.reviewNote')}
              </Text>
            ) : null}
          </Card>
        ) : (
          <>
            <View className="gap-2">
              <Text variant="title3">{t('mobileAccount.organizerSetup.sellTitle')}</Text>
              <Text variant="subhead" tone="muted">
                {t('mobileAccount.organizerSetup.sellLead')}
              </Text>
            </View>

            <Card className="gap-4">
              <Field
                label={t('storefront.becomeOrganizer.orgName')}
                value={name}
                onChangeText={setName}
                autoFocus
                autoCapitalize="words"
                editable={!submitting}
                placeholder="Asha Cinemas"
                accessibilityHint={t('mobileAccount.organizerSetup.nameHint')}
              />
              {error ? (
                <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
                  {error}
                </Text>
              ) : null}
              <Button
                label={t('storefront.becomeOrganizer.create')}
                onPress={() => void onSubmit()}
                loading={submitting}
                disabled={!isValidOrganizationName(name) || submitting || !online}
              />
            </Card>

            <Text variant="footnote" tone="muted">
              {t('mobileAccount.organizerSetup.webNote')}
            </Text>
          </>
        )}
      </ScrollView>
    </Screen>
  );
}
