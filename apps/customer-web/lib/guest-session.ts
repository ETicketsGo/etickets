'use client';

import { api, type BookingRequest, type GuestBookingResult } from '@/lib/api';

/**
 * What this browser holds on behalf of a guest.
 *
 * ── WHY THERE IS A TOKEN AT ALL ────────────────────────────────────────────────────
 * A guest has no account, so nothing about them is stored server side that they could sign
 * in to. The anonymous session token is how the server recognises the browser that created a
 * booking: it is sent as `x-anon-session` and it is the only thing standing between a guest
 * and their own booking. Lose it and the booking is still theirs -- it is just no longer
 * reachable from this tab, and the way back is the link emailed to them.
 *
 * ── WHY EVERY READ AND WRITE IS WRAPPED ────────────────────────────────────────────
 * `localStorage` throws, not returns, when a browser refuses it: a private window with site
 * data blocked, an iframe under a strict policy, a device with the quota full. An unguarded
 * read is therefore an exception thrown in the middle of checkout, and the buyer sees a blank
 * page instead of a payment button. Every access here is in a try/catch and every failure
 * degrades to "we have no token", which is a state the flow already handles.
 *
 * ── WHY TWO KEYS ───────────────────────────────────────────────────────────────────
 * `etg_guest_bookings` maps a booking id to the token that can read it, so two bookings made
 * in the same browser cannot be confused for each other. `etg_anon_session` is the most
 * recent token on its own, sent when creating the NEXT booking so the server can keep one
 * anonymous session rather than issuing a fresh one per purchase.
 */
const BOOKINGS_KEY = 'etg_guest_bookings';
const ANON_KEY = 'etg_anon_session';
const CANCELLED_KEY = 'etg_guest_cancelled';

type BookingTokens = Record<string, string>;

function readBookings(): BookingTokens {
  try {
    const raw = localStorage.getItem(BOOKINGS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    // A hand-edited or half-written value must not become a token. Only strings survive.
    if (!parsed || typeof parsed !== 'object') return {};
    const out: BookingTokens = {};
    for (const [id, token] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof token === 'string' && token) out[id] = token;
    }
    return out;
  } catch {
    return {};
  }
}

function writeBookings(next: BookingTokens): void {
  try {
    localStorage.setItem(BOOKINGS_KEY, JSON.stringify(next));
  } catch {
    /* A browser that will not store it still lets the buyer pay in this tab. */
  }
}

/** The most recent anonymous session this browser was given, if any. */
export function anonSessionToken(): string | null {
  try {
    return localStorage.getItem(ANON_KEY) || null;
  } catch {
    return null;
  }
}

/** The token that can read this booking, or null when this browser is not holding it. */
export function guestTokenFor(bookingId: string): string | null {
  return readBookings()[bookingId] ?? null;
}

/** True when this browser bought this booking as a guest. */
export function isGuestBooking(bookingId: string): boolean {
  return guestTokenFor(bookingId) !== null;
}

/** Remember that `bookingId` can be read with `token`. */
export function rememberGuestBooking(bookingId: string, token: string): void {
  if (!token) return;
  writeBookings({ ...readBookings(), [bookingId]: token });
  try {
    localStorage.setItem(ANON_KEY, token);
  } catch {
    /* ignore */
  }
}

/** Forget a booking this browser can no longer do anything with (cancelled, or expired). */
export function forgetGuestBooking(bookingId: string): void {
  const all = readBookings();
  if (!(bookingId in all)) return;
  delete all[bookingId];
  writeBookings(all);
}

/**
 * Remember that THIS browser cancelled `bookingId`.
 *
 * Cancelling forgets the booking's token, so reopening the booking link afterwards fell into the
 * same screen as a stranger's browser: "This booking is not open in this browser". That reads as
 * an access error, when what happened is that the guest did exactly what they asked to do. The
 * ids are kept apart from the tokens on purpose - an id alone opens nothing, it only lets the
 * "not here" screen say what happened instead of what to do.
 */
export function rememberCancelledGuestBooking(bookingId: string): void {
  try {
    const raw = localStorage.getItem(CANCELLED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    const ids = Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string')
      : [];
    if (!ids.includes(bookingId)) {
      // Bounded, so a browser that cancels a lot does not grow this without limit.
      localStorage.setItem(CANCELLED_KEY, JSON.stringify([...ids, bookingId].slice(-50)));
    }
  } catch {
    /* Without it the old, less specific screen is shown. */
  }
}

/** True when this browser cancelled this booking. */
export function wasCancelledInThisBrowser(bookingId: string | undefined): boolean {
  if (!bookingId) return false;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CANCELLED_KEY) ?? '[]');
    return Array.isArray(parsed) && parsed.includes(bookingId);
  } catch {
    return false;
  }
}

