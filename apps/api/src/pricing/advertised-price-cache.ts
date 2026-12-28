/**
 * The shared, short-lived cache behind advertised (all-in) prices, and its invalidation.
 *
 * A listing renders many cards, and each card's all-in price is a full checkout quote. The
 * quote's inputs (fee bands, the processing rate, fee policies, tax rules) are configuration,
 * so they are kept here for at most `ADVERTISED_PRICE_TTL_MS` - inside the 60-second window
 * the anonymous catalogue cache already allows - and dropped the moment an administrator
 * changes any of them (`invalidateAdvertisedPrices`, called by every writer of those tables).
 *
 * Per process: another API replica drops its copy when its own TTL runs out.
 */
export const ADVERTISED_PRICE_TTL_MS = 30_000;

interface Entry {
  at: number;
  value: Promise<unknown>;
}

const entries = new Map<string, Entry>();
const MAX_ENTRIES = 10_000;

/** The cached value for `key`, or `load()` once (concurrent callers share the same promise). */
export function cachedAdvertised<T>(
  key: string,
  load: () => Promise<T>,
  now = Date.now(),
): Promise<T> {
  const hit = entries.get(key);
  if (hit && now - hit.at < ADVERTISED_PRICE_TTL_MS) return hit.value as Promise<T>;
  if (entries.size >= MAX_ENTRIES) entries.clear();
  const value = load();
  entries.set(key, { at: now, value });
  // A failure is not remembered: the next card asks again.
  value.catch(() => {
    if (entries.get(key)?.value === value) entries.delete(key);
  });
  return value;
}

/** Forget every cached input and price. Call after writing a fee rule, schedule, rate, policy or tax rule. */
export function invalidateAdvertisedPrices(): void {
  entries.clear();
}

/** For tests. */
export function advertisedCacheSize(): number {
  return entries.size;
}
