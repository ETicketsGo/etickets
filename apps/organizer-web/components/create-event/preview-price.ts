/**
 * The price line of the wizard's buyer preview.
 *
 * US events show buyers an all-in price: the ticket plus every fee, worked out by the API with
 * the checkout's calculator (#785). The wizard has no such figure, and the face price alone is
 * lower than what buyers see, so a US preview shows no number, only a line that says what
 * buyers see. Every other market (India) shows exactly what it showed before.
 */
export const ALL_IN_PREVIEW_TEXT = 'Buyers see the price with all fees';

export function previewPriceText(input: {
  fromMinor: number | null;
  currency: string;
  seated: boolean;
  money: (minor: number, currency: string) => string;
}): { text: string; showFrom: boolean } {
  const { fromMinor, currency, seated, money } = input;
  if (fromMinor === 0) return { text: 'Free', showFrom: false };
  if (fromMinor !== null && currency.toUpperCase() === 'USD') {
    return { text: ALL_IN_PREVIEW_TEXT, showFrom: false };
  }
  if (fromMinor !== null) return { text: money(fromMinor, currency), showFrom: true };
  return { text: seated ? 'Priced from the seat map' : 'No price yet', showFrom: false };
}
