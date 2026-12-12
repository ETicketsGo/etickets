/**
 * Whether a session a page received is still on sale, from the `salesCloseAt` the API sends.
 *
 * The API decides when sales close (`salesCloseAt` in shared-types): at the start, or later for
 * an event that keeps selling while it runs. Pages only read the answer, so a storefront, the
 * app and the booking gate cannot disagree. An older API sends no `salesCloseAt`; then sales
 * close at the start, as they always did.
 */
export interface SalesWindowFacts {
  startsAt: string | Date;
  salesCloseAt?: string | Date | null;
}

/** When sales for this session close, in milliseconds. */
export function sessionSalesCloseTime(session: SalesWindowFacts): number {
  return new Date(session.salesCloseAt ?? session.startsAt).getTime();
}

/** Tickets for this session can still be bought. */
export function sessionOnSale(session: SalesWindowFacts, now: number = Date.now()): boolean {
  return now < sessionSalesCloseTime(session);
}

/** The session is running and its tickets are still on sale ("On now"). */
export function sessionRunningOnSale(session: SalesWindowFacts, now: number = Date.now()): boolean {
  return new Date(session.startsAt).getTime() <= now && sessionOnSale(session, now);
}
