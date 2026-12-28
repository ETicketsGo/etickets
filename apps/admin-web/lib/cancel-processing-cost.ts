import { money, processingCostIsEstimate, type ProcessingCostPreview } from '@eticketsgo/web-kit';

/**
 * The payment processing fees a cancellation leaves with the provider, for the admin cancel
 * dialog: who bears them is the admin's decision below it, so this only says how much. "about"
 * only when some fee is an estimate; the basis is its own line (`processingCostBasisLine`).
 * Null when nothing is charged, or the API is too old to say.
 */
export function adminProcessingCostLine(cost: ProcessingCostPreview | undefined): string | null {
  if (!cost || cost.count === 0) return null;
  const about = processingCostIsEstimate(cost) ? 'about ' : '';
  const amount =
    cost.totals.length > 0
      ? cost.totals.map((t) => money(t.amountMinor, t.currency)).join(' and ')
      : money(0);
  const bookings = `${cost.count} paid booking${cost.count === 1 ? '' : 's'}`;
  return `Processing fees the payment provider keeps: ${about}${amount} on ${bookings}.`;
}
