/**
 * The rules for moving a browser's saved events onto the account, kept apart from storage and
 * the network so they can be tested on their own.
 *
 * A guest's hearts live in this browser (`lib/saved.ts`). When the person signs in, those hearts
 * are added to the account's list once, and the browser copy is cleared so nothing is counted
 * twice and the account list is the only one from then on.
 */

/** The account keeps at most this many (the API enforces it too). */
export const ACCOUNT_SAVED_MAX = 200;

export interface MergeDeps {
  /** Ids in this browser, newest first. */
  local: readonly string[];
  /** Ids already on the account, newest first. */
  account: readonly string[];
  /** Saves one id on the account. Throws when it could not. */
  save: (eventId: string) => Promise<unknown>;
  max?: number;
}

export interface MergeResult {
  /** The account's list afterwards, newest first. */
  ids: string[];
  /** Ids to take out of the browser copy: now on the account, or already there. */
  settled: string[];
  /** Ids that could not be saved (kept in the browser to try again next time). */
  failed: string[];
  /** Ids left out because the account is full (kept in the browser). */
  overCap: string[];
}

export async function mergeLocalIntoAccount(deps: MergeDeps): Promise<MergeResult> {
  const max = deps.max ?? ACCOUNT_SAVED_MAX;
  const onAccount = new Set(deps.account);
  const settled: string[] = [];
  const failed: string[] = [];
  const overCap: string[] = [];
  const added: string[] = [];

  // Distinct, and oldest first so the newest heart ends up newest on the account too.
  const wanted = [...new Set(deps.local)].reverse();
  let room = Math.max(0, max - deps.account.length);
  for (const id of wanted) {
    if (onAccount.has(id)) {
      settled.push(id);
      continue;
    }
    if (room === 0) {
      overCap.push(id);
      continue;
    }
    try {
      await deps.save(id);
      room -= 1;
      added.push(id);
      settled.push(id);
    } catch {
      failed.push(id);
    }
  }
  return { ids: [...added.reverse(), ...deps.account], settled, failed, overCap };
}
