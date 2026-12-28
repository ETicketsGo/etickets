import { useState } from 'react';
import { Alert, View } from 'react-native';
import { Badge, Button, Card, Eyebrow, Field, Sheet, Text } from '@/ui';
import { useNow } from '@/hooks/use-now';
import { useT } from '@/i18n';
import { formatEventWhen, formatMoney } from '@/services/locale';
import { messageForError } from '@/services/errors';
import { cancelledShow, type BookingDetail } from './schema';
import {
  refundStatusLabel,
  refundWindow,
  useBookingRefunds,
  useCancelUnpaid,
  useRequestRefund,
} from './refunds';

/**
 * "Cancel or refund" on the booking page: release an unpaid hold, ask for a refund while the
 * event's window is open, and follow any refund already asked for. Every decision is the
 * server's; this card offers only what the event declares and shows what the server says.
 */
/** What the API records for a free cancellation when the buyer gives no reason (as the web). */
export const FREE_CANCEL_REASON = 'Free tickets cancelled by the buyer';

export function BookingManage({ booking }: { booking: BookingDetail }) {
  const t = useT();
  const now = useNow(60_000);
  const status = booking.status.toUpperCase();
  /*
    A free booking has nothing to refund. The same request cancels its tickets at once, so
    it is offered as "Cancel tickets" with an optional reason, as on the web. It used to say
    "the money goes back the way you paid" and demand a reason for the organizer.
  */
  const free = booking.totalMinor <= 0 && !booking.payment;
  const tz = booking.timeZone ?? undefined;
  const refunds = useBookingRefunds(booking.id, status !== 'PENDING_PAYMENT');
  const cancel = useCancelUnpaid(booking.id);
  const request = useRequestRefund(booking.id);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const refundWin = refundWindow(
    {
      status,
      startsAt: booking.eventSession.startsAt,
      refundsEnabled: booking.event.refundsEnabled,
      refundCutoffHours: booking.event.refundCutoffHours,
      hasActiveTicket: booking.tickets.some(
        (ticket) => !ticket.status || ticket.status.toUpperCase() === 'ACTIVE',
      ),
    },
    now,
  );
  const open = (refunds.data ?? []).filter((r) =>
    ['REQUESTED', 'APPROVED', 'PROCESSING'].includes(r.status.toUpperCase()),
  );

  if (status === 'PENDING_PAYMENT') {
    return (
      <Card className="gap-3 p-5">
        <Eyebrow>{t('mobileBooking.manage.notGoing')}</Eyebrow>
        <Text variant="ui" tone="secondary">
          {t('mobileBooking.manage.releaseBody')}
        </Text>
        <Button
          label={t('mobileBooking.manage.release')}
          variant="secondary"
          loading={cancel.isPending}
          onPress={() =>
            Alert.alert(
              t('mobileBooking.manage.releaseTitle'),
              t('mobileBooking.manage.releaseConfirm'),
              [
                { text: t('mobileBooking.manage.keep'), style: 'cancel' },
                {
                  text: t('mobileBooking.manage.releaseAction'),
                  style: 'destructive',
                  onPress: () =>
                    cancel.mutate(undefined, {
                      onError: (err) =>
                        Alert.alert(t('mobileBooking.manage.releaseFailed'), messageForError(err)),
                    }),
                },
              ],
            )
          }
        />
      </Card>
    );
  }

  /*
    A cancelled show's refund is opened for the buyer, and the booking screen says where it
    stands. Offering "Ask for a refund" beside it invited a second request; the refunds already
    made are still listed.
  */
  const showOff = cancelledShow(booking) !== null;
  if ((refundWin.kind === 'not-applicable' || showOff) && (refunds.data ?? []).length === 0) {
    return null;
  }

  return (
    <Card className="gap-4 p-5">
      <Eyebrow>{t('mobileBooking.manage.title')}</Eyebrow>

      {(refunds.data ?? []).map((r) => {
        const s = refundStatusLabel(r.status);
        return (
          <View key={r.id} className="gap-1.5 rounded-control bg-sunken p-3">
            <View className="flex-row items-center justify-between gap-2">
              <Text variant="uiStrong">
                {r.amountMinor != null
                  ? formatMoney(r.amountMinor, r.currency ?? booking.currency)
                  : t('mobileBooking.manage.refundFallback')}
              </Text>
              <Badge label={s.label} tone={s.tone} />
            </View>
            <Text variant="meta" tone="muted">
              {t('mobileBooking.manage.asked', { when: formatEventWhen(r.createdAt, tz) })}
            </Text>
          </View>
        );
      })}

      {refundWin.kind === 'open' && open.length === 0 && !showOff ? (
        free ? (
          <>
            <Text variant="ui" tone="secondary">
              {t('mobileBooking.manage.freeBody', {
                when: formatEventWhen(refundWin.closesAt, tz),
              })}
            </Text>
            <Button
              label={t('mobileBooking.manage.cancelTickets')}
              variant="secondary"
              onPress={() => setAsking(true)}
            />
          </>
        ) : (
          <>
            <Text variant="ui" tone="secondary">
              {t('mobileBooking.manage.refundBody', {
                when: formatEventWhen(refundWin.closesAt, tz),
              })}
            </Text>
            <Button
              label={t('mobileBooking.manage.askRefund')}
              variant="secondary"
              onPress={() => setAsking(true)}
            />
          </>
        )
      ) : null}
      {refundWin.kind === 'closed' && !showOff ? (
        <Text variant="ui" tone="secondary">
          {t('mobileBooking.manage.closed', { when: formatEventWhen(refundWin.closedAt, tz) })}
        </Text>
      ) : null}
      {refundWin.kind === 'not-offered' && !showOff ? (
        <Text variant="ui" tone="secondary">
          {t('mobileBooking.manage.notOffered')}
        </Text>
      ) : null}
      {booking.event.refundPolicy ? (
        <Text variant="meta" tone="muted">
          {booking.event.refundPolicy}
        </Text>
      ) : null}

      <Sheet
        visible={asking}
        onClose={() => setAsking(false)}
        title={free ? t('mobileBooking.manage.cancelTickets') : t('mobileBooking.manage.askRefund')}
      >
        <View className="gap-4">
          <Field
            label={free ? t('mobileBooking.manage.whyCancel') : t('mobileBooking.manage.whyRefund')}
            value={reason}
            onChangeText={(text) => {
              setReason(text);
              setError(null);
            }}
            multiline
            minHeight={100}
            error={error ?? undefined}
            hint={t('mobileBooking.manage.reasonHint')}
          />
          <Button
            label={free ? t('mobileBooking.manage.cancelTickets') : t('mobileBooking.manage.send')}
            variant={free ? 'danger' : undefined}
            size="lg"
            loading={request.isPending}
            onPress={() => {
              const given = reason.trim().length >= 3;
              if (!given && !free) {
                setError(t('mobileBooking.manage.reasonRequired'));
                return;
              }
              request.mutate(given ? reason : FREE_CANCEL_REASON, {
                onSuccess: () => {
                  setAsking(false);
                  setReason('');
                },
                onError: (err) => setError(messageForError(err)),
              });
            }}
          />
        </View>
      </Sheet>
    </Card>
  );
}
