import { Alert } from 'react-native';
import { useRouter } from 'expo-router';
import { IconButton } from '@/ui';
import { useT } from '@/i18n';
import { useAuth } from '@/hooks/use-auth';
import { useIsSaved, useToggleSaved } from './api';

/**
 * The heart on the event screen. Signed in, it saves the event to the account (so it is in the
 * website's Saved list too). A guest has no account to save to, so it offers to sign in instead
 * of pretending to save something that would be lost.
 */
export function SaveEventButton({ eventId }: { eventId: string }) {
  const t = useT();
  const router = useRouter();
  const { isAuthenticated } = useAuth();
  const saved = useIsSaved(eventId);
  const toggle = useToggleSaved();

  return (
    <IconButton
      icon={saved ? 'heart' : 'heart-outline'}
      accessibilityLabel={saved ? t('mobileAccount.saved.remove') : t('mobileAccount.saved.save')}
      tone="outlined"
      size={20}
      onPress={() => {
        if (!isAuthenticated) {
          Alert.alert(t('mobileAccount.saved.signInTitle'), t('mobileAccount.saved.signInBody'), [
            { text: t('mobileAccount.common.notNow'), style: 'cancel' },
            { text: t('common.action.signIn'), onPress: () => router.push('/(auth)/login') },
          ]);
          return;
        }
        toggle.mutate({ eventId, save: !saved });
      }}
    />
  );
}
