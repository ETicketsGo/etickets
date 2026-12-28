'use client';

import { useEffect, useState } from 'react';
import { ensureAccountSaved, savedIds, subscribeSaved } from '@/lib/saved';

/**
 * The saved event ids, newest first: null until read in the browser (never a flash of "nothing
 * saved"), then the account's list when signed in, else this browser's. Pulls the account list
 * (and merges the browser's hearts into it, once) the first time anything asks.
 */
export function useSavedIds(): string[] | null {
  const [ids, setIds] = useState<string[] | null>(null);
  useEffect(() => {
    const read = () => setIds(savedIds());
    read();
    void ensureAccountSaved().then(read);
    return subscribeSaved(read);
  }, []);
  return ids;
}

/** Whether one event is saved. False until the list has been read. */
export function useIsSaved(id: string | undefined): boolean {
  const ids = useSavedIds();
  return !!id && !!ids && ids.includes(id);
}
