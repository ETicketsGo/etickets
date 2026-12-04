import { NextResponse } from 'next/server';
import { revalidatePath, revalidateTag } from 'next/cache';
import { CATALOGUE_TAG } from '@/lib/catalogue-cache';
import { bearerToken, revalidateSecret, secretMatches } from '@/lib/revalidate-secret';

/**
 * Drops the storefront's cached copy of the public catalogue, on the API's word.
 *
 * The API calls this right after an admin suspends or reinstates an organizer, so their
 * profile, event pages, listings and sitemap entries disappear (or come back) now instead of
 * when the hour-long cache runs out. It deletes nothing: the next visit simply reads the API
 * again, and the API decides what is public.
 *
 * Guarded by `STOREFRONT_REVALIDATE_SECRET`, sent as `Authorization: Bearer <secret>` and
 * compared in constant time. Unset (or too short): the route answers 503 and does nothing,
 * so an environment that has not been given the secret behaves exactly as before.
 */
export const dynamic = 'force-dynamic';

let warnedUnset = false;

export async function POST(request: Request) {
  const secret = revalidateSecret(process.env);
  if (!secret) {
    if (!warnedUnset) {
      warnedUnset = true;
      console.warn(
        '[revalidate] STOREFRONT_REVALIDATE_SECRET is not set; catalogue purges are off and pages refresh on their own timer.',
      );
    }
    return NextResponse.json({ ok: false, error: 'not-configured' }, { status: 503 });
  }
  if (!secretMatches(secret, bearerToken(request.headers.get('authorization')))) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  // The reason is for the log only; whatever it says, the whole catalogue is dropped.
  let reason = 'unspecified';
  try {
    const body = (await request.json()) as { reason?: unknown };
    if (typeof body?.reason === 'string' && /^[a-z0-9:_-]{1,64}$/i.test(body.reason)) {
      reason = body.reason;
    }
  } catch {
    // No body, or not JSON: still a valid purge.
  }

  revalidateTag(CATALOGUE_TAG);
  // Everything rendered and kept whole (the sitemap, any page cached as a unit).
  revalidatePath('/', 'layout');
  console.info(`[revalidate] public catalogue purged (${reason})`);
  return NextResponse.json({ ok: true });
}
