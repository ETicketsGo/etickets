import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * The shared secret that guards the catalogue purge route (app/api/revalidate/route.ts).
 * Server-only: `STOREFRONT_REVALIDATE_SECRET` is never a NEXT_PUBLIC_ variable.
 */

/** Below this, the value is not treated as a secret and the purge route stays off. */
export const MIN_SECRET_LENGTH = 32;

/** The shared secret, or null when it is unset or too short to be one. */
export function revalidateSecret(env: NodeJS.ProcessEnv): string | null {
  const secret = (env.STOREFRONT_REVALIDATE_SECRET ?? '').trim();
  return secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

/**
 * Whether `given` is the secret, in constant time. Both sides are hashed first so the
 * comparison never reveals the secret's length either.
 */
export function secretMatches(secret: string, given: string | null | undefined): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(secret).digest();
  const b = createHash('sha256').update(given).digest();
  return timingSafeEqual(a, b);
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearerToken(header: string | null): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match ? match[1] : null;
}