/**
 * A fresh session token, made here.
 *
 * ── WHY THE BROWSER MINTS THIS AND DOES NOT WAIT TO BE GIVEN ONE ───────────────────
 * The server issues a token only when the booking orchestrator runs in ACTIVE mode, and every
 * environment -- local, QA, UAT and production -- runs it in shadow. So on a first purchase
 * the response carries no token, and a client that waits for one stores nothing: the buyer
 * pays and is then told the booking is not open in this browser, which is exactly what
 * happened the first time this flow was run end to end.
 *
 * Sending our own is not a way around the check. In shadow mode the server accepts any
 * well-formed token because there is no workflow row to bind it to -- the unguessable booking
 * id is what protects the booking there, as it already does for guest payment. In active mode
 * the server ADOPTS the token it is sent and stores its hash as the owner, so the same value
 * keeps working and the browser holds one session across bookings either way.
 *
 * 256 bits from the platform's own cryptographic generator, which is the same size the server
 * uses. `crypto.randomUUID` would be 122 bits of it and the wrong shape.
 */
function newAnonToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  // base64url: what the server's own issuer produces, so both sides read the same alphabet.
  const base64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `anon_${base64}`;
}

/**
 * Hold tickets as a guest, and keep hold of the way back to them.
 *
 * One function so that "create the booking" and "remember how to reach it" cannot come apart.
 * They did come apart in an earlier draft of this flow, and the result was a paid booking that
 * the tab which made it could not open.
 *
 * The token kept is the one the server returned when it returned one, and otherwise the one we
 * sent -- which the server accepted, so it still reads the booking.
 */
export async function startGuestBooking(
  body: BookingRequest,
  choices?: GuestChoices | null,
): Promise<GuestBookingResult> {
  const sent = anonSessionToken() ?? newAnonToken();
  const booking = await api.createGuestBooking(body, sent);
  rememberGuestBooking(booking.id, booking.anonymousSessionToken ?? sent);
  if (choices) rememberGuestChoices(booking.id, choices);
  return booking;
}

/**
 * The optional email boxes from guest checkout, kept until the booking is confirmed.
 *
 * ── WHY THEY WAIT ──────────────────────────────────────────────────────────────────
 * The server records a choice only for a PAID (or confirmed free) booking, from the browser that
 * made it: a guest address is not verified, and a hold alone must not be enough to sign a
 * stranger up. So the confirmation page sends them once it sees the booking confirmed, and then
 * forgets them. Lost storage loses the choice, which is the safe way to fail: no email is sent
 * that nobody asked for. Only ticked boxes are kept at all.
 */
export interface GuestChoices {
  feedbackRequests: boolean;
  organizerUpdates: boolean;
  wordingVersion: string;
  locale: string;
}

const CHOICES_KEY = 'etg_guest_choices';

function readChoices(): Record<string, GuestChoices> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CHOICES_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, GuestChoices>) : {};
  } catch {
    return {};
  }
}

function writeChoices(next: Record<string, GuestChoices>): void {
  try {
    localStorage.setItem(CHOICES_KEY, JSON.stringify(next));
  } catch {
    /* Without storage the choice is not sent. Nothing is sent that was not asked for. */
  }
}

/** Keep the ticked boxes for `bookingId`. Nothing is kept when no box is ticked. */
export function rememberGuestChoices(bookingId: string, choices: GuestChoices): void {
  if (!choices.feedbackRequests && !choices.organizerUpdates) return;
  // Bounded, like the cancelled list: the newest few bookings only.
  const entries = Object.entries({ ...readChoices(), [bookingId]: choices }).slice(-20);
  writeChoices(Object.fromEntries(entries));
}

/** The boxes kept for `bookingId`, if any. */
export function guestChoicesFor(bookingId: string): GuestChoices | null {
  const c = readChoices()[bookingId];
  if (!c || typeof c !== 'object') return null;
  if (c.feedbackRequests !== true && c.organizerUpdates !== true) return null;
  return c;
}

/** Forget the boxes for `bookingId` once the server has them (or refused them for good). */
export function forgetGuestChoices(bookingId: string): void {
  const all = readChoices();
  if (!(bookingId in all)) return;
  delete all[bookingId];
  writeChoices(all);
}
