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
