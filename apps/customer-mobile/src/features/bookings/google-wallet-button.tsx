import { useState } from 'react';
import { Linking, Platform } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { Button } from '@/ui';
import { getParsed } from '@/services/http';
import { useT } from '@/i18n';

const providersSchema = z.object({
  providers: z.array(z.object({ provider: z.string(), status: z.string() })),
});
const linkSchema = z.object({ saveUrl: z.string().url() });

/** True only when the API reports Google Wallet as configured. Anything else hides the button. */
export function googleWalletConfigured(data: z.infer<typeof providersSchema> | undefined): boolean {
  return !!data?.providers.some((p) => p.provider === 'google' && p.status === 'configured');
}

/**
 * "Save to Google Wallet" for an active ticket on Android. Renders nothing when Google Wallet is
 * not configured (the API says so), so there is never a button that cannot work. The save link
 * is signed by the API; the app only opens it.
 */
export function GoogleWalletButton({ ticketId, active }: { ticketId: string; active: boolean }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const enabled = Platform.OS === 'android' && active;
  const providers = useQuery({
    queryKey: ['wallet-providers'],
    queryFn: () => getParsed('/wallet/providers', providersSchema),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });

  if (!enabled || !googleWalletConfigured(providers.data)) return null;

  const save = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const { saveUrl } = await getParsed(`/wallet/tickets/${ticketId}/google`, linkSchema);
      await Linking.openURL(saveUrl);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      label={failed ? t('mobileBooking.wallet.failed') : t('mobileBooking.wallet.save')}
      variant="secondary"
      icon="wallet-outline"
      loading={busy}
      onPress={save}
    />
  );
}
