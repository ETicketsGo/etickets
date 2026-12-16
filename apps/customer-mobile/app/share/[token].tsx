import { ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Image } from 'expo-image';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { useAuth } from '@/hooks/use-auth';
import { Badge, Button, Card, Text, haptics } from '@/ui';
import { formatEventWhen } from '@/services/locale';
import { useT } from '@/i18n';
import { messageForError } from '@/services/errors';
import {
  SHARED_TICKET_COPY as S,
  sharedPermissionBadge,
  sharedPlace,
  shareTokenSchema,
} from '@/features/bookings/transfer';
import { useAcceptTransfer, useResolveShare } from '@/features/bookings/transfer-api';

/**
 * The recipient's view of a share link: the website's /share/<token> page.
 *
 * Anybody with the link may read what it grants (no sign-in). A transfer link offers "Accept
 * ownership", which needs an account: signed out, the button says "Sign in to accept" and opens
 * sign-in, which returns here. Accepting moves the ticket to this account with a fresh QR, and
 * the wallet opens.
 */
export default function SharedTicketScreen() {
  const t = useT();
  const { token: raw } = useLocalSearchParams<{ token: string }>();
  const router = useRouter();
  const online = useOnline();
  const { isAuthenticated } = useAuth();
  const parsed = shareTokenSchema.safeParse(raw ?? '');
  const token = parsed.success ? parsed.data : '';
  const share = useResolveShare(token);
  const accept = useAcceptTransfer(token);

  const back = () => (router.canGoBack() ? router.back() : router.replace('/(tabs)'));

  const onAccept = () => {
    if (!isAuthenticated) {
      router.push('/(auth)/login');
      return;
    }
    accept.mutate(undefined, {
      onSuccess: () => {
        haptics.success();
        router.replace('/(tabs)/tickets');
      },
      onError: () => haptics.error(),
    });
  };

  const unavailable = !parsed.success || share.isError;

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar onBack={back} />
      {!online ? <OfflineBanner /> : null}

      {!unavailable && share.isPending ? (
        <LoadingState label={`${t('common.state.loading')}...`} />
      ) : unavailable || !share.data ? (
        <View className="flex-1 items-center justify-center gap-3 px-6">
          <Text variant="d2" accessibilityRole="header" className="text-center">
            {S.unavailableTitle}
          </Text>
          {share.error ? (
            <Text variant="body" tone="secondary" className="text-center">
              {messageForError(share.error)}
            </Text>
          ) : null}
          <Button
            label={S.browseEvents}
            variant="secondary"
            fullWidth={false}
            onPress={() => router.replace('/(tabs)')}
          />
        </View>
      ) : (
        <ScrollView contentContainerClassName="gap-5 px-4 pb-10 pt-2">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Badge label={S.sharedWithYou} tone="neutral" />
            <Text variant="meta" tone="muted">
              {sharedPermissionBadge(share.data.permission)}
            </Text>
          </View>

          <View className="gap-1">
            <Text variant="d1" accessibilityRole="header">
              {share.data.resource.title}
            </Text>
            {share.data.resource.subtitle ? (
              <Text variant="body" tone="secondary">
                {share.data.resource.subtitle}
              </Text>
            ) : null}
          </View>

          {share.data.qrDataUrl?.startsWith('data:image') ? (
            // Guest access only: the server sends the live QR for no other kind of link.
            <View className="items-center gap-2">
              <View className="rounded-control bg-white p-3">
                <Image
                  source={{ uri: share.data.qrDataUrl }}
                  style={{ width: 208, height: 208 }}
                  contentFit="contain"
                  accessibilityLabel={t('storefront.sharedTicket.qrAlt')}
                />
              </View>
              <Text variant="meta" tone="secondary">
                {S.showAtGate}
              </Text>
            </View>
          ) : share.data.permission === 'VIEW' ? (
            <Card tone="sunken">
              <Text variant="meta" tone="secondary" className="text-center">
                {S.qrHidden}
              </Text>
            </Card>
          ) : null}

          <Card className="gap-2 p-5">
            {share.data.resource.seatLabel ? (
              <Row label={S.seat} value={share.data.resource.seatLabel} />
            ) : null}
            {sharedPlace(share.data.resource) ? (
              <Row label={S.where} value={sharedPlace(share.data.resource) ?? ''} />
            ) : null}
            {share.data.resource.startsAt ? (
              <Row
                label={S.when}
                value={formatEventWhen(
                  share.data.resource.startsAt,
                  share.data.resource.timeZone ?? undefined,
                )}
              />
            ) : null}
            {share.data.resource.reference ? (
              <Row label={S.reference} value={share.data.resource.reference} />
            ) : null}
          </Card>

          {share.data.canTransfer ? (
            <Card tone="sunken" className="gap-2">
              <Text variant="uiStrong">{S.takeOwnership}</Text>
              <Text variant="meta" tone="secondary">
                {S.acceptHint}
              </Text>
              {accept.isError ? (
                <Text variant="ui" tone="danger" accessibilityRole="alert">
                  {messageForError(accept.error)}
                </Text>
              ) : null}
              <Button
                label={isAuthenticated ? S.accept : S.signInToAccept}
                size="lg"
                className="mt-1"
                loading={accept.isPending}
                disabled={!online}
                onPress={onAccept}
              />
            </Card>
          ) : null}
        </ScrollView>
      )}
    </Screen>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-baseline justify-between gap-4">
      <Text variant="eyebrow" tone="muted">
        {label}
      </Text>
      <Text variant="ui" className="flex-1 text-right font-medium" numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}
