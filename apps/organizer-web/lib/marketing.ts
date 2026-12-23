import { SHARE_SOURCE_LABELS, TRACKED_SOURCES, type ShareSource } from '@eticketsgo/shared-types';
import type { FeaturedRequestRow, ShareResultRow } from '@eticketsgo/web-kit';

/** The organizer-facing name of a tracked channel; null is a sale with no tracked link. */
export function channelLabel(source: string | null): string {
  if (!source) return 'Other visits (no tracked link)';
  return SHARE_SOURCE_LABELS[source as ShareSource] ?? source;
}

/** Sort channels in the order the Promote page lists them; untracked last. */
export function channelOrder(source: string | null): number {
  if (!source) return TRACKED_SOURCES.length;
  const i = (TRACKED_SOURCES as readonly string[]).indexOf(source);
  return i < 0 ? TRACKED_SOURCES.length : i;
}

export interface ShareEventGroup {
  eventId: string;
  eventTitle: string;
  rows: ShareResultRow[];
}

/** Rows grouped by event (title order), each event's rows by channel then currency. */
export function groupShareRows(rows: ShareResultRow[]): ShareEventGroup[] {
  const byEvent = new Map<string, ShareEventGroup>();
  for (const r of rows) {
    const g = byEvent.get(r.eventId) ?? { eventId: r.eventId, eventTitle: r.eventTitle, rows: [] };
    g.rows.push(r);
    byEvent.set(r.eventId, g);
  }
  for (const g of byEvent.values()) {
    g.rows.sort(
      (a, b) =>
        channelOrder(a.source) - channelOrder(b.source) || a.currency.localeCompare(b.currency),
    );
  }
  return [...byEvent.values()].sort((a, b) => a.eventTitle.localeCompare(b.eventTitle));
}

/** What an organizer reads for a request's state. */
export function featuredStatusWords(
  r: Pick<FeaturedRequestRow, 'status'> & { endedAt?: string | null },
): string {
  if (r.status === 'APPROVED' && r.endedAt) return 'Ended early';
  switch (r.status) {
    case 'PENDING':
      return 'Waiting for review';
    case 'APPROVED':
      return 'Approved';
    case 'REJECTED':
      return 'Not approved';
    default:
      return 'Withdrawn';
  }
}

/**
 * A preferred date is a calendar date, not a moment: send it as that date in UTC (start of the
 * day for a start, end of the day for an end) so every screen shows the day the organizer picked.
 */
export function preferredDateIso(ymd: string, edge: 'start' | 'end'): string | null {
  if (!ymd) return null;
  return `${ymd}${edge === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.000Z'}`;
}

/** The featured window that is running now, or null (never set, over, or ended early). */
export function featuredLiveWindow<
  T extends { featuredFrom: string | null; featuredUntil: string | null },
>(f: T, now: Date = new Date()): T | null {
  return f.featuredUntil && new Date(f.featuredUntil).getTime() > now.getTime() ? f : null;
}
