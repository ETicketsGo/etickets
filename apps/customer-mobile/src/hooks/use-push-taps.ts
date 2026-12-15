import { useEffect, useRef } from 'react';
import * as Notifications from 'expo-notifications';
import { env } from '@/services/env';
import { pushTapUrl } from '@/services/push-tap';
import { openAppLink } from '@/hooks/use-deep-links';

/**
 * Open the right screen when a push notification is tapped.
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

  useEffect(() => {
    if (!env.pushEnabled) return;

    const handle = (response: Notifications.NotificationResponse | null | undefined) => {
      if (!response) return;
      const id = response.notification.request.identifier;
      if (handled.current.has(id)) return;
      handled.current.add(id);
      const url = pushTapUrl(response.notification.request.content.data);
      if (url) openAppLink(url);
    };

    void Notifications.getLastNotificationResponseAsync()
      .then(handle)
      .catch(() => undefined);
    const sub = Notifications.addNotificationResponseReceivedListener(handle);
    return () => sub.remove();
  }, []);
}
