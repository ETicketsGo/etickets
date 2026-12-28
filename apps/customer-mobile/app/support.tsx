import { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { useT } from '@/i18n';
import { Button, Card, Field, Text } from '@/ui';
import { useAuth } from '@/hooks/use-auth';
import { useOnline } from '@/hooks/use-online';
import { apiClient } from '@/services/api-client';
import { messageForError } from '@/services/errors';
import { env } from '@/services/env';
import Constants from 'expo-constants';

/**
 * Contact support. POSTs to the existing public /support endpoint.
 *
 * The app version and environment are appended to the message body rather than
 * collected as fields, because the first reply to any support ticket is otherwise
 * "which version are you on?" — and the user does not know.
 */
export default function SupportScreen() {
  const t = useT();
  const router = useRouter();
  const online = useOnline();
  const { user } = useAuth();

  const [email, setEmail] = useState(user?.email ?? '');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);

  const onSubmit = async () => {
    const next: Record<string, string> = {};
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim()))
      next.email = t('mobileAccount.support.emailInvalid');
    if (subject.trim().length < 3) next.subject = t('mobileAccount.support.subjectShort');
    if (message.trim().length < 10) next.message = t('mobileAccount.support.messageShort');
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setSubmitting(true);
    try {
      await apiClient.post('/support', {
        /*
          REQUIRED, and its absence made this form fail for every user who ever used it.

          `submitFeedbackSchema` has `kind: z.nativeEnum(FeedbackKind)` with no default, so
          a payload without it is rejected before any support logic runs — the sender saw
          "The request failed validation." and their message was never recorded. Nothing
          failed loudly enough to notice: the endpoint answers 400, the screen shows its
          generic error, and a support form that silently swallows support requests is the
          one form nobody can report a bug about.

          CONTACT is the kind this screen is: a person writing to a human.
        */
        kind: 'CONTACT',
        email: email.trim(),
        subject: subject.trim(),
        message: `${message.trim()}\n\n---\nETicketsGo mobile ${
          Constants.expoConfig?.version ?? '?'
        } (${env.env}) · ${Platform.OS} ${Platform.Version}`,
      });
      setSent(true);
    } catch (err) {
      setErrors({ form: messageForError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Screen padded={false}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar title={t('mobileAccount.support.title')} />

      {sent ? (
        <View className="flex-1 justify-center px-5">
          <Card className="gap-2">
            <Text variant="d3">{t('mobileAccount.support.thanks')}</Text>
            <Text variant="subhead" tone="muted">
              {t('mobileAccount.support.reply', { email })}
            </Text>
            <Button
              label={t('common.action.done')}
              className="mt-2"
              onPress={() => router.back()}
            />
          </Card>
        </View>
      ) : (
        <KeyboardAvoidingView
          className="flex-1"
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <ScrollView
            contentContainerClassName="gap-4 px-5 pb-8 pt-2"
            keyboardShouldPersistTaps="handled"
          >
            <Text variant="subhead" tone="muted">
              {t('mobileAccount.support.lead')}
            </Text>

            <Field
              label={t('mobileAccount.support.yourEmail')}
              value={email}
              onChangeText={setEmail}
              error={errors.email}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              editable={!submitting}
            />
            <Field
              label={t('mobileAccount.support.subject')}
              value={subject}
              onChangeText={setSubject}
              error={errors.subject}
              editable={!submitting}
            />
            <Field
              label={t('mobileAccount.support.whatHappened')}
              value={message}
              onChangeText={setMessage}
              error={errors.message}
              multiline
              minHeight={140}
              editable={!submitting}
            />

            {errors.form ? (
              <Text variant="subhead" tone="danger" accessibilityRole="alert">
                {errors.form}
              </Text>
            ) : null}

            <Button
              label={t('mobileAccount.support.send')}
              size="lg"
              loading={submitting}
              disabled={!online}
              onPress={() => void onSubmit()}
            />
            {!online ? (
              <Text variant="footnote" tone="muted" className="text-center">
                {t('mobileAccount.support.needConnection')}
              </Text>
            ) : null}
          </ScrollView>
        </KeyboardAvoidingView>
      )}
    </Screen>
  );
}
