// FROZEN COPY of how the released app (origin/main 9cef610f) turned a card / showtime / ticket / seat
// category into text. Same comment rule: do not edit.
export function releasedCardPrice(
  fromPriceMinor: number | null,
  format: (m: number) => string,
): string | null {
  return fromPriceMinor != null ? (fromPriceMinor === 0 ? 'Free' : format(fromPriceMinor)) : null;
}
export function releasedTicketPrice(priceMinor: number, format: (m: number) => string): string {
  return priceMinor === 0 ? 'Free' : format(priceMinor);
}
