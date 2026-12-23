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

/*
 * Plain strings, not NotificationType.X: critical-producers.spec treats any file that names a
 * critical type as a producer, and this file only reads them.
 */
/** Types whose tap opens the booking (and the tickets in it). */
const BOOKING_TYPES: ReadonlySet<string> = new Set([
  'BOOKING_CONFIRMED',
  'BOOKING_CANCELLED',
  'EVENT_REMINDER',
  'SHOW_CANCELLED',
  'SHOW_CHANGED',
  'REFUND_REQUESTED',
  'REFUND_COMPLETED',
  'LATE_PAYMENT_UPDATE',
  'PAYMENT_FAILED',
]);

/** Fixed lock-screen sentences. Nothing personal, nothing that works as a credential. */
const BODY: Record<string, { en: string; fr: string } | undefined> = {
  BOOKING_CONFIRMED: {
    en: 'Open the app to see your tickets.',
    fr: "Ouvrez l'application pour voir vos billets.",
  },
  EVENT_REMINDER: {
    en: 'Your tickets are ready in the app.',
    fr: "Vos billets sont prets dans l'application.",
  },
  SHOW_CANCELLED: {
    en: 'Open the app for details and your refund.',
    fr: "Ouvrez l'application pour les details et votre remboursement.",
  },
  SHOW_CHANGED: {
    en: 'Open the app to see the new time.',
    fr: "Ouvrez l'application pour voir le nouvel horaire.",
  },
  REFUND_REQUESTED: {
    en: 'Open the app to see where it stands.',
    fr: "Ouvrez l'application pour voir son etat.",
  },
  REFUND_COMPLETED: {
    en: 'Open the app for the details.',
    fr: "Ouvrez l'application pour les details.",
  },
  FEEDBACK_REQUEST: {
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

// ── "New from {organizer}" (ORGANIZER_ANNOUNCEMENT) ──────────────────────────────────

/** Longest organizer name and event title a lock screen gets; longer ones are cut with "...". */
const NAME_MAX = 60;
const TITLE_MAX = 80;

/**
 * One line of text from a payload field: control characters and line breaks removed, runs of
 * spaces folded, cut to `max`. The organizer and event names are the organizer's own words (from
 * an approved organization and a published event), so they are shown, but never as more than one
 * short line.
 */
function oneLine(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  // Invisible characters go entirely: bidi controls (which can reverse how a name reads) and
  // zero-width ones (which can hide text or split a word).
  const visible = raw.replace(
    /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g,
    '',
  );
  // eslint-disable-next-line no-control-regex
  const flat = visible
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ');
  const v = flat.trim();
  return v.length > max ? `${v.slice(0, max - 3).trimEnd()}...` : v;
}

/** The event's date in the venue's time zone, "Sat, 10 Jan" (en) or "sam. 10 janv." (fr). */
function venueDate(startsAt: unknown, timeZone: unknown, locale: 'en' | 'fr'): string {
  if (typeof startsAt !== 'string') return '';
  const at = new Date(startsAt);
  if (Number.isNaN(at.getTime())) return '';
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
  const tag = locale === 'fr' ? 'fr-CA' : 'en-GB';
  try {
    const zone = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : 'UTC';
    return at.toLocaleDateString(tag, { ...opts, timeZone: zone });
  } catch {
    return at.toLocaleDateString(tag, { ...opts, timeZone: 'UTC' });
  }
}

/**
 * The ONLY words a follower push can carry: "New from {organizer}" and "{event}, {date}".
 *
 * Built from four payload fields and nothing else - there is no field an organizer can type into
 * - so no message, link or personal detail can reach a lock screen through it. The template
 * service renders the same function, so the browser push and the phone push say the same thing.
 */
export function announcementText(
  payload: Record<string, unknown> | undefined,
  localeRaw: string | null | undefined,
): { title: string; body: string } {
  const p = payload ?? {};
  const locale = localeRaw?.toLowerCase().startsWith('fr') ? 'fr' : 'en';
  const organizer = oneLine(p.organizerName, NAME_MAX);
  const event = oneLine(p.eventTitle, TITLE_MAX);
  const date = venueDate(p.startsAt, p.timeZone, locale);
  const title = organizer
    ? locale === 'fr'
      ? `Nouveau de ${organizer}`
      : `New from ${organizer}`
    : locale === 'fr'
      ? 'Nouvel evenement'
      : 'New event';
  return { title, body: date ? `${event}, ${date}` : event };
}

export function pushContent(msg: RenderedNotification): PushContent {
  if (msg.type === 'ORGANIZER_ANNOUNCEMENT') {
    const p = msg.payload ?? {};
    const data: Record<string, string> = { type: msg.type };
    const eventId = pick(p, 'eventId');
    const eventSlug = pick(p, 'eventSlug');
    const announcementId = pick(p, 'announcementId');
    if (eventId) data.eventId = eventId;
    if (eventSlug) {
      data.eventSlug = eventSlug;
      data.path = `event/${eventSlug}`;
      // The app tags a booking made after this tap as `push` (share-source allow-list).
      data.source = 'push';
    }
    if (announcementId) data.announcementId = announcementId;
    return { ...announcementText(p, msg.locale), data };
  }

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
  else if (msg.type === 'FEEDBACK_REQUEST' && eventSlug) {
    data.path = `event/${eventSlug}`;
  }

  const fixed = BODY[msg.type];
  const body = fixed ? (msg.locale?.toLowerCase().startsWith('fr') ? fixed.fr : fixed.en) : '';
  return { title: msg.subject, body, data };
}
