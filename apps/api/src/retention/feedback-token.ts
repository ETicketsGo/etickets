import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { unsubscribeKey } from '../engagement/unsubscribe-token';

/**
 * The signed link in a "How was it?" email.
 *
 * ── WHAT A TOKEN SAYS ──────────────────────────────────────────────────────────────
 * Which request (the `EventFeedbackRequest` row), which person (none for a guest) and which
 * event, and when it was issued. HMAC-SHA256, so nobody can edit it to rate as somebody else or rate another event.
 * It is a one-time link: the request row records when it was used, and a second use is refused.
 * It expires after `FEEDBACK_TOKEN_MAX_AGE_DAYS`: a rating link is a small credential (it writes
 * a review in somebody's name), so unlike an unsubscribe link it should not work for ever.
 *
 * ── THE KEY ────────────────────────────────────────────────────────────────────────
 * Derived from the unsubscribe signing key with its own label, so the same bytes never sign
 * two kinds of thing and no new secret is needed in any environment.
 */

export interface FeedbackClaims {
  requestId: string;
  /**
   * The account asked, or null for a guest who opted in at checkout. A guest token names no
   * person: the request row (keyed by their booking) is what it is checked against.
   */
  userId: string | null;
  eventId: string;
  /** Seconds since the epoch. */
  issuedAt: number;
}

interface Wire {
  v: 1;
  r: string;
  /** Absent for a guest. */
  u?: string;
  e: string;
  t: number;
}

export const FEEDBACK_TOKEN_MAX_AGE_DAYS = 30;
const MAX_TOKEN_LENGTH = 1024;

export function feedbackKey(config: Pick<ConfigService, 'get'>): Buffer {
  return createHmac('sha256', unsubscribeKey(config)).update('eticketsgo:feedback:v1').digest();
}

export function signFeedbackToken(claims: FeedbackClaims, key: Buffer): string {
  if (!claims.requestId || !claims.eventId || claims.userId === '') {
    throw new Error('Invalid feedback claims.');
  }
  const wire: Wire = {
    v: 1,
    r: claims.requestId,
    ...(claims.userId ? { u: claims.userId } : {}),
    e: claims.eventId,
    t: Math.floor(claims.issuedAt),
  };
  const body = Buffer.from(JSON.stringify(wire)).toString('base64url');
  const sig = createHmac('sha256', key).update(body).digest().toString('base64url');
  return `${body}.${sig}`;
}

/** The claims, or null for anything malformed, tampered with, signed with another key, or old. */
export function verifyFeedbackToken(
  token: string | null | undefined,
  key: Buffer,
  now: Date = new Date(),
  maxAgeDays = FEEDBACK_TOKEN_MAX_AGE_DAYS,
): FeedbackClaims | null {
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = createHmac('sha256', key).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let wire: Wire;
  try {
    wire = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Wire;
  } catch {
    return null;
  }
  if (
    !wire ||
    wire.v !== 1 ||
    typeof wire.r !== 'string' ||
    (wire.u !== undefined && (typeof wire.u !== 'string' || !wire.u)) ||
    typeof wire.e !== 'string' ||
    typeof wire.t !== 'number' ||
    !wire.r ||
    !wire.e
  ) {
    return null;
  }
  const ageSeconds = now.getTime() / 1000 - wire.t;
  // A small allowance for clock skew between the worker that signed and the API that checks.
  if (ageSeconds < -300 || ageSeconds > maxAgeDays * 86_400) return null;
  return { requestId: wire.r, userId: wire.u ?? null, eventId: wire.e, issuedAt: wire.t };
}
