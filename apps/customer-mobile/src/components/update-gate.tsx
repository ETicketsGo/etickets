import { useEffect } from 'react';
import { AppState, Linking, Modal, View } from 'react-native';
import { Button, Sheet, Text } from '@/ui';
import {
  checkForUpdate,
  dismissOptionalUpdate,
  useUpdateStore,
} from '@/services/app-version-check';
import { useT } from '@/i18n';

function openStore(url: string) {
  void Linking.openURL(url).catch(() => undefined);
}

/**
 * The update prompts. Renders nothing unless the API said this build is too old.
 *  - blocked: a full screen with one button, no way to dismiss (Android back does nothing)
 *  - optional: a sheet the customer can close; closing is remembered for that version
 */
export function UpdateGate() {
  const decision = useUpdateStore((s) => s.decision);
  const t = useT();

  useEffect(() => {
    void checkForUpdate(true);
    const sub = AppState.addEventListener('change', (s) => {
      // A blocked app re-checks every time it comes back, so turning the kill switch off (or the
      // person updating) releases it at once instead of after the 6 hour spacing.
      if (s === 'active') {
        void checkForUpdate(useUpdateStore.getState().decision.kind === 'blocked');
      }
    });
    return () => sub.remove();
  }, []);

  if (decision.kind === 'blocked') {
    return (
      <Modal visible animationType="fade" statusBarTranslucent onRequestClose={() => undefined}>
        <View className="flex-1 items-center justify-center bg-background-surface px-6">
          <Text variant="d3" accessibilityRole="header" className="text-center">
            {t('mobile.update.blockedTitle')}
          </Text>
          <Text tone="secondary" className="mt-3 text-center">
            {decision.message ?? t('mobile.update.blockedMessage')}
          </Text>
          <Button
            label={t('mobile.update.update')}
            fullWidth
            className="mt-8"
            onPress={() => openStore(decision.storeUrl)}
          />
        </View>
      </Modal>
    );
  }

  if (decision.kind === 'optional') {
    const close = () => void dismissOptionalUpdate(decision.latestVersion);
    return (
      <Sheet visible onClose={close} title={t('mobile.update.optionalTitle')}>
        <Text tone="secondary">{decision.message ?? t('mobile.update.optionalMessage')}</Text>
        <View className="mt-4 gap-2">
          <Button
            label={t('mobile.update.update')}
            fullWidth
            onPress={() => openStore(decision.storeUrl)}
          />
          <Button label={t('mobile.update.notNow')} variant="quiet" fullWidth onPress={close} />
        </View>
      </Sheet>
    );
  }

  return null;
}
