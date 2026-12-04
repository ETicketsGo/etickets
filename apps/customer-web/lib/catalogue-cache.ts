/**
 * The one cache tag every cached read of the public catalogue carries.
 *
 * ── WHY ONE TAG ────────────────────────────────────────────────────────────────────
 * The server keeps public API answers for an hour (`lib/public-api.ts`, `app/sitemap.ts`).
 * When an admin suspends an organizer, the API stops returning them at once, but those cached
 * answers would keep showing their profile, their event pages, the city listings and the
 * sitemap for up to that hour. A suspension touches every list the organizer appears in, and
 * the storefront cannot know which cached answers mention them, so the purge drops the whole
 * catalogue. Suspensions are rare; the cost is one fresh read per page afterwards.
 */
export const CATALOGUE_TAG = 'public-catalogue';
