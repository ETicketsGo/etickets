import { t } from '@/i18n';
import type { FeeBreakdown } from './schema';

export interface FeeLine {
  label: string;
  minor: number;
}

/**
 * The lines between "Tickets" and "Total", from the server's breakdown.
 *
 * Owner rule (2026-09-12): the payment processing fee is its OWN line, never inside
 * "Convenience fees". It is the card or UPI network's charge; under a platform heading it
 * reads as money ETicketsGo keeps. The two are split only when they add up to what the
 * buyer pays. When the organizer absorbs part of them, one total line is the only figure
 * that does not mislead.
 */
export function feeLines(fees: FeeBreakdown): FeeLine[] {
  const lines: FeeLine[] = [];
  if (fees.discountMinor > 0)
    lines.push({ label: t('storefront.event.lineDiscount'), minor: -fees.discountMinor });

  if (fees.customerFeeMinor > 0) {
    if (fees.bookingFeeMinor + fees.paymentFeeMinor === fees.customerFeeMinor) {
      if (fees.bookingFeeMinor > 0) {
        lines.push({ label: t('storefront.event.convenienceFees'), minor: fees.bookingFeeMinor });
      }
      if (fees.paymentFeeMinor > 0) {
        lines.push({ label: t('storefront.event.feePaymentPart'), minor: fees.paymentFeeMinor });
      }
    } else {
      lines.push({ label: t('mobileBooking.fees.fees'), minor: fees.customerFeeMinor });
    }
  }

  // A maintenance charge is its own line only when it is ADDED; an included one is already
  // inside the ticket price (the API's total follows the same rule).
  if (fees.maintenanceTreatment === 'ADDED_TO_TICKET_PRICE' && (fees.maintenanceMinor ?? 0) > 0) {
    lines.push({ label: t('mobileBooking.fees.maintenance'), minor: fees.maintenanceMinor ?? 0 });
  }

  /*
    ONLY TAX ADDED ON TOP. `taxMinor` also counts tax already inside the ticket price (Indian
    GST), and listing it made the lines add up to more than the total. With `taxLines`, add
    the non-inclusive ones, one line per tax, as the website does. An older API without
    `taxLines` only ever sent added tax in `taxMinor`.
  */
  if (fees.taxLines) {
    const added = new Map<string, number>();
    for (const tax of fees.taxLines) {
      if (tax.inclusive || tax.amountMinor <= 0) continue;
      const label = `${tax.label} ${ratePercent(tax.rateBasisPoints)}%`;
      added.set(label, (added.get(label) ?? 0) + tax.amountMinor);
    }
    for (const [label, minor] of added) lines.push({ label, minor });
  } else if ((fees.taxMinor ?? 0) > 0) {
    lines.push({ label: t('mobileBooking.fees.tax'), minor: fees.taxMinor ?? 0 });
  }
  return lines;
}

/**
 * Tax already inside the TICKET price: shown as a note, never added to the total. Inclusive
 * tax on the fee is left out, since the note says "ticket prices include".
 */
export function includedTaxMinor(fees: FeeBreakdown): number {
  return (fees.taxLines ?? [])
    .filter((tax) => tax.inclusive && tax.basis !== 'FEES')
    .reduce((sum, tax) => sum + tax.amountMinor, 0);
}

/** "18", or "2.5" when the rate has decimals. */
function ratePercent(basisPoints: number): string {
  return String(Number((basisPoints / 100).toFixed(2)));
}
