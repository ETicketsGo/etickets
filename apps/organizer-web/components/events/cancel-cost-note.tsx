'use client';

import { useQuery } from '@tanstack/react-query';
import { api, processingCostBasisLine } from '@eticketsgo/web-kit';
import { processingCostLine } from '@/lib/cancel-impact';

/**
 * What cancelling one show costs the organizer, said in the confirmation before they confirm
 * (owner policy 2026-12-12): the payment processing fee the provider keeps on each paid online
 * refund. Read fresh each time it is shown. Nothing is drawn when nothing is charged, or while
 * the figure loads, or when it cannot be read (the cancellation itself is never blocked by it).
 */
export function CancelCostNote({
  sessionId,
  className,
}: {
  sessionId: string;
  className?: string;
}) {
  const preview = useQuery({
    queryKey: ['show-cancel-preview', sessionId],
    queryFn: () => api.shows.cancelPreview(sessionId),
    staleTime: 0,
    gcTime: 0,
  });
  const line = processingCostLine(preview.data?.processingCost);
  const basis = processingCostBasisLine(preview.data?.processingCost);
  if (!line) return null;
  return (
    <p
      data-testid="cancel-processing-cost"
      className={`rounded-md border border-status-warning/30 bg-tint-warning p-3 text-brand-control text-text-primary ${className ?? ''}`}
    >
      {line}
      {basis ? (
        <span data-testid="cancel-processing-basis" className="mt-1 block text-text-secondary">
          {basis}
        </span>
      ) : null}
    </p>
  );
}
