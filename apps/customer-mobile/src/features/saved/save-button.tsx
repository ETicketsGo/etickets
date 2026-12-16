import { Alert } from 'react-native';
import { useRouter } from 'expo-router';
import { IconButton } from '@/ui';
import { useAuth } from '@/hooks/use-auth';
import { useIsSaved, useToggleSaved } from './api';

/**
 * The heart on the event screen. Signed in, it saves the event to the account (so it is in the
 * website's Saved list too). A guest has no account to save to, so it offers to sign in instead
 * of pretending to save something that would be lost.
 */
export function SaveEventButton({ eventId }: { eventId: string }) {
  const router = useRouter();
  const { isAuthenticated } = useAuth();
  const saved = useIsSaved(eventId);
  const toggle = useToggleSaved();

  return (
    <IconButton
      icon={saved ? 'heart' : 'heart-outline'}
      accessibilityLabel={saved ? 'Remove from saved events' : 'Save this event'}
      tone="outlined"
      size={20}
      onPress={() => {
        if (!isAuthenticated) {
          Alert.alert('Sign in to save events', 'Saved events are kept on your account.', [
            { text: 'Not now', style: 'cancel' },
            { text: 'Sign in', onPress: () => router.push('/(auth)/login') },
          ]);
          return;
        }
        toggle.mutate({ eventId, save: !saved });
      }}
    />
  );
}
