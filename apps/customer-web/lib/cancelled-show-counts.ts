import type { GroupCounts, WalletTicket } from '@eticketsgo/web-kit';

/**
 * A booking's ticket counts as the buyer should read them.
 *
 * A cancelled show leaves its tickets ACTIVE until the refund runs, so the header said
 * "1 Active" beside a pass marked "Show cancelled". Those tickets are counted as cancelled
 * instead, as the app shows them. Only the words change; nothing stored does.
 */
export function countsForDisplay(
  counts: GroupCounts,
  tickets: Pick<WalletTicket, 'status' | 'showCancellation'>[],
): GroupCounts {
  const moved = tickets.filter((t) => t.status === 'ACTIVE' && t.showCancellation).length;
  if (moved === 0) return counts;
  return { ...counts, active: counts.active - moved, cancelled: counts.cancelled + moved };
}

/** Whether any ticket on the booking is for a cancelled show (they share one show). */
export function bookingShowCancelled(tickets: Pick<WalletTicket, 'showCancellation'>[]): boolean {
  return tickets.some((t) => Boolean(t.showCancellation));
}

/**
 * What the tickets page offers for one ticket.
 *
 * A cancelled show's ticket stays ACTIVE until the refund runs, but nobody gets in with it, so
 * nothing that hands it on or holds it up at the door is offered: no Share (a guest link would
 * carry the QR), no Assign or Transfer, no Wallet, no Event Day Mode. The server refuses each of
 * these too; hiding them saves the buyer a confusing refusal.
 */
export function ticketActions(
  ticket: Pick<WalletTicket, 'status' | 'showCancellation' | 'ownedByViewer'>,
  transferable: boolean,
) {
  const goesAhead = !ticket.showCancellation;
  return {
    share: goesAhead,
    assign: goesAhead,
    /** Assign opens the form (otherwise the button explains why not). */
    assignNow: goesAhead && ticket.ownedByViewer !== false && ticket.status === 'ACTIVE',
    transfer: goesAhead && transferable,
    wallet: goesAhead,
    eventDay: goesAhead,
  };
}
