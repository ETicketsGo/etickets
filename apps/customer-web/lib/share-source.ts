import { parseShareSource, type ShareSource } from '@eticketsgo/shared-types';

/**
 * Tracked share links: `?src=whatsapp` on an event link says which channel the visitor came from.
 * The channel is kept for this browser tab (sessionStorage) and sent with the booking so the
 * organizer's report can show it. Only values on the fixed allow-list are ever kept; the server
 * checks again, so a hand-edited link can neither store nor reflect anything else.
 */
const KEY = 'etg.src';

function store(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null; // private mode or blocked storage: attribution is best effort
  }
}

/** Read `src` from a query string and keep a listed channel. A later link replaces an earlier one. */
export function captureShareSource(search: string): ShareSource | null {
  const src = parseShareSource(new URLSearchParams(search).get('src'));
  if (src) {
    try {
      store()?.setItem(KEY, src);
    } catch {
      /* best effort */
    }
  }
  return src;
}

/** The channel kept for this visit, if any. */
export function currentShareSource(): ShareSource | null {
  try {
    return parseShareSource(store()?.getItem(KEY));
  } catch {
    return null;
  }
}

/** A booking body with the visit's channel attached, when there is one. */
export function withVisitSource<T extends object>(body: T): T & { source?: string } {
  const source = currentShareSource();
  return source ? { ...body, source } : body;
}
