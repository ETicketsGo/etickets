'use client';

import { RefreshCcw } from 'lucide-react';
import { useTranslations } from 'next-intl';

/**
 * What the organizer has promised about refunds, shown on the payment screen.
 *
 * The screen carried a "Refundable per policy" tile and nothing else: the policy itself sat
 * on the event page, one step back, and for an event with refunds switched off the tile still
 * said "Refundable". Buyers decide whether to pay on this screen, so the terms are here, in
 * the organizer's own words when they wrote some, and as a plain rule when they did not.
 *
 * Drawn on the brand layer: Review & pay, its only caller, sits inside data-brand="customer".
 */
export function RefundTerms({
  refundsEnabled,
  refundCutoffHours,
  refundPolicy,
  startsAt,
  buyerPaysFees = true,
  now = Date.now(),
}: {
  refundsEnabled?: boolean;
  refundCutoffHours?: number;
  refundPolicy?: string | null;
  /**
   * The show's start. An event that keeps selling while it runs sells after it, and every
   * refund cut-off is measured back from the start, so a ticket bought then cannot be cancelled
   * for a refund: the buyer is told so here, before paying.
   */
  startsAt?: string;
  /**
   * Whether the buyer is charged fees on this booking. In the organizer-pays fee mode they are
   * not, and "the fees are kept" would be untrue, so the no-fee sentences are shown instead.
   */
  buyerPaysFees?: boolean;
  now?: number;
}) {
  const k = useTranslations('storefront.checkout');
  const e = useTranslations('storefront.event');
  const started = Boolean(startsAt && new Date(startsAt).getTime() <= now);
  // An older API sends none of these; showing a rule we cannot vouch for would be worse than
  // showing nothing.
  if (refundsEnabled === undefined && !refundPolicy && !started) return null;
  const rule = started
    ? e('startedNoRefund')
    : refundsEnabled === false
      ? k('refundNone')
      : refundCutoffHours === undefined
        ? null
        : refundCutoffHours === 0
          ? k('refundUntilStart')
          : k('refundCutoff', { hours: refundCutoffHours });
  const buyerCanCancel = !started && refundsEnabled !== false;
  return (
    <section
      aria-labelledby="refund-terms-heading"
      data-testid="refund-terms"
      className="rounded-brand-card border border-brand-line bg-brand-surface p-4 text-left"
    >
      <h3
        id="refund-terms-heading"
        className="flex items-center gap-2 text-brand-ui font-semibold text-brand-ink"
      >
        <RefreshCcw className="h-4 w-4 text-brand-ink-3" aria-hidden="true" />
        {k('refundTermsHeading')}
      </h3>
      {rule && <p className="mt-1 text-brand-ui text-brand-ink-2">{rule}</p>}
      {refundPolicy && <p className="mt-1 text-brand-meta text-brand-ink-3">{refundPolicy}</p>}
      {/*
        What comes back, by who cancels, and why - said before paying (owner policy 2026-12-12).
        "If you cancel" only where the buyer can cancel for a refund at all.
      */}
      <ul
        data-testid="cancellation-terms"
        className="mt-2 list-disc space-y-1 pl-5 text-brand-meta text-brand-ink-2"
      >
        {buyerCanCancel && <li>{k(buyerPaysFees ? 'ifYouCancel' : 'ifYouCancelNoFees')}</li>}
        <li>{k(buyerPaysFees ? 'ifOrganizerCancels' : 'ifOrganizerCancelsNoFees')}</li>
      </ul>
    </section>
  );
}
