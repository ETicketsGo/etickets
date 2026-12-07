import type { EventReviewChange, EventReviewState, EventReviewVersion } from '@eticketsgo/web-kit';

/**
 * Pure helpers for the "Changes awaiting approval" panel. Kept out of the component so the
 * grouping, the wording and the ticket comparison can be tested without rendering anything.
 */

export const GROUP_ORDER: EventReviewChange['group'][] = [
  'details',
  'venue',
  'schedule',
  'tickets',
  'policies',
  'extras',
  'media',
];

export const GROUP_TITLES: Record<EventReviewChange['group'], string> = {
  details: 'Event details',
  venue: 'Venue and location',
  schedule: 'Dates and times',
  tickets: 'Tickets and prices',
  policies: 'Refunds, terms and age limit',
  extras: 'Add-ons and offers',
  media: 'Images',
};

/** The words on a change's marker. Said in text, never by colour alone. */
export const KIND_WORDS: Record<EventReviewChange['kind'], string> = {
  added: 'Added',
  removed: 'Removed',
  modified: 'Changed',
};

export const REVIEW_KIND_WORDS: Record<string, string> = {
  NEW: 'New event',
  CHANGES: 'Changes to an approved event',
  RESUME: 'Paused event asking to go back on sale',
  RESUME_WITH_CHANGES: 'Changed while paused, asking to go back on sale',
};

const STATUS_WORDS: Record<string, string> = {
  DRAFT: 'Draft',
  PAUSED: 'Paused',
  PUBLISHED: 'On sale',
  UNDER_REVIEW: 'Awaiting review',
};

export function statusMove(previous: string | null | undefined): string | null {
  if (!previous) return null;
  return `${STATUS_WORDS[previous] ?? previous} -> Awaiting review`;
}

export function groupChanges(changes: EventReviewChange[]) {
  return GROUP_ORDER.map((group) => ({
    group,
    title: GROUP_TITLES[group],
    changes: changes.filter((c) => c.group === group),
  })).filter((g) => g.changes.length > 0);
}

/** The field names the audit log recorded for an event whose approved values were not kept. */
const RECORDED_FIELD_WORDS: Record<string, string> = {
  title: 'Title',
  category: 'Category',
  typeLabel: 'Event type',
  description: 'Description',
  venueId: 'Venue',
  refundPolicy: 'Refund policy',
  refundsEnabled: 'Refunds offered',
  refundCutoffHours: 'Refund deadline',
  feeMode: 'Who pays the fees',
  isFree: 'Free event',
  ageLimit: 'Age limit',
  termsAndConditions: 'Terms and conditions',
  artists: 'Artists',
  taxCategory: 'Tax classification',
};

export function recordedFieldWords(fields: string[]): string[] {
  return fields.map((f) => RECORDED_FIELD_WORDS[f] ?? f);
}

/** Long text is folded in the panel; the reviewer opens it to read it whole. */
export const isLongText = (c: EventReviewChange) => c.valueType === 'longText';

export interface TicketComparisonRow {
  key: string;
  session: string;
  name: string;
  currency: string;
  before: { priceMinor: number; quantityTotal: number } | null;
  after: { priceMinor: number; quantityTotal: number } | null;
  priceChanged: boolean;
  quantityChanged: boolean;
}

/**
 * Every ticket in either version, side by side: the price and stock that were approved and the
 * ones proposed. Matched by ticket id, so a renamed ticket is one row and a replaced one is two.
 */
export function ticketComparison(
  approved: EventReviewVersion | null,
  current: EventReviewVersion,
): TicketComparisonRow[] {
  const rows = new Map<string, TicketComparisonRow>();
  const add = (v: EventReviewVersion, side: 'before' | 'after') => {
    for (const s of v.sessions) {
      for (const t of s.ticketTypes) {
        const row = rows.get(t.id) ?? {
          key: t.id,
          session: s.startsAt,
          name: t.name,
          currency: t.currency,
          before: null,
          after: null,
          priceChanged: false,
          quantityChanged: false,
        };
        row[side] = { priceMinor: t.priceMinor, quantityTotal: t.quantityTotal };
        if (side === 'after') {
          row.name = t.name;
          row.session = s.startsAt;
          row.currency = t.currency;
        }
        rows.set(t.id, row);
      }
    }
  };
  if (approved) add(approved, 'before');
  add(current, 'after');
  return [...rows.values()]
    .map((r) => ({
      ...r,
      priceChanged: Boolean(r.before && r.after && r.before.priceMinor !== r.after.priceMinor),
      quantityChanged: Boolean(
        r.before && r.after && r.before.quantityTotal !== r.after.quantityTotal,
      ),
    }))
    .sort((a, b) => a.session.localeCompare(b.session) || a.name.localeCompare(b.name));
}

export interface ImageSide {
  id: string;
  /** Null when the image is no longer stored (it was removed after approval). */
  path: string | null;
  status: 'kept' | 'added' | 'removed';
}

/** Images before and after. A removed image's file is deleted with it, so it cannot be shown. */
export function imageComparison(
  approved: EventReviewVersion | null,
  current: EventReviewVersion,
  stored: { id: string; path: string | null | undefined }[],
): { before: ImageSide[]; after: ImageSide[] } {
  const pathOf = new Map(stored.map((i) => [i.id, i.path ?? null]));
  const was = new Set((approved?.images ?? []).map((i) => i.id));
  const now = new Set(current.images.map((i) => i.id));
  return {
    before: (approved?.images ?? []).map((i) => ({
      id: i.id,
      path: pathOf.get(i.id) ?? null,
      status: now.has(i.id) ? 'kept' : 'removed',
    })),
    after: current.images.map((i) => ({
      id: i.id,
      path: pathOf.get(i.id) ?? null,
      status: was.has(i.id) ? 'kept' : 'added',
    })),
  };
}

/** Whether the panel has anything to show for this state. */
export function showChangesPanel(state: EventReviewState | undefined): boolean {
  if (!state) return false;
  return state.status === 'UNDER_REVIEW' && state.kind !== null && state.kind !== 'NEW';
}

/** The API's refusal of a decision about a version that is no longer the latest. */
export function isStaleRevision(err: unknown): boolean {
  const e = err as {
    status?: number;
    details?: { reason?: string };
    body?: { details?: { reason?: string } };
  };
  return (
    e?.status === 409 &&
    (e.details?.reason === 'STALE_REVISION' || e.body?.details?.reason === 'STALE_REVISION')
  );
}
