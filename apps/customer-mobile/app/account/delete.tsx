import { useState } from 'react';
import { Alert, ScrollView, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { useT } from '@/i18n';
import { Button, Card, Field, Text } from '@/ui';
import { useAuth } from '@/hooks/use-auth';
import { useOnline } from '@/hooks/use-online';
import { useTheme } from '@/theme';
import {
  deleteAccount,
  deletionConfirmationWord,
  isDeletionConfirmed,
} from '@/features/account/delete-account';

/**
 * Account deletion.
 *
 * Required by both app stores for any app that lets you create an account. The screen
 * exists to make the consequences legible BEFORE the irreversible bit, not to talk
 * anyone out of it — the button is plainly available and the copy states facts.
 */
export default function DeleteAccountScreen() {
  const t = useT();
  const router = useRouter();
  const online = useOnline();
  const { user, expire } = useAuth();

  const [confirmation, setConfirmation] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirmed = isDeletionConfirmed(confirmation);

  const onDelete = async () => {
    if (!confirmed || submitting) return;
    setSubmitting(true);
    setError(null);

    const outcome = await deleteAccount();

    if (outcome.kind === 'deleted') {
      // The local scrub already happened inside deleteAccount. This drops the in-memory
      // session so the UI cannot render a stale signed-in state on the way out.
      expire();
      Alert.alert(t('mobileAccount.delete.doneTitle'), t('mobileAccount.delete.doneBody'), [
        { text: t('mobileAccount.common.ok'), onPress: () => router.replace('/(tabs)') },
      ]);
      return;
    }

    setSubmitting(false);
    setError(outcome.message);
  };

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar title={t('mobileAccount.delete.title')} />

      <ScrollView
        automaticallyAdjustKeyboardInsets
        contentContainerClassName="gap-5 px-5 pb-8 pt-2"
        keyboardShouldPersistTaps="handled"
      >
        <View className="flex-row items-start gap-3 rounded-card bg-critical-tint px-4 py-3">
          <Ionicons name="warning-outline" size={18} color="#B51D29" />
          <Text variant="ui" tone="danger" className="flex-1 font-semibold">
            {t('mobileAccount.delete.permanent')}
          </Text>
        </View>

        <View className="gap-2">
          <Text variant="title3" accessibilityRole="header">
            {t('storefront.profile.deleteFactsHeading')}
          </Text>
          <Card className="gap-3">
            <Consequence
              icon="close-circle-outline"
              title={t('mobileAccount.delete.signedOutTitle')}
              detail={t('mobileAccount.delete.signedOutDetail')}
            />
            <Consequence
              icon="ticket-outline"
              title={t('mobileAccount.delete.ticketsTitle')}
              detail={t('mobileAccount.delete.ticketsDetail')}
            />
            <Consequence
              icon="phone-portrait-outline"
              title={t('mobileAccount.delete.cacheTitle')}
              detail={t('mobileAccount.delete.cacheDetail')}
            />
            <Consequence
              icon="notifications-off-outline"
              title={t('mobileAccount.delete.notificationsTitle')}
              detail={t('mobileAccount.delete.notificationsDetail')}
            />
            <Consequence
              icon="receipt-outline"
              title={t('mobileAccount.delete.recordsTitle')}
              detail={t('mobileAccount.delete.recordsDetail')}
            />
          </Card>
        </View>

        {user?.email ? (
          <Text variant="footnote" tone="muted">
            {t('mobileAccount.delete.forEmail', { email: user.email })}
          </Text>
        ) : null}

        <View className="gap-2">
          <Field
            label={t('storefront.profile.deleteConfirmLabel', { word: deletionConfirmationWord() })}
            value={confirmation}
            onChangeText={setConfirmation}
            autoCapitalize="characters"
            autoCorrect={false}
            editable={!submitting}
            error={error ?? undefined}
            hint={t('mobileAccount.delete.hint')}
          />
        </View>

        <Button
          label={t('storefront.profile.deleteSubmit')}
          variant="danger"
          size="lg"
          disabled={!confirmed || !online}
          loading={submitting}
          onPress={() => void onDelete()}
        />
        {!online ? (
          <Text variant="footnote" tone="muted" className="text-center">
            {t('mobileAccount.delete.needConnection')}
          </Text>
        ) : null}

        <Button
          label={t('storefront.profile.deleteCancel')}
          variant="ghost"
          onPress={() => router.back()}
        />
      </ScrollView>
    </Screen>
  );
}

function Consequence({
  icon,
  title,
  detail,
}: {
  icon: keyof typeof import('@expo/vector-icons').Ionicons.glyphMap;
  title: string;
  detail: string;
}) {
  const { colors } = useTheme();
  return (
    <View className="flex-row items-start gap-2.5">
      <Ionicons name={icon} size={18} color={colors.textMuted} />
      <View className="flex-1 gap-0.5">
        <Text variant="subhead" className="font-semibold">
          {title}
        </Text>
        <Text variant="footnote" tone="muted">
          {detail}
        </Text>
      </View>
    </View>
  );
}
