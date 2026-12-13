import {
  money,
  type CurrencyTotal,
  type EventCancelPreview,
  type ProcessingCostPreview,
} from '@eticketsgo/web-kit';

/**
 * The words for what cancelling an event does to money, before and after.
 *
 * Kept out of the dialogs so the sentences are tested: the old dialog said "give it back at the
 * counter" and nothing else, and an organizer could not tell whether that meant one booking or
 * forty, or how much cash to take out of the tin.
 */

/** One amount per currency, joined with "and". Never one figure for two currencies. */
export function totalsText(totals: CurrencyTotal[]): string {
  if (totals.length === 0) return money(0);
  return totals.map((t) => money(t.amountMinor, t.currency)).join(' and ');
}

const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The impact, one plain sentence per kind of booking, in the order an organizer acts on it. */
export function previewLines(p: EventCancelPreview): string[] {
  const lines: string[] = [];
  lines.push(
    p.datesToCancel === 0
      ? 'No dates are still to come, so no date is cancelled.'
      : `${n(p.datesToCancel, 'date', 'dates')} still to come ${p.datesToCancel === 1 ? 'is' : 'are'} cancelled. Dates that already happened stay as they are.`,
  );
  if (p.onlineRefunds.count > 0) {
    lines.push(
      `${n(p.onlineRefunds.count, 'online booking gets', 'online bookings get')} a refund request for the full amount: ${totalsText(p.onlineRefunds.totals)} in total. You approve ${p.onlineRefunds.count === 1 ? 'it' : 'them'} on Refunds, and the money goes back the way it was paid.`,
    );
  }
  if (p.alreadyInRefund > 0) {
    lines.push(
      `${n(p.alreadyInRefund, 'online booking already has', 'online bookings already have')} a refund. ${p.alreadyInRefund === 1 ? 'It stays' : 'They stay'} as ${p.alreadyInRefund === 1 ? 'it is' : 'they are'}.`,
    );
  }
  if (p.cash.count > 0) {
    lines.push(
      `${n(p.cash.count, 'booking was', 'bookings were')} paid in cash at the counter: ${totalsText(p.cash.totals)} to give back in cash. ${p.cash.count === 1 ? 'Its tickets stop' : 'Their tickets stop'} working now. Cash is not refunded online.`,
    );
  }
  if (p.free > 0) {
    lines.push(
      `${n(p.free, 'free booking is', 'free bookings are')} cancelled. Nobody paid, so nothing goes back.`,
    );
  }
  if (
    p.onlineRefunds.count === 0 &&
    p.cash.count === 0 &&
    p.alreadyInRefund === 0 &&
    p.free === 0
  ) {
    lines.push('Nobody has booked a date still to come, so there is nothing to refund.');
  }
  return lines;
}

/**
 * What cancelling costs the organizer, said before they confirm (owner policy 2026-12-12).
 *
 * True in every fee mode. Buyers get everything back, fees included. ETicketsGo gives up its
 * booking fee whoever paid it: where the organizer paid it themselves (absorb or shared mode) it
 * comes back to them. The payment provider keeps its processing fee on each payment, and the
 * organizer pays that. Null when nothing is charged (no paid online bookings, or an API too old
 * to say).
 */
export function processingCostLine(cost: ProcessingCostPreview | undefined): string | null {
  if (!cost || cost.count === 0) return null;
  const about = cost.estimated ? 'about ' : '';
  const amount = cost.totals.length > 0 ? totalsText(cost.totals) : money(0);
  const feesBack = cost.organizerFeesBack ?? [];
  const giveUp =
    feesBack.length > 0
      ? `ETicketsGo gives up its booking fee, so the ${about}${totalsText(feesBack)} in fees you paid on these bookings comes back to you.`
      : 'ETicketsGo gives up its booking fee.';
  const partly =
    (cost.partlyRefunded ?? 0) > 0
      ? ` ${n(cost.partlyRefunded ?? 0, 'of these bookings was', 'of these bookings were')} already partly refunded, so ${(cost.partlyRefunded ?? 0) === 1 ? 'its' : 'their'} figures depend on what is refunded next.`
      : '';
  const estimate = cost.estimated
    ? ' These figures are an estimate: the exact amount is what the provider charged on each payment.'
    : '';
  return `Cost to you: ${about}${amount} in payment processing fees on ${n(cost.count, 'paid booking', 'paid bookings')}. Buyers get everything back, fees included. ${giveUp} The payment provider keeps its processing fee on each payment, so that is taken from your next payout, or owed by you if there is not enough.${partly}${estimate}`;
}
