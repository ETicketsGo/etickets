import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CacheService } from './cache.service';

/**
 * The read-through cache keys that hold public catalogue answers (see `CacheService` users):
 * the discovery feeds and home sections, the film catalogue, and the city lists.
 */
export const PUBLIC_CATALOGUE_CACHE_PATTERNS = ['disc:*', 'catalog:*', 'location:*'] as const;

/** Below this, the value is not treated as a secret and the storefront is not called. */
export const MIN_REVALIDATE_SECRET_LENGTH = 32;

/** How long the storefront gets to answer. The admin action never waits on it. */
export const STOREFRONT_REVALIDATE_TIMEOUT_MS = 5_000;

export type CataloguePurgeReason = 'organizer-suspended' | 'organizer-reinstated';

/**
 * Makes a suspension or a reinstatement show on the storefront NOW, not when caches expire.
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * Suspending an organizer hides them on read (organizations/public-organizer.ts), so the API's
 * own answers change the moment the transaction commits. Two caches stood between that and a
 * visitor: this API's Redis read-through cache (45 s - 5 min) and the storefront server's own
 * copy of public API answers (an hour). The suspended organizer's profile, event pages, city
 * listings and sitemap entries stayed up for that hour.
 *
 * ── WHAT IT DOES ───────────────────────────────────────────────────────────────────
 * 1. Drops the API's public catalogue keys (`PUBLIC_CATALOGUE_CACHE_PATTERNS`), FIRST, so
 *    the storefront's next read cannot be answered from a stale copy here.
 * 2. Asks the storefront to drop its copy: `POST <url>` with
 *    `Authorization: Bearer <STOREFRONT_REVALIDATE_SECRET>` (customer-web
 *    app/api/revalidate/route.ts). The URL is `STOREFRONT_REVALIDATE_URL`, else
 *    `<CUSTOMER_WEB_URL>/api/revalidate`.
 *
 * Never throws and never fails the action that called it: the change itself is already
 * committed and already enforced by the API (bookings are refused on the server either way).
 * A failed purge is logged, and the caches still run out on their own timers. Without the
 * secret, step 2 is skipped (logged once) and the storefront behaves as before.
 */
@Injectable()
export class PublicCataloguePurgeService {
  private readonly logger = new Logger(PublicCataloguePurgeService.name);
  private warnedUnconfigured = false;

  constructor(
    private readonly cache: CacheService,
    private readonly config: ConfigService,
  ) {}

  /** Both steps, in order. Resolves when done or given up; never rejects. */
  async purge(reason: CataloguePurgeReason, organizationId: string): Promise<void> {
    try {
      for (const pattern of PUBLIC_CATALOGUE_CACHE_PATTERNS) {
        await this.cache.invalidateByPattern(pattern);
      }
      await this.revalidateStorefront(reason, organizationId);
    } catch (err) {
      this.logger.warn(
        `public catalogue purge failed (${reason}, org ${organizationId}): ${String(err)}`,
      );
    }
  }

  private target(): { url: string; secret: string } | null {
    const secret = this.config.get<string>('STOREFRONT_REVALIDATE_SECRET')?.trim() ?? '';
    const explicit = this.config.get<string>('STOREFRONT_REVALIDATE_URL')?.trim();
    const origin = this.config.get<string>('CUSTOMER_WEB_URL')?.trim().replace(/\/+$/, '');
    const url = explicit || (origin ? `${origin}/api/revalidate` : '');
    if (secret.length < MIN_REVALIDATE_SECRET_LENGTH || !/^https?:\/\/\S+$/.test(url)) {
      return null;
    }
    return { url, secret };
  }

  private async revalidateStorefront(reason: CataloguePurgeReason, organizationId: string) {
    const target = this.target();
    if (!target) {
      if (!this.warnedUnconfigured) {
        this.warnedUnconfigured = true;
        this.logger.warn(
          'Storefront cache purge is off: STOREFRONT_REVALIDATE_SECRET (32+ characters) and a ' +
            'storefront URL are needed. Public pages refresh on their own timer (up to an hour).',
        );
      }
      return;
    }
    try {
      const res = await fetch(target.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason }),
        // A redirect would turn the POST into a GET and drop nothing; report it instead.
        redirect: 'manual',
        signal: AbortSignal.timeout(STOREFRONT_REVALIDATE_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn(
          `storefront cache purge answered ${res.status} (${reason}, org ${organizationId})`,
        );
        return;
      }
      this.logger.log(`storefront cache purged (${reason}, org ${organizationId})`);
    } catch (err) {
      this.logger.warn(
        `storefront cache purge failed (${reason}, org ${organizationId}): ${String(err)}`,
      );
    }
  }
}
