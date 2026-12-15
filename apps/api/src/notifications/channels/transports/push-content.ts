import { NotificationType } from '@eticketsgo/shared-types';
import { RenderedNotification } from '../notification-channel.interface';

/**
 * What a push carries: a lock-screen text and the few ids the app needs to open the right
 * screen when it is tapped.
 *
 * ── WHY IT IS NOT JUST THE EMAIL BODY ──────────────────────────────────────────────
 * The notification's `body` is written for an email or the inbox. For a confirmed booking it
 * holds the booking reference, the seat labels and a guest access link, and a lock screen
 * shows it to whoever is holding the phone. docs/NOTIFICATIONS.md bans exactly that, so a push
 * gets a fixed short sentence per type instead, and the subject as its title (subjects name an
 * event at most).
 *
 * ── WHY `data` IS AN ALLOW-LIST ────────────────────────────────────────────────────
 * The payload of a feedback request holds five signed rating links and an unsubscribe link, a
 * booking confirmation holds the guest link. Copying the payload to the device would put
 * bearer credentials into Expo's servers and the phone's notification store. Only the ids
 * below are ever sent, and the app re-reads everything else from the API.
 */
export interface PushContent {
  title: string;
  body: string;
  data: Record<string, string>;
}

/** Types whose tap opens the booking (and the tickets in it). */
const BOOKING_TYPES: ReadonlySet<string> = new Set([
  NotificationType.BOOKING_CONFIRMED,
  NotificationType.BOOKING_CANCELLED,
  NotificationType.EVENT_REMINDER,
  NotificationType.SHOW_CANCELLED,
  NotificationType.SHOW_CHANGED,
  NotificationType.REFUND_REQUESTED,
  NotificationType.REFUND_COMPLETED,
  NotificationType.LATE_PAYMENT_UPDATE,
  NotificationType.PAYMENT_FAILED,
]);

/** Fixed lock-screen sentences. Nothing personal, nothing that works as a credential. */
const BODY: Partial<Record<NotificationType, { en: string; fr: string }>> = {
  [NotificationType.BOOKING_CONFIRMED]: {
    en: 'Open the app to see your tickets.',
    fr: "Ouvrez l'application pour voir vos billets.",
  },
  [NotificationType.EVENT_REMINDER]: {
    en: 'Your tickets are ready in the app.',
    fr: "Vos billets sont prets dans l'application.",
  },
  [NotificationType.SHOW_CANCELLED]: {
    en: 'Open the app for details and your refund.',
    fr: "Ouvrez l'application pour les details et votre remboursement.",
  },
  [NotificationType.SHOW_CHANGED]: {
    en: 'Open the app to see the new time.',
    fr: "Ouvrez l'application pour voir le nouvel horaire.",
  },
  [NotificationType.REFUND_REQUESTED]: {
    en: 'Open the app to see where it stands.',
    fr: "Ouvrez l'application pour voir son etat.",
  },
  [NotificationType.REFUND_COMPLETED]: {
    en: 'Open the app for the details.',
    fr: "Ouvrez l'application pour les details.",
  },
  [NotificationType.FEEDBACK_REQUEST]: {
    en: 'Tell us how it went. It takes a moment.',
    fr: 'Dites-nous comment cela sest passe. Cela prend un instant.',
  },
};

/** An id or slug as the API issues them. Anything else is not forwarded. */
const SAFE = /^[A-Za-z0-9][A-Za-z0-9-]{0,119}$/;

function pick(payload: Record<string, unknown> | undefined, key: string): string | undefined {
  const v = payload?.[key];
  return typeof v === 'string' && SAFE.test(v) ? v : undefined;
}

export function pushContent(msg: RenderedNotification): PushContent {
  const p = msg.payload ?? {};
  const data: Record<string, string> = { type: msg.type };

  const bookingId = pick(p, 'bookingId');
  const eventId = pick(p, 'eventId');
  const eventSlug = pick(p, 'eventSlug');
  if (bookingId) data.bookingId = bookingId;
  if (eventId) data.eventId = eventId;
  if (eventSlug) data.eventSlug = eventSlug;

  // The route the app opens, as a path in its own deep-link grammar (etickets://<path>).
  if (BOOKING_TYPES.has(msg.type) && bookingId) data.path = `booking/${bookingId}`;
  else if (msg.type === NotificationType.FEEDBACK_REQUEST && eventSlug) {
    data.path = `event/${eventSlug}`;
  }

  const fixed = BODY[msg.type as NotificationType];
  const body = fixed ? (msg.locale?.toLowerCase().startsWith('fr') ? fixed.fr : fixed.en) : '';
  return { title: msg.subject, body, data };
}
