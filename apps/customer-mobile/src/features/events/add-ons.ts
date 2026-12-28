import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { getParsed } from '@/services/http';
import { t } from '@/i18n';
import { priceAtCheckoutText, isAllIn, type PriceMode } from '@/features/pricing/price-display';

/**
 * Ticket add-ons (parking, merchandise, food and drink, upgrades...) an organizer offers with an
 * event's tickets. Same API and rules as the website's event page (GET /public/events/:id/addons).
 */

export const publicAddOnSchema = z.object({
  id: z.string(),
  type: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  /** Face price in minor units. An add-on has NO all-in price: see addOnPriceText. */
  priceMinor: z.number().int(),
  currency: z.string(),
  imageUrl: z.string().nullish(),
  /** The most one order may hold. */
  maxPerOrder: z.number().int(),
  /** What is left, or null for no limit. */
  remaining: z.number().int().nullable(),
  soldOut: z.boolean(),
});
export type PublicAddOn = z.infer<typeof publicAddOnSchema>;

/** What the booking and quote requests carry: exactly the website's `{ addOnId, quantity }`. */
export interface AddOnLine {
  addOnId: string;
  quantity: number;
}

export const addOnKeys = {
  forEvent: (eventId: string) => ['public-addons', eventId] as const,
};

/** The add-ons on offer for an event. Off for an event that has ended. */
export function useAddOns(eventId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: addOnKeys.forEvent(eventId ?? ''),
    queryFn: () => getParsed(`/public/events/${eventId}/addons`, z.array(publicAddOnSchema)),
    enabled: Boolean(eventId) && enabled,
    // Remaining stock changes as people buy.
    staleTime: 15_000,
  });
}

/** The most of one add-on that can be chosen: the order cap, or what is left if that is less. */
export function addOnMax(
  addOn: Pick<PublicAddOn, 'maxPerOrder' | 'remaining' | 'soldOut'>,
): number {
  if (addOn.soldOut) return 0;
  const cap =
    addOn.remaining === null ? addOn.maxPerOrder : Math.min(addOn.maxPerOrder, addOn.remaining);
  return Math.max(0, cap);
}

/** The chosen add-ons as request lines, in the order the API listed them, zero quantities dropped. */
export function addOnLines(addOns: PublicAddOn[], quantities: Record<string, number>): AddOnLine[] {
  return addOns
    .filter((a) => (quantities[a.id] ?? 0) > 0)
    .map((a) => ({ addOnId: a.id, quantity: quantities[a.id] }));
}

/** Total units chosen across all add-ons. */
export function addOnCount(lines: AddOnLine[]): number {
  return lines.reduce((n, l) => n + l.quantity, 0);
}

/** Face subtotal of the chosen add-ons. Used only for the pre-quote stand-in and payment-setup rule. */
export function addOnSubtotalMinor(
  addOns: PublicAddOn[],
  quantities: Record<string, number>,
): number {
  return addOns.reduce((sum, a) => sum + (quantities[a.id] ?? 0) * a.priceMinor, 0);
}

/**
 * An add-on's price as shown beside it. It has no all-in figure, so where ticket prices are
 * all-in (the US, #785) it shows NO number: the quote prices it, with every fee, once it is added.
 * A free add-on says so in any market.
 */
export function addOnPriceText(
  addOn: Pick<PublicAddOn, 'priceMinor'>,
  mode: PriceMode,
  format: (minor: number) => string,
): string {
  if (addOn.priceMinor <= 0) return t('common.state.free');
  return isAllIn(mode) ? priceAtCheckoutText() : format(addOn.priceMinor);
}

/** The note under the price list: the website's all-in sentence, widened when add-ons are on offer. */
export const ALL_IN_NOTE_EXTRAS =
  'Ticket prices include all fees. Add an add-on or bundle and the total below shows its price with all fees. Any sales tax is shown at checkout.';

/** The same note in the language in use. */
export function allInNoteExtrasText(): string {
  return t('storefront.event.allInNoteExtras');
}
