import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { AxiosError } from 'axios';
import { loginSchema } from '@eticketsgo/validation';
import { Screen } from '@/components/screen';
import { BrandMark } from '@/components/brand-mark';
import { Button, Card, Field, IconButton, Text, haptics } from '@/ui';
import { useAuth } from '@/hooks/use-auth';
import { useAuthStore } from '@/application/auth-store';
import { errorCode, loginErrorMessage } from '@/services/errors';
import { webUrl } from '@/services/legal';
import { authRepository } from '@/data/auth-repository';
import { PhoneSignIn } from '@/features/auth/phone-sign-in';
import { useQuery } from '@tanstack/react-query';
import { tk, useT } from '@/i18n';

/**
 * Sign in, laid out as the storefront's sign-in card: a title, the fields, one ink button,
 * and the two ways out (create an account, reset a password).
 *
 * Mobile | Email, as on the storefront. Mobile (a texted code, features/auth/phone-sign-in)
 * opens first wherever this environment can text a code; where it cannot (QA texts nobody),
 * Email opens first and the Mobile tab says why. Password reset happens on the website,
 * which already has the whole flow.
 */
export default function Login() {
  const t = useT();
  const { login } = useAuth();
  const router = useRouter();
  const params = useLocalSearchParams<{ email?: string }>();
  const [email, setEmail] = useState(params.email ?? '');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ email?: string; password?: string; form?: string }>({});
  const [submitting, setSubmitting] = useState(false);
  // Why the last session ended (a lost reply, or every session ended for safety), said once.
  const [notice] = useState(() => useAuthStore.getState().takeSignedOutNotice());
  const reachable = useQuery({
    queryKey: ['capabilities', 'phoneSignInCountries'],
    queryFn: authRepository.phoneSignInCountries,
    staleTime: 10 * 60_000,
  });
  const [chosenTab, setChosenTab] = useState<'phone' | 'email' | null>(
    params.email ? 'email' : null,
  );
  const tab = chosenTab ?? (reachable.data && reachable.data.length > 0 ? 'phone' : 'email');
  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)');
  };

  const onSubmit = async () => {
    const parsed = loginSchema.safeParse({ email: email.trim(), password });
    if (!parsed.success) {
      const next: typeof errors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] === 'email' ? 'email' : 'password';
        if (!next[key]) next[key] = issue.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      await login(parsed.data);
      // Sign-in is a modal over whatever asked for it (checkout, tickets, account).
      // Closing it returns there; nothing else redirects.
      if (router.canGoBack()) router.back();
      else router.replace('/(tabs)');
    } catch (err) {
      // Only a refusal from the server means the password was wrong. "No signal" told as
      // "wrong password" sends people to reset a password that works.
      const refused =
        err instanceof AxiosError &&
        errorCode(err) !== 'MFA_REQUIRED' &&
        (err.response?.status === 401 || err.response?.status === 400);
      setErrors({
        form: refused ? t('mobileAccount.auth.badCredentials') : loginErrorMessage(err),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Screen padded={false}>
      <Stack.Screen options={{ headerShown: false }} />
      <View className="flex-row items-center justify-between px-3 py-1.5">
        <IconButton
          icon="close"
          accessibilityLabel={t('common.action.close')}
          tone="outlined"
          onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)'))}
        />
        <BrandMark />
        <View style={{ width: 44 }} />
      </View>

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        className="flex-1"
      >
        <ScrollView
          contentContainerClassName="px-4 pb-10 pt-6"
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <Card className="gap-5 p-6">
            <View className="gap-1">
              <Text variant="d1" accessibilityRole="header">
                {t('common.action.signIn')}
              </Text>
              <Text variant="ui" tone="secondary">
                {t('mobileAccount.auth.loginLead')}
              </Text>
            </View>
            {notice ? (
              <Text variant="ui" accessibilityRole="alert" className="font-medium">
                {notice}
              </Text>
            ) : null}

            <View
              accessibilityRole="tablist"
              className="flex-row rounded-control border border-border-strong p-1"
            >
              {(
                [
                  ['phone', tk('storefront.auth.phoneTab')],
                  ['email', tk('storefront.auth.emailTab')],
                ] as const
              ).map(([key, label]) => (
                <Pressable
                  key={key}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: tab === key }}
                  onPress={() => {
                    haptics.select();
                    setChosenTab(key);
                  }}
                  style={{ minHeight: 44 }}
                  className={[
                    'flex-1 items-center justify-center rounded-control',
                    tab === key ? 'bg-ink' : 'active:bg-sunken',
                  ].join(' ')}
                >
                  <Text
                    variant="ui"
                    tone={tab === key ? 'onAccent' : 'primary'}
                    className="font-semibold"
                  >
                    {t(label)}
                  </Text>
                </Pressable>
              ))}
            </View>

            {tab === 'phone' ? (
              <PhoneSignIn onSignedIn={close} onUseEmail={() => setChosenTab('email')} />
            ) : (
              <>
                <Field
                  label={t('storefront.auth.email')}
                  value={email}
                  onChangeText={setEmail}
                  error={errors.email}
                  placeholder="you@example.com"
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="email"
                  textContentType="emailAddress"
                />
                <Field
                  label={t('storefront.auth.password')}
                  value={password}
                  onChangeText={setPassword}
                  error={errors.password}
                  secure
                  autoCapitalize="none"
                  autoComplete="current-password"
                  textContentType="password"
                  returnKeyType="go"
                  onSubmitEditing={() => void onSubmit()}
                />

                {errors.form ? (
                  <Card tone="sunken" className="border-l-4 border-critical">
                    <Text
                      variant="ui"
                      tone="danger"
                      accessibilityRole="alert"
                      className="font-medium"
                    >
                      {errors.form}
                    </Text>
                  </Card>
                ) : null}

                <Button
                  label={t('common.action.signIn')}
                  size="lg"
                  loading={submitting}
                  onPress={() => void onSubmit()}
                />

                <Pressable
                  accessibilityRole="link"
                  onPress={() => {
                    haptics.tap();
                    void WebBrowser.openBrowserAsync(webUrl('/forgot-password'));
                  }}
                  className="self-start border-b border-gold pb-0.5 active:opacity-60"
                  hitSlop={8}
                >
                  <Text variant="ui" className="font-semibold">
                    {t('storefront.auth.forgotPassword')}
                  </Text>
                </Pressable>
              </>
            )}

            <View className="h-px bg-border" />

            <View className="flex-row flex-wrap items-center gap-1">
              <Text variant="ui" tone="muted">
                {t('storefront.auth.noAccount')}
              </Text>
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  router.replace({ pathname: '/(auth)/register', params: { email: email.trim() } })
                }
                hitSlop={8}
                className="border-b border-gold pb-0.5 active:opacity-60"
              >
                <Text variant="ui" className="font-semibold">
                  {t('storefront.auth.createOne')}
                </Text>
              </Pressable>
            </View>
          </Card>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}
