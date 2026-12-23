/**
 * Tracked share links. An organizer shares `https://.../events/<slug>?src=whatsapp`; the storefront
 * remembers the channel for the visit and sends it with the booking so the organizer can see
 * which channel sold tickets.
 *
 * A FIXED allow-list, on purpose: the value comes from a URL anybody can edit, so it is only ever
 * stored when it is one of these. Anything else is dropped (null), never stored, never echoed.
 */
export const SHARE_SOURCES = ['whatsapp', 'instagram', 'facebook', 'x', 'email', 'qr'] as const;

/**
 * Every source a booking may carry: the links an organizer shares above, plus `push` - the tap on
 * a "New from {organizer}" push to followers, which the platform tags itself. `push` is not a link
 * an organizer copies, so the Promote page lists SHARE_SOURCES only.
 */
export const TRACKED_SOURCES = [...SHARE_SOURCES, 'push'] as const;
export type ShareSource = (typeof TRACKED_SOURCES)[number];

/** Organizer-facing names, in the order the console lists them. */
export const SHARE_SOURCE_LABELS: Record<ShareSource, string> = {
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  facebook: 'Facebook',
  x: 'X',
  email: 'Email',
  qr: 'QR code and poster',
  push: 'Push to followers',
};

/** The channel for a raw value (a query parameter, a request field), or null if it is not listed. */
export function parseShareSource(raw: unknown): ShareSource | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return (TRACKED_SOURCES as readonly string[]).includes(v) ? (v as ShareSource) : null;
}

/** The event URL for a channel: adds `src` and keeps any query already on the URL. */
export function withShareSource(url: string, source: ShareSource): string {
  const u = new URL(url);
  u.searchParams.set('src', source);
  return u.toString();
}
