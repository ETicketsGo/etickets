/**
 * Saved events: the small rules around the account's list, kept free of React and the network
 * so they can be tested on their own.
 *
 * The account stores ids only. The cards come from the public catalogue (`/public/events?ids=`),
 * which answers for at most `IDS_PER_REQUEST` ids and drops anything that is no longer on sale.
 */

/** The catalogue answers for at most this many ids in one request. */
export const IDS_PER_REQUEST = 50;

/** The most events one account may keep saved (the API enforces it). */
export const SAVED_MAX = 200;

export function chunk<T>(items: readonly T[], size: number = IDS_PER_REQUEST): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The cards in the order the person saved them (newest first); ids with no card are dropped. */
export function orderByIds<T extends { id: string }>(ids: readonly string[], cards: readonly T[]) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  return ids.map((id) => byId.get(id)).filter((c): c is T => c !== undefined);
}

/** The list after pressing the heart on `id`: removed when present, else added at the top. */
export function toggledIds(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [id, ...ids];
}

/** What a saved list that got shorter says, so it reads as explained rather than lost. */
export function noLongerOnSaleNote(savedCount: number, shownCount: number): string | null {
  const gone = savedCount - shownCount;
  if (gone <= 0) return null;
  return gone === 1
    ? '1 saved event is no longer on sale and is not shown.'
    : `${gone} saved events are no longer on sale and are not shown.`;
}
