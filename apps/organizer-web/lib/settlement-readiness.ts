import { summaryFigures, type PayoutSummary } from '@eticketsgo/web-kit';

/*
  ── CAN I GENERATE A SETTLEMENT, AND IF NOT, WHEN? ────────────────────────────────────────
  "Generate settlement" was always enabled. An organizer whose event had just finished clicked
  it and got a refusal, when the page already knew (from the same summary the Finance page
  reads) that nothing was ready and on which date each event's money becomes settleable.

  Advisory only. The API decides what a generate creates; when the summary has not loaded, or
  says anything is ready (or owed back), the button stays enabled and the API answers.

  The dates are the server's `payableFrom` (last session end + holding period). They are said as
  "from", with the condition that makes them true, and never as a promised payment date: paying
  is a later, separate step.
*/
export interface SettlementReadiness {
  canGenerate: boolean;
  /** Why the button is off, in words, or null when it is on. */
  reason: string | null;
  upcoming: Array<{
    eventId: string;
    eventTitle: string;
    currency: string;
    amountMinor: number;
    payableFrom: string;
    /** Why it waits, in words: the holding period and whose it is. */
    holdNote: string | null;
  }>;
  /** Earliest `payableFrom` among held events, per currency. */
  earliestByCurrency: Record<string, string>;
}

export function settlementReadiness(
  summary: PayoutSummary | undefined,
  fmt: (iso: string) => string,
): SettlementReadiness {
  if (!summary) return { canGenerate: true, reason: null, upcoming: [], earliestByCurrency: {} };
  const upcoming = [...summary.heldRevenue]
    .sort((a, b) => a.payableFrom.localeCompare(b.payableFrom))
    .map((h) => ({
      eventId: h.eventId,
      eventTitle: h.eventTitle,
      currency: h.currency,
      amountMinor: h.grossMinor,
      payableFrom: h.payableFrom,
      holdNote:
        h.holdDays == null
          ? null
          : `${h.holdDays}-day holding period${h.holdSource === 'event' ? ' set for this event' : ''}`,
    }));
  const earliestByCurrency: Record<string, string> = {};
  for (const u of upcoming) earliestByCurrency[u.currency] ??= u.payableFrom;

  // Money owed back (a negative net), or money past its hold AND settled by the payment provider.
  const ready = summary.currencies.some(
    (c) => c.net < 0 || (c.net > 0 && summaryFigures(c).status === 'READY'),
  );
  if (ready) return { canGenerate: true, reason: null, upcoming, earliestByCurrency };

  /*
    Past the holding period, but the payment provider has not yet paid ETicketsGo for all of it:
    the API refuses a settlement until it has. Say so here instead of letting the button fail.
  */
  const waiting = summary.currencies
    .filter((c) => c.net > 0)
    .map((c) => summaryFigures(c))
    .find((f) => f.waitingForProvider);
  if (waiting) {
    return {
      canGenerate: false,
      reason: `Waiting for the payment provider: ${waiting.settledCount} of ${waiting.paymentCount} payments have reached ETicketsGo${
        waiting.expectedBy && !waiting.overdue
          ? `, the rest expected by about ${fmt(waiting.expectedBy)}`
          : ''
      }. You can generate the settlement once all of them have arrived.`,
      upcoming,
      earliestByCurrency,
    };
  }

  const first = upcoming[0];
  return {
    canGenerate: false,
    reason: first
      ? `Nothing is ready to settle yet. The earliest is ${first.eventTitle}, from ${fmt(
          first.payableFrom,
        )}, once the event has ended and its ${summary.holdDays}-day holding period has passed.`
      : 'Nothing to settle: there are no unsettled ticket sales.',
    upcoming,
    earliestByCurrency,
  };
}
