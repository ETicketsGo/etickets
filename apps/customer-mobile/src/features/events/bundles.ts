import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { getParsed } from '@/services/http';
import { t } from '@/i18n';
import { priceAtCheckoutText, isAllIn, type PriceMode } from '@/features/pricing/price-display';

/**
 * Ticket bundles ("Bundles & deals") an organizer offers for an event. Same API and rules as the
 * website's event page (GET /public/events/:id/bundles). A bundle has NO all-in price: where
 * ticket prices are all-in (the US, #785) the app shows no number for it and the server's quote
 * prices it, exactly as for an add-on.
 */

export const publicBundleSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  currency: z.string(),
  /** Face price in minor units (what the website calls priceFromMinor). */
  priceFromMinor: z.number().int(),
  /** What the parts would cost separately, face. 0 or less means no saving to show. */
  savingsMinor: z.number().int().default(0),
  /** The most one order may hold. */
  maxPerOrder: z.number().int(),
  components: z.array(z.object({ label: z.string(), quantity: z.number().int() })).default([]),
});
export type PublicBundle = z.infer<typeof publicBundleSchema>;

/** What the booking and quote requests carry: exactly the website's `{ bundleId, quantity }`. */
export interface BundleLine {
  bundleId: string;
  quantity: number;
}

export const bundleKeys = {
  forEvent: (eventId: string) => ['public-bundles', eventId] as const,
};

/** The bundles on offer for an event. Off for an event that has ended. */
export function useBundles(eventId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: bundleKeys.forEvent(eventId ?? ''),
    queryFn: () => getParsed(`/public/events/${eventId}/bundles`, z.array(publicBundleSchema)),
    enabled: Boolean(eventId) && enabled,
    staleTime: 15_000,
  });
}

/** The most of one bundle that can be chosen: the website uses the order cap, nothing else. */
export function bundleMax(bundle: Pick<PublicBundle, 'maxPerOrder'>): number {
  return Math.max(0, bundle.maxPerOrder);
}

/** The chosen bundles as request lines, in the order the API listed them, zero quantities dropped. */
export function bundleLines(
  bundles: PublicBundle[],
  quantities: Record<string, number>,
): BundleLine[] {
  return bundles
    .filter((b) => (quantities[b.id] ?? 0) > 0)
    .map((b) => ({ bundleId: b.id, quantity: quantities[b.id] }));
}

/** Total units chosen across all bundles. */
export function bundleCount(lines: BundleLine[]): number {
  return lines.reduce((n, l) => n + l.quantity, 0);
}

/** Face subtotal of the chosen bundles. Only for the pre-quote stand-in and payment-setup rule. */
export function bundleSubtotalMinor(
  bundles: PublicBundle[],
  quantities: Record<string, number>,
): number {
  return bundles.reduce((sum, b) => sum + (quantities[b.id] ?? 0) * b.priceFromMinor, 0);
}

/** A bundle's price as shown beside it: no number in an all-in market (see addOnPriceText). */
export function bundlePriceText(
  bundle: Pick<PublicBundle, 'priceFromMinor'>,
  mode: PriceMode,
  format: (minor: number) => string,
): string {
  if (bundle.priceFromMinor <= 0) return t('common.state.free');
  return isAllIn(mode) ? priceAtCheckoutText() : format(bundle.priceFromMinor);
}

/**
 * "save $3.00", shown only where prices are itemised. A saving worked out on prices before fees
 * is not shown where prices are all-in: the bundle has no all-in figure (#785).
 */
export function bundleSaveText(
  bundle: Pick<PublicBundle, 'savingsMinor'>,
  mode: PriceMode,
  format: (minor: number) => string,
): string | null {
  return bundle.savingsMinor > 0 && !isAllIn(mode)
    ? t('storefront.event.bundleSave', { amount: format(bundle.savingsMinor) })
    : null;
}

/** "Includes 2x Ticket, 1x Parking", or null when the API sent no parts. */
export function bundleIncludesText(bundle: Pick<PublicBundle, 'components'>): string | null {
  return bundle.components.length > 0
    ? t('storefront.event.bundleIncludes', {
        items: bundle.components.map((c) => `${c.quantity}x ${c.label}`).join(', '),
      })
    : null;
}

/** Ignore a malformed `bundles` route param: only well-formed positive lines survive. */
export function parseBundleLines(raw: string | undefined): BundleLine[] {
  try {
    const parsed = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter(
          (l): l is BundleLine =>
            typeof l?.bundleId === 'string' && Number.isInteger(l?.quantity) && l.quantity > 0,
        )
      : [];
  } catch {
    return [];
  }
}
