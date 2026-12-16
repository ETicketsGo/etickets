import { api, tokenStore } from '@/lib/api';
import type { RecentEvent } from '@/lib/recent';
import { mergeLocalIntoAccount } from '@/lib/saved-merge';

// A saved event stores the full card so the Saved page renders with no API call.
export type SavedEvent = RecentEvent;

/*
  Two homes for the same list.

  A guest's hearts stay in this browser, as they always did. Once somebody is signed in the list
  lives on their account, so it follows them to the app and to a new browser, and the first time
  the account list is read the browser's hearts are merged into it (once; see saved-merge.ts).
*/
const KEY = 'etg_saved';
const LOCAL_MAX = 50;

export function getSaved(): SavedEvent[] {
  if (typeof window === 'undefined') return [];
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]') as SavedEvent[];
  } catch {
    return [];
  }
}

function writeLocal(list: SavedEvent[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, LOCAL_MAX)));
  } catch {
    /* ignore */
  }
}

function signedIn(): boolean {
  return typeof window !== 'undefined' && !!tokenStore.access;
}

// The account's list (newest first) once loaded in this tab; null before that and when signed out.
let accountIds: string[] | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((fn) => fn());
}

/** Calls `fn` whenever the saved list changes (a heart pressed, the account list arrived). */
export function subscribeSaved(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The saved ids to show now, newest first: the account's when signed in and loaded. */
export function savedIds(): string[] {
  // Signed out since the list was loaded (a different person may sign in next): forget it.
  if (!signedIn()) accountIds = null;
  if (accountIds) return accountIds;
  return getSaved().map((e) => e.id);
}

/**
 * Reads the account list and merges the browser's hearts into it, once per page load after
 * signing in. Safe to call from anywhere, any number of times. Signed out, it forgets the
 * account list. A failure leaves the browser copy alone and lets the next call try again.
 */
export function ensureAccountSaved(): Promise<void> {
  if (!signedIn()) {
    if (accountIds !== null) {
      accountIds = null;
      notify();
    }
    loading = null;
    return Promise.resolve();
  }
  if (accountIds !== null) return Promise.resolve();
  if (!loading) {
    loading = (async () => {
      try {
        const { data } = await api.savedEventsList();
        const local = getSaved();
        const result = await mergeLocalIntoAccount({
          local: local.map((e) => e.id),
          account: data.map((e) => e.eventId),
          save: (id) => api.saveEventToAccount(id),
        });
        const settled = new Set(result.settled);
        if (settled.size > 0) writeLocal(local.filter((e) => !settled.has(e.id)));
        accountIds = result.ids;
        notify();
      } catch {
        // Offline, or the session ended: keep what is in the browser and try again later.
      } finally {
        loading = null;
      }
    })();
  }
  return loading;
}

export function isSaved(id: string): boolean {
  return savedIds().includes(id);
}

/** Toggles an event in the saved list; returns the new saved state. */
export function toggleSaved(card: SavedEvent): boolean {
  if (typeof window === 'undefined') return false;

  if (signedIn() && accountIds) {
    const before = accountIds;
    const exists = before.includes(card.id);
    accountIds = exists ? before.filter((id) => id !== card.id) : [card.id, ...before];
    const request = exists
      ? api.removeSavedEventFromAccount(card.id)
      : api.saveEventToAccount(card.id);
    request.catch(() => {
      // Put it back, so the heart never claims something the account does not hold.
      accountIds = before;
      notify();
    });
    notify();
    return !exists;
  }

  const list = getSaved();
  const exists = list.some((e) => e.id === card.id);
  writeLocal(exists ? list.filter((e) => e.id !== card.id) : [card, ...list]);
  notify();
  return !exists;
}
