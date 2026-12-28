import { useEffect, useRef } from 'react';
import * as Notifications from 'expo-notifications';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { env } from '@/services/env';
import { pushBookingId, pushTapUrl } from '@/services/push-tap';
import { pushVisit, rememberVisitSource } from '@/services/visit-source';
import { openAppLink } from '@/hooks/use-deep-links';
import { bookingKeys } from '@/features/bookings/api';
import { refundKeys } from '@/features/bookings/refunds';

/**
 * Re-read the booking a push is about. The push says something changed (refunded, moved,
 * cancelled); whatever the app already holds for that booking is now out of date, and a
 * booking screen that is already open would otherwise keep showing it.
 */
function refreshBooking(queryClient: QueryClient, data: unknown) {
  const bookingId = pushBookingId(data);
  if (!bookingId) return;
  void queryClient.invalidateQueries({ queryKey: bookingKeys.detail(bookingId) });
  void queryClient.invalidateQueries({ queryKey: refundKeys.forBooking(bookingId) });
  void queryClient.invalidateQueries({ queryKey: bookingKeys.list() });
  void queryClient.invalidateQueries({ queryKey: bookingKeys.tickets() });
}

/**
 * Open the right screen when a push notification is tapped, and refresh the booking it is
 * about when one arrives or is tapped.
 *
 * Warm: the app was running or in the background, so a response listener fires. Cold: the tap
 * is what launched the app, so the last response is read once at start. The same tap can be
 * reported by both, so each notification is handled once by its request identifier.
 *
 * It sits next to useDeepLinks and hands over to it, so a booking link tapped while signed out
 * waits for sign-in instead of being lost. Off in a build with no push credential: nothing can
 * have been delivered there.
 */
export function usePushTaps() {
  const handled = useRef(new Set<string>());
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!env.pushEnabled) return;

    const handle = (response: Notifications.NotificationResponse | null | undefined) => {
      if (!response) return;
      const id = response.notification.request.identifier;
      if (handled.current.has(id)) return;
      handled.current.add(id);
      const data = response.notification.request.content.data;
      refreshBooking(queryClient, data);
      // A follower push: a booking made for this event on this visit is tagged `push`.
      const visit = pushVisit(data);
      if (visit) rememberVisitSource(visit.slug, visit.source);
      const url = pushTapUrl(data);
      if (url) openAppLink(url);
    };

    void Notifications.getLastNotificationResponseAsync()
      .then(handle)
      .catch(() => undefined);
    const tapSub = Notifications.addNotificationResponseReceivedListener(handle);
    // Arrived while the app is open: refresh now, so the screen is right before any tap.
    const receivedSub = Notifications.addNotificationReceivedListener((notification) =>
      refreshBooking(queryClient, notification.request.content.data),
    );
    return () => {
      tapSub.remove();
      receivedSub.remove();
    };
  }, [queryClient]);
}
