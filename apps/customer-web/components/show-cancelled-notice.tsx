'use client';

import { CircleSlash } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { BrandStatusPill } from '@eticketsgo/web-kit';
import type { ShowCancellation, ShowCancellationScope } from '@eticketsgo/shared-types';

/*
  A cancelled show, said plainly on every booking and ticket view.

  Cancelling a show leaves the booking CONFIRMED and its tickets ACTIVE until the organizer's
  refund runs, so these screens - which read only those two statuses - kept showing a valid
  ticket and "Ask for a refund". The API now says which was cancelled (`showCancellation`) and
  where the refund stands; this shows the two as separate facts: "Show cancelled" and
  "Refund: requested". It draws nothing when the field is absent or null.
*/

/** "Show cancelled" / "Event cancelled" as a pill, for a list row or beside a title. */
export function ShowCancelledPill({ scope }: { scope: ShowCancellationScope }) {
  const s = useTranslations('common.showCancellation');
  // Never squeezed by a long title beside it: a pill's fixed height cannot take two lines.
  return (
    <span className="shrink-0 whitespace-nowrap">
      <BrandStatusPill status="critical">{s(scope)}</BrandStatusPill>
    </span>
  );
}

/**
 * The notice: what was cancelled, that the ticket cannot be used, and - when known - where the
 * refund stands. `refund` is absent on a ticket view, which carries no money.
 */
export function ShowCancelledNotice({
  cancellation,
}: {
  cancellation:
    { scope: ShowCancellationScope; refund?: ShowCancellation['refund'] } | null | undefined;
}) {
  const s = useTranslations('common.showCancellation');
  if (!cancellation) return null;
  return (
    <div
      role="status"
      data-testid="show-cancelled-notice"
      className="rounded-brand-card border border-brand-critical bg-brand-surface p-4 text-brand-ink"
    >
      <p className="flex items-center gap-2 font-semibold">
        <CircleSlash className="h-4 w-4 shrink-0 text-brand-critical" aria-hidden />
        {s(cancellation.scope)}
      </p>
      <p className="mt-1 text-brand-meta text-brand-ink-2">{s('noEntry')}</p>
      {cancellation.refund && (
        <p className="mt-2 text-brand-ui" data-testid="show-cancelled-refund">
          <span className="font-semibold">{s('refundLabel')}:</span>{' '}
          {s(`refund.${cancellation.refund}`)}
        </p>
      )}
    </div>
  );
}
