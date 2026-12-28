import { Stack, useRouter } from 'expo-router';
import { Screen } from '@/components/screen';
import { EmptyState } from '@/components/states';
import { Button } from '@/ui';
import { useT } from '@/i18n';

/** A link to something that is not here: say so, and offer the way home. */
export default function NotFound() {
  const router = useRouter();
  const t = useT();
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <Screen>
        <EmptyState
          icon="compass-outline"
          title={t('mobile.notFound.title')}
          message={t('mobile.notFound.message')}
          action={
            <Button
              label={t('mobile.notFound.home')}
              fullWidth={false}
              onPress={() => router.replace('/(tabs)')}
            />
          }
        />
      </Screen>
    </>
  );
}
