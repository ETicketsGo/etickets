import { useState } from 'react';
import { Alert, Pressable, Share, View } from 'react-native';
import { Image } from 'expo-image';
import { Button, Chip, Sheet, Text, haptics } from '@/ui';
import { messageForError } from '@/services/errors';
import { useT } from '@/i18n';
import {
  activeLinkLine,
  DEFAULT_SHARE_EXPIRY,
  pendingShares,
  SHARE_EXPIRIES,
  SHARE_PERMISSIONS,
  type SharePermission,
  shareMessage,
  TRANSFER_COPY,
  type ShareCreated,
  type ShareExpiry,
} from './transfer';
import { useCreateShareLink, useRevokeShare, useShareActivity } from './transfer-api';

/**
 * The website's Share dialog: TRANSFER opens it on "Transfer ownership", Share on "View only".
 * Transfer is offered only while the ticket can still be given away.
 *
 * Step one: how long the link lasts, the links still waiting (each can be revoked), Cancel or
 * Create link. Step two: the link, a way to send it, a QR the other person can scan, and the
 * website's warning that accepting replaces this person's QR. Creating the link is the
 * confirmation: nothing changes hands until somebody opens it and accepts.
 */
export function TransferSheet({
  ticketId,
  eventTitle,
  visible,
  onClose,
  initialPermission,
  canTransfer,
}: {
  ticketId: string;
  eventTitle: string;
  visible: boolean;
  onClose: () => void;
  initialPermission: SharePermission;
  canTransfer: boolean;
}) {
  const t = useT();
  // Read through the language in use: the copy is looked up on each render.
  const T = TRANSFER_COPY;
  const [expiry, setExpiry] = useState<ShareExpiry>(DEFAULT_SHARE_EXPIRY);
  const [permission, setPermission] = useState<SharePermission>(initialPermission);
  const [opened, setOpened] = useState(false);
  // Each time the sheet opens it starts on the choice of the button that opened it.
  if (visible !== opened) {
    setOpened(visible);
    if (visible) setPermission(canTransfer ? initialPermission : 'VIEW');
  }
  const offered: SharePermission[] = canTransfer ? ['VIEW', 'TRANSFER'] : ['VIEW'];
  const [created, setCreated] = useState<ShareCreated | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shares = useShareActivity(ticketId, visible);
  const create = useCreateShareLink(ticketId);
  const revoke = useRevokeShare(ticketId);

  const reset = () => {
    setCreated(null);
    setError(null);
  };
  const close = () => {
    reset();
    setExpiry(DEFAULT_SHARE_EXPIRY);
    onClose();
  };

  const onCreate = () => {
    setError(null);
    create.mutate(
      { permission, expiry },
      {
        onSuccess: (res) => {
          haptics.success();
          setCreated(res);
        },
        onError: (e) => {
          haptics.error();
          setError(messageForError(e));
        },
      },
    );
  };

  const onRevoke = (shareId: string) => {
    setError(null);
    revoke.mutate(shareId, {
      onSuccess: () => Alert.alert(T.revokedToast),
      onError: (e) => setError(messageForError(e)),
    });
  };

  const send = () => {
    if (!created) return;
    void Share.share({ message: shareMessage(eventTitle, created.shareUrl) }).catch(
      () => undefined,
    );
  };

  const waiting = pendingShares(shares.data?.shares ?? []);

  return (
    <Sheet visible={visible} onClose={close} title={T.title}>
      {created ? (
        <View className="gap-4">
          <Text variant="uiStrong" accessibilityLiveRegion="polite">
            {T.createdToast}
          </Text>
          <View className="gap-1">
            <Text variant="meta" tone="muted">
              {T.linkLabel}
            </Text>
            <Text
              variant="meta"
              selectable
              className="rounded-control bg-sunken px-3 py-2 font-mono"
              numberOfLines={2}
            >
              {created.shareUrl}
            </Text>
          </View>
          <Button label={T.share} icon="share-social-outline" onPress={send} />
          {created.qrDataUrl?.startsWith('data:image') ? (
            <View className="items-center gap-1.5">
              <Text variant="meta" tone="secondary">
                {T.scanHint}
              </Text>
              <View className="rounded-control bg-white p-2">
                <Image
                  source={{ uri: created.qrDataUrl }}
                  style={{ width: 160, height: 160 }}
                  contentFit="contain"
                  accessibilityLabel={t('mobileBooking.qr.shareQr')}
                />
              </View>
            </View>
          ) : null}
          <Text variant="meta" tone="secondary">
            {SHARE_PERMISSIONS[created.permission === 'TRANSFER' ? 'TRANSFER' : 'VIEW'].note}
          </Text>
          <View className="flex-row justify-between gap-3">
            <Button label={T.newLink} variant="secondary" fullWidth={false} onPress={reset} />
            <Button label={T.done} fullWidth={false} onPress={close} />
          </View>
        </View>
      ) : (
        <View className="gap-4">
          <View className="gap-2">
            <Text variant="uiStrong">{T.whatCan}</Text>
            <View className="gap-2" accessibilityRole="radiogroup">
              {offered.map((p) => {
                const on = permission === p;
                return (
                  <Pressable
                    key={p}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                    onPress={() => setPermission(p)}
                    className={`gap-0.5 rounded-control p-3 ${
                      on ? 'border-2 border-ink bg-sunken' : 'border border-border-strong'
                    }`}
                  >
                    <Text variant="uiStrong">{SHARE_PERMISSIONS[p].label}</Text>
                    <Text variant="meta" tone="secondary">
                      {SHARE_PERMISSIONS[p].hint}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View className="gap-2">
            <Text variant="uiStrong">{T.expires}</Text>
            <View className="flex-row flex-wrap gap-2" accessibilityRole="radiogroup">
              {SHARE_EXPIRIES.map((x) => (
                <Chip
                  key={x.value}
                  label={x.label}
                  selected={expiry === x.value}
                  onPress={() => setExpiry(x.value)}
                />
              ))}
            </View>
          </View>

          {waiting.length > 0 ? (
            <View className="gap-1.5">
              <Text variant="uiStrong">{T.activeLinks}</Text>
              {waiting.map((s) => (
                <View
                  key={s.id}
                  className="flex-row items-center justify-between gap-2 rounded-control border border-border px-3 py-1"
                >
                  <Text variant="meta" tone="secondary" className="flex-1">
                    {activeLinkLine(s)}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${T.revoke} ${activeLinkLine(s)}`}
                    disabled={revoke.isPending}
                    onPress={() => onRevoke(s.id)}
                    className="min-h-11 justify-center px-2"
                  >
                    <Text variant="uiStrong" tone="danger">
                      {T.revoke}
                    </Text>
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}

          {error ? (
            <Text variant="ui" tone="danger" accessibilityRole="alert">
              {error}
            </Text>
          ) : null}

          <View className="flex-row justify-end gap-3">
            <Button label={T.cancel} variant="secondary" fullWidth={false} onPress={close} />
            <Button
              label={T.create}
              fullWidth={false}
              loading={create.isPending}
              onPress={onCreate}
            />
          </View>
        </View>
      )}
    </Sheet>
  );
}
