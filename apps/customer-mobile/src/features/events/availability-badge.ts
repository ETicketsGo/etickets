import { t } from '@/i18n';

/**
 * The scarcity badge the API computed for a ticket or a date: "Only N left" or "Filling fast".
 * The app only draws it. Whether to show one is the organizer's setting plus the honesty rules
 * (`availabilityBadge` in shared-types), so the app never works it out from `available`, which
 * is capped at one order and must not be read as stock. The same copy as the storefront.
 */
export type AvailabilityBadge = { kind: 'FEW_LEFT'; count: number } | { kind: 'FILLING_FAST' };

export function availabilityBadgeText(badge: AvailabilityBadge | null | undefined): string | null {
  if (!badge) return null;
  return badge.kind === 'FEW_LEFT'
    ? t('storefront.event.onlyLeft', { count: badge.count })
    : t('storefront.event.fillingFast');
}
