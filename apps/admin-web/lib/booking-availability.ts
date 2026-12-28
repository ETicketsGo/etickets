/**
 * Can a buyer book this event right now? Kept apart from the setup check.
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────
 * The admin event page had one card, "Ready to sell", that printed the organizer's SETUP check
 * (shows, tickets, payments, tax) as "A buyer can complete a purchase." in green. The setup check
 * never looks at the event's status, so a cancelled, paused, ended, rejected or under-review
 * event was called sellable too (walked on PROD and QA, 2026-12-07).
 *
 * Two questions, two answers:
 * - Booking: is the event open to buyers now? Decided by its status and its shows first.
 * - Setup: is everything a sale needs in place? The organizer's own check, unchanged.
 * Setup being complete never makes a closed event open.
 *
 * Display only. Booking itself is decided by the API at checkout.
 */
export type AvailabilityTone = 'success' | 'warning' | 'error' | 'neutral';

export interface BookingAvailability {
  /** True only when a buyer could book now. */
  open: boolean;
  /** One sentence: whether buyers can book, and why not. */
  headline: string;
  /** What happens next, or who can change it. Null when the headline says it all. */
  detail: string | null;
  tone: AvailabilityTone;
}

export interface AvailabilityInput {
  status: string;
  /** The last review decision, if any. A rejected event goes back to the organizer as a draft. */
  lastDecision?: 'APPROVED' | 'REJECTED' | 'AUTO_APPROVED' | null;
  /** The review kind, while the event is under review. */
  reviewKind?: string | null;
  pausedByAdmin?: boolean;
  sessions: { startsAt: string; endsAt: string | null; status: string }[];
  /** The setup check's answer. */
  setupComplete: boolean;
  now?: Date;
}

const closed = (headline: string, detail: string | null, tone: AvailabilityTone = 'neutral') => ({
  open: false,
  headline,
  detail,
  tone,
});

export function bookingAvailability(input: AvailabilityInput): BookingAvailability {
  const now = (input.now ?? new Date()).getTime();
  switch (input.status) {
    case 'CANCELLED':
      return closed(
        'Not on sale. The event is cancelled.',
        'Nobody can book it, and it cannot be put back on sale.',
      );
    case 'COMPLETED':
      return closed('Not on sale. The event is over.', 'Its last show has ended.');
    case 'ARCHIVED':
      return closed(
        'Not on sale. The event is archived.',
        'Buyers cannot find it or book it. The record and its history stay here.',
      );
    case 'PAUSED':
      return closed(
        'Not on sale. Sales are paused.',
        input.pausedByAdmin
          ? 'Paused by the platform team. Only the platform team can put it back on sale.'
          : 'Paused by the organizer. Tickets already sold stay valid.',
        'warning',
      );
    case 'UNDER_REVIEW':
      return closed(
        'Not on sale. Waiting for review.',
        input.reviewKind === 'NEW'
          ? 'It goes on sale when it is approved.'
          : 'It stays off sale until a reviewer decides. Approving puts it back on sale.',
        'warning',
      );
    case 'DRAFT':
      return input.lastDecision === 'REJECTED'
        ? closed(
            'Not on sale. Not approved.',
            'Back with the organizer as a draft. They can change it and send it again.',
            'warning',
          )
        : closed('Not on sale. Still a draft.', 'The organizer has not sent it for review yet.');
    case 'SOLD_OUT':
      return closed('Not on sale. Sold out.', null);
    case 'PUBLISHED': {
      const live = input.sessions.filter((s) => s.status !== 'CANCELLED');
      const ended =
        live.length > 0 && live.every((s) => new Date(s.endsAt ?? s.startsAt).getTime() < now);
      if (ended)
        return closed(
          'Not on sale. Every show has ended.',
          'It is marked as over shortly after its last show.',
        );
      if (!input.setupComplete)
        return {
          open: false,
          headline: 'On sale, but a buyer would be refused at checkout.',
          detail: 'The setup check below says what is missing.',
          tone: 'error',
        };
      return {
        open: true,
        headline: 'On sale. A buyer can book now.',
        detail: null,
        tone: 'success',
      };
    }
    default:
      return closed('Not on sale.', null);
  }
}
