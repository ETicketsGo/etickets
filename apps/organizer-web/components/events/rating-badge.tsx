import { Star } from 'lucide-react';

/** An event's average rating and how many people gave one, from "How was it?" and the event page. */
export interface EventRating {
  average: number;
  count: number;
}

/**
 * "4.3 from 12 ratings" beside the sale state. Nothing at all when there is no rating, or when
 * the ratings view is switched off: an empty badge would read as a score of zero.
 */
export function RatingBadge({ rating }: { rating?: EventRating | null }) {
  if (!rating || rating.count < 1) return null;
  const label = `Rated ${rating.average.toFixed(1)} out of 5 from ${rating.count} ${
    rating.count === 1 ? 'rating' : 'ratings'
  }`;
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full border border-border bg-background-surface px-2 py-0.5 text-brand-meta font-medium tabular-nums text-text-secondary"
      title={label}
      data-testid="event-rating-badge"
    >
      <Star className="h-3.5 w-3.5 fill-current text-status-warning" aria-hidden />
      <span aria-hidden>
        {rating.average.toFixed(1)} ({rating.count})
      </span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
