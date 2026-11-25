'use client';

import { useTranslations } from 'next-intl';
import type { LatePaymentView } from '@eticketsgo/web-kit';
import { BRAND_PANEL } from '@/components/booking-brand';
import { useFormat } from '@/lib/format';

/**
 * What happened to a buyer's money when it arrived after their booking ended.
 *
 * 2026-11-25: a buyer approved a UPI payment 3.5 minutes after their hold lapsed. The page told
 * them only "This booking has expired" - nothing about the ₹712.98 that had just left their
 * account. This says, in order: we are checking your payment (`verifying`), we have it and it is
 * safe, the refund has started (with its reference), it is complete, or it needs our attention.
 * Never "confirmed" unless the server says the tickets exist.
 */
export function LatePaymentNotice({
  latePayment,
  verifying = false,
}: {
  latePayment?: LatePaymentView | null;
  /** The buyer's payment app reported success and we have not heard from the provider yet. */
  verifying?: boolean;
}) {
  const t = useTranslations('storefront.latePayment');
  const { money } = useFormat();
  if (!latePayment && !verifying) return null;

  const stage = latePayment?.stage;
  const title = stage ? t(`${stage}.title`) : t('verifyingTitle');
  const body = latePayment
    ? t(`${latePayment.stage}.body`, {
        amount: money(latePayment.amountMinor, latePayment.currency),
      })
    : t('verifyingBody');

  return (
    <section role="status" aria-live="polite" className={`${BRAND_PANEL} space-y-2 p-4 sm:p-6`}>
      <h2 className="font-brand-display text-brand-card text-brand-ink">{title}</h2>
      <p className="text-brand-ui text-brand-ink-2">{body}</p>
      {latePayment?.refundId && (
        <p className="text-brand-ui font-semibold text-brand-ink">
          {t('refundRef', { refundId: latePayment.refundId })}
        </p>
      )}
    </section>
  );
}

/** Stages after which nothing more will change for the buyer to see. */
export function latePaymentSettled(lp?: LatePaymentView | null): boolean {
  return lp?.stage === 'CONFIRMED' || lp?.stage === 'REFUND_COMPLETED';
}

/**
 * How often a confirmation page should ask again: every 4 s while awaiting payment (as before);
 * every 5 s for five minutes after the buyer's app reported a payment on a booking that has
 * ended, because the provider's word may still be on its way; every 30 s while a late payment's
 * refund is in progress; otherwise never.
 */
export function confirmationPollMs(input: {
  status: string | undefined;
  latePayment?: LatePaymentView | null;
  paidAt: number | null;
  now?: number;
}): number | false {
  const { status, latePayment, paidAt } = input;
  const now = input.now ?? Date.now();
  if (status === undefined || status === 'PENDING_PAYMENT') return 4000;
  if (status === 'CONFIRMED') return false;
  if (latePayment && !latePaymentSettled(latePayment)) return 30_000;
  if (!latePayment && paidAt !== null && now - paidAt < 5 * 60_000) return 5000;
  return false;
}
