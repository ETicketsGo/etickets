import { useEffect, useMemo, useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { askForPushAfterBooking } from '@/services/push-registration';
import { EmptyState, ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { Badge, Button, Card, Eyebrow, Text } from '@/ui';
import { formatEventWhen, formatMoney } from '@/services/locale';
import { shouldPollTickets, TICKET_POLL_INTERVAL_MS, useBooking } from '@/features/bookings/api';
import { useOfflineTickets } from '@/features/bookings/use-offline-tickets';
import { OfflineTicketNotice } from '@/features/bookings/offline-notice';
import {
  amountLabel,
  bookingStatusLabel,
  bookingTone,
  addOnItems,
  bundleItems,
  cancelledShow,
  ticketCount,
} from '@/features/bookings/schema';
import {
  canShare,
  gaveAway,
  isTransferable,
  mayShowCode,
  passState,
  TRANSFER_COPY,
} from '@/features/bookings/transfer';
import { TransferSheet } from '@/features/bookings/transfer-sheet';
import { isUnreachable } from '@/services/errors';
import { useNow } from '@/hooks/use-now';
import { useT } from '@/i18n';
import type { CachedTicket } from '@/services/ticket-cache';
import { TicketQr } from '@/features/bookings/ticket-qr';
import { GoogleWalletButton } from '@/features/bookings/google-wallet-button';
import { BookingManage } from '@/features/bookings/booking-manage';
import { isOnlineOnly } from '@/features/events/event-place';

/**
 * A single booking and the tickets in it.
 *
 * This is also where checkout lands after payment, and where the payment deep link
 * returns to. It deliberately re-reads the booking from the API rather than trusting
 * anything the payment flow said: a browser returning to the app proves the browser
 * closed, not that the charge settled, and the server's status is the only fact.
 */
export default function BookingScreen() {
  const t = useT();
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const online = useOnline();

  const bookingQuery = useBooking(id ?? '');
  const tickets = useOfflineTickets();

  const booking = bookingQuery.data;
  const confirmed = booking?.status.toUpperCase() === 'CONFIRMED';
  // The moment a person sees why updates matter: their first confirmed booking. Asked once.
  useEffect(() => {
    if (confirmed) void askForPushAfterBooking();
  }, [confirmed]);
  const pending = booking?.status.toUpperCase() === 'PENDING_PAYMENT';
  // True while the screen is still re-reading the booking by itself.
  const waitingForConfirmation = pending && bookingQuery.polling;
  const bookingTickets = useMemo(
    () => tickets.tickets.filter((ticket) => ticket.bookingId === id),
    [tickets.tickets, id],
  );

  // Tickets are issued a moment after confirmation. Ask again, for a while, until they appear.
  const [watchStartedAt] = useState(() => Date.now());
  const refetchTickets = tickets.refetch;
  const noTicketsYet = bookingTickets.length === 0;
  useEffect(() => {
    if (!shouldPollTickets(confirmed, noTicketsYet ? 0 : 1, watchStartedAt)) return;
    const timer = setInterval(() => {
      if (!shouldPollTickets(confirmed, noTicketsYet ? 0 : 1, watchStartedAt)) {
        clearInterval(timer);
        return;
      }
      refetchTickets();
    }, TICKET_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [confirmed, noTicketsYet, watchStartedAt, refetchTickets]);

  // Offline, React Query PAUSES the request rather than failing it, so it would stay
  // "pending" for ever and the screen would spin until signal returned.
  const paused = bookingQuery.isPending && bookingQuery.fetchStatus === 'paused';
  const unreachable = bookingQuery.isError || paused;
  // The booking itself cannot be read, but tickets saved on this device can still be
  // shown. Someone at a venue with no signal needs the code, not an error.
  const offlineOnly = unreachable && bookingTickets.length > 0;
  /*
    Tickets transferred TO this person: the booking is somebody else's, so the server will not
    show it, but the tickets are theirs and in their wallet. Shown on their own, without the
    "saved on this phone" notice, because they were just read from the server.
  */
  const heldOnly =
    offlineOnly &&
    online &&
    !tickets.fromCache &&
    bookingQuery.isError &&
    !isUnreachable(bookingQuery.error);
  const loading = (bookingQuery.isPending && !paused) || tickets.loading;

  const refresh = () => {
    void bookingQuery.refetch();
    tickets.refetch();
  };

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      {!online ? <OfflineBanner /> : null}

      <TopBar
        title={t('mobileBooking.detail.title')}
        // replace() lands here from checkout, so there may be nothing to go back to.
        onBack={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)/tickets'))}
      />

      {loading ? (
        <LoadingState label={t('mobileBooking.detail.loading')} />
      ) : offlineOnly ? (
        <ScrollView contentContainerClassName="gap-5 px-4 pb-10 pt-2">
          {heldOnly ? null : (
            <OfflineTicketNotice syncedAt={tickets.syncedAt} stale={tickets.stale} />
          )}
          {bookingTickets.map((ticket) => (
            <TicketPass key={ticket.id} ticket={ticket} />
          ))}
        </ScrollView>
      ) : unreachable ? (
        <ErrorState
          title={t('mobileBooking.detail.loadFailed')}
          message={
            online ? t('mobileBooking.detail.tryAgain') : t('mobileBooking.detail.offlineNotSaved')
          }
          onRetry={() => void bookingQuery.refetch()}
        />
      ) : !booking ? (
        <EmptyState
          icon="help-circle-outline"
          title={t('mobileBooking.detail.notFound')}
          message={t('mobileBooking.detail.notFoundBody')}
        />
      ) : (
        <ScrollView
          contentContainerClassName="gap-6 px-4 pb-10 pt-2"
          /*
            The refund sheet is a Modal, but React still routes its touches through this
            ScrollView. With the default ('never') the first tap on "Send request" while
            typing only closed the keyboard, and the request was never sent.
          */
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl refreshing={bookingQuery.isRefetching} onRefresh={refresh} />
          }
        >
          {tickets.fromCache ? (
            <OfflineTicketNotice syncedAt={tickets.syncedAt} stale={tickets.stale} />
          ) : null}

          <View className="gap-2">
            {/* A cancelled show leaves the booking CONFIRMED until the refund: say which. */}
            {cancelledShow(booking) ? (
              <Badge label={cancelledShow(booking)!.title} tone="error" />
            ) : (
              <Badge
                label={bookingStatusLabel(booking.status)}
                tone={bookingTone(booking.status)}
              />
            )}
            <Text variant="d1" accessibilityRole="header">
              {booking.event.title}
            </Text>
            <Text variant="body" tone="secondary">
              <Text variant="body" className="font-semibold">
                {formatEventWhen(booking.eventSession.startsAt, booking.timeZone ?? undefined)}
              </Text>
              {isOnlineOnly(booking.event)
                ? ` - ${t('common.online')}`
                : booking.event.venue?.name
                  ? ` - ${booking.event.venue.name}${booking.event.venue.city ? `, ${booking.event.venue.city}` : ''}`
                  : ''}
            </Text>
          </View>

          <CancelledShowCard booking={booking} />

          {pending ? (
            <Card tone="sunken" className="gap-1">
              <Text variant="card">{t('mobileBooking.status.PENDING_PAYMENT')}</Text>
              <Text variant="ui" tone="secondary">
                {waitingForConfirmation
                  ? t('mobileBooking.detail.waitingBody')
                  : t('mobileBooking.detail.notReceived')}
              </Text>
            </Card>
          ) : null}

          {bookingTickets.length > 0 ? (
            <View className="gap-4">
              {bookingTickets.map((ticket) => (
                <TicketPass
                  key={ticket.id}
                  ticket={ticket}
                  timeZone={booking.timeZone ?? undefined}
                />
              ))}
            </View>
          ) : booking.status.toUpperCase() === 'CONFIRMED' ? (
            <Card tone="sunken">
              <Text variant="ui" tone="secondary">
                {t('mobileBooking.detail.issuing')}
              </Text>
            </Card>
          ) : null}

          {booking.onlineAccess ? (
            <Card className="gap-3 p-5">
              <Eyebrow>{t('storefront.onlineJoin.heading')}</Eyebrow>
              <Text variant="ui" tone="secondary">
                {t('mobileBooking.detail.onlineBody')}
              </Text>
              <Button
                label={t('storefront.onlineJoin.join')}
                size="lg"
                accessibilityHint={t('mobileBooking.detail.joinHint')}
                onPress={() => void WebBrowser.openBrowserAsync(booking.onlineAccess!.joinUrl)}
              />
              {booking.onlineAccess.instructions ? (
                <View className="gap-1">
                  <Text variant="uiStrong">{t('mobileBooking.detail.howToJoin')}</Text>
                  <Text variant="ui" tone="secondary">
                    {booking.onlineAccess.instructions}
                  </Text>
                </View>
              ) : null}
              <Text variant="footnote" tone="muted">
                {t('mobileBooking.detail.linkPrivate')}
              </Text>
            </Card>
          ) : null}

          <BookingManage booking={booking} />

          <Card className="gap-3 p-5">
            <Eyebrow>{t('storefront.account.bookingDetails')}</Eyebrow>
            {booking.reference ? (
              <Row label={t('storefront.sharedTicket.reference')} value={booking.reference} />
            ) : null}
            <Row label={t('storefront.event.lineTickets')} value={String(ticketCount(booking))} />
            {addOnItems(booking).map((a, i) => (
              // Name and quantity only: an add-on has no all-in price, and the Total below is
              // what was charged, fees and tax included.
              <Row key={`${a.name}-${i}`} label={a.name} value={`x ${a.quantity}`} />
            ))}
            {bundleItems(booking).map((b, i) => (
              <Row key={`${b.name}-${i}`} label={b.name} value={`x ${b.quantity}`} />
            ))}
            <Row
              label={amountLabel(booking)}
              value={formatMoney(booking.totalMinor, booking.currency)}
            />
            <Row label={t('mobileBooking.detail.bookedBy')} value={booking.buyerName} />
          </Card>
        </ScrollView>
      )}
    </Screen>
  );
}

/**
 * A ticket as a pass: a stage card (the storefront's dark band), the event and the seat at
 * the top, the server-rendered code on a white plate, a perforation, then the serial and
 * the ticket's state. Only an ACTIVE ticket shows its code.
 */
function TicketPass({ ticket, timeZone }: { ticket: CachedTicket; timeZone?: string }) {
  const t = useT();
  const state = passState(ticket);
  const showCode = mayShowCode(ticket);
  const now = useNow(60_000);
  const online = useOnline();
  // The website's TRANSFER: only while this person holds it, it is active and the show is on.
  const canTransfer = online && isTransferable(ticket, now);
  // The website's Share (a view-only link) for the holder; the server refuses anybody else.
  const shareable = online && canShare(ticket);
  const [sheet, setSheet] = useState<'VIEW' | 'TRANSFER' | null>(null);
  // An online event has no place to print: its venue is the organizer's placeholder.
  const where = isOnlineOnly(ticket)
    ? t('common.online')
    : [ticket.venueName, ticket.cinemaName, ticket.screenName].filter(Boolean).join(' - ');

  return (
    <View className="overflow-hidden rounded-card bg-stage">
      <View className="gap-1 px-5 pb-4 pt-5">
        <Text variant="eyebrow" tone="goldOnStage">
          {ticket.ticketType}
        </Text>
        <Text variant="d3" tone="onStage" numberOfLines={2}>
          {ticket.event.title}
        </Text>
        <Text variant="meta" tone="onStage2">
          {formatEventWhen(ticket.startsAt, ticket.timezone ?? timeZone)}
          {where ? ` - ${where}` : ''}
        </Text>
        {ticket.seatLabel ? (
          <View className="mt-2 flex-row items-baseline gap-2">
            <Text variant="eyebrow" tone="onStage3">
              {t('storefront.sharedTicket.seat')}
            </Text>
            <Text variant="figureSm" tone="onStage">
              {ticket.seatLabel}
            </Text>
          </View>
        ) : null}
        {ticket.attendeeName ? (
          <Text variant="meta" tone="onStage3">
            {ticket.attendeeName}
          </Text>
        ) : null}
      </View>

      <View className="items-center px-5 pb-5">
        {showCode ? (
          <TicketQr ticket={ticket} />
        ) : (
          <View className="w-full items-center rounded-control bg-stage-surface px-4 py-8">
            <Text variant="ui" tone="onStage2" className="text-center">
              {cancelledShow(ticket)
                ? cancelledShow(ticket)!.noEntry
                : gaveAway(ticket) || ticket.status.toUpperCase() === 'TRANSFERRED'
                  ? t('mobileBooking.pass.transferred')
                  : ticket.status.toUpperCase() === 'CHECKED_IN'
                    ? t('mobileBooking.pass.used')
                    : t('mobileBooking.pass.cannotUse')}
            </Text>
          </View>
        )}
        {showCode ? (
          <View className="mt-4 w-full">
            <GoogleWalletButton ticketId={ticket.id} active />
          </View>
        ) : null}
        {shareable ? (
          <View className="mt-3 w-full flex-row gap-3">
            <View className="flex-1">
              <Button
                label={TRANSFER_COPY.shareButton}
                variant="secondary"
                icon="share-social-outline"
                accessibilityHint={t('mobileBooking.pass.shareHint')}
                onPress={() => setSheet('VIEW')}
              />
            </View>
            {canTransfer ? (
              <View className="flex-1">
                <Button
                  label={TRANSFER_COPY.button}
                  variant="secondary"
                  icon="swap-horizontal"
                  accessibilityHint={t('mobileBooking.pass.transferHint')}
                  onPress={() => setSheet('TRANSFER')}
                />
              </View>
            ) : null}
            <TransferSheet
              ticketId={ticket.id}
              eventTitle={ticket.event.title}
              visible={sheet !== null}
              initialPermission={sheet ?? 'VIEW'}
              canTransfer={canTransfer}
              onClose={() => setSheet(null)}
            />
          </View>
        ) : null}
      </View>

      {/* The perforation: two notches and a dashed rule, as a paper ticket has. */}
      <View className="flex-row items-center">
        <View className="-ml-3 h-6 w-6 rounded-full bg-paper" />
        <View className="flex-1 border-t border-dashed border-stage-line-strong" />
        <View className="-mr-3 h-6 w-6 rounded-full bg-paper" />
      </View>

      <View className="flex-row items-center justify-between px-5 pb-5 pt-3">
        <Text variant="meta" tone="onStage3" tabular>
          {ticket.serial}
        </Text>
        <View
          className={`rounded-full px-2.5 py-0.5 ${
            state.tone === 'success' ? 'bg-gold-on-ink' : 'bg-stage-sunken'
          }`}
        >
          <Text
            variant="meta"
            tone={state.tone === 'success' ? 'primary' : 'onStage2'}
            className="font-semibold"
          >
            {state.label}
          </Text>
        </View>
      </View>
    </View>
  );
}

/**
 * A cancelled show, said on the booking: what was cancelled, that the tickets cannot be used,
 * and where the refund stands - two separate facts. Nothing when the show goes ahead or the API
 * did not say (an older server), so the screen is then exactly as it was.
 */
function CancelledShowCard({ booking }: { booking: Parameters<typeof cancelledShow>[0] }) {
  const cancelled = cancelledShow(booking);
  if (!cancelled) return null;
  return (
    <Card tone="sunken" className="gap-1">
      <Text variant="card">{cancelled.title}</Text>
      <Text variant="ui" tone="secondary">
        {cancelled.noEntry}
      </Text>
      {cancelled.refund ? (
        <Text variant="uiStrong" className="mt-1">
          {cancelled.refund}
        </Text>
      ) : null}
    </Card>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text variant="ui" tone="secondary">
        {label}
      </Text>
      <Text variant="ui" className="flex-1 text-right font-medium" numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}
