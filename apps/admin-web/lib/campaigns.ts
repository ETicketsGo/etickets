import type {
  AdminCampaignRow,
  CampaignHealthWindow,
  CampaignSendingHealth,
  CampaignStatus,
  CampaignTemplateKey,
} from '@eticketsgo/web-kit';

/**
 * The words and the small rules of the admin campaign pages, kept out of the components so they
 * can be tested without a browser. Plain English, ASCII only.
 */

export type Tone = 'success' | 'warning' | 'error' | 'info' | 'neutral';

export const STATUS_WORDS: Record<CampaignStatus, { label: string; tone: Tone }> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  SCHEDULED: { label: 'Scheduled', tone: 'info' },
  PENDING_APPROVAL: { label: 'Waiting for review', tone: 'warning' },
  QUEUED: { label: 'Starting', tone: 'info' },
  SENDING: { label: 'Sending', tone: 'info' },
  PAUSED: { label: 'Paused', tone: 'warning' },
  COMPLETED: { label: 'Sent', tone: 'success' },
  PARTIALLY_FAILED: { label: 'Sent, some failed', tone: 'warning' },
  FAILED: { label: 'Failed', tone: 'error' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
};

/** The status filter, in the order a person thinks about a campaign's life. */
export const STATUS_ORDER: CampaignStatus[] = [
  'SCHEDULED',
  'PENDING_APPROVAL',
  'QUEUED',
  'SENDING',
  'PAUSED',
  'COMPLETED',
  'PARTIALLY_FAILED',
  'FAILED',
  'CANCELLED',
  'DRAFT',
];

export function statusLabel(status: string): string {
  return STATUS_WORDS[status as CampaignStatus]?.label ?? status;
}

/*
  The overview cards. Each one is a set of real statuses, and the card that has one status links
  to the list filtered to it; a card that groups two (sending = starting + sending) does not
  pretend a single filter shows it.
*/
export const STATUS_CARDS: { label: string; statuses: CampaignStatus[]; tone: Tone }[] = [
  { label: 'Sending now', statuses: ['QUEUED', 'SENDING'], tone: 'info' },
  { label: 'Scheduled', statuses: ['SCHEDULED', 'PENDING_APPROVAL'], tone: 'info' },
  { label: 'Sent', statuses: ['COMPLETED'], tone: 'success' },
  { label: 'Paused', statuses: ['PAUSED'], tone: 'warning' },
  { label: 'Failed or partly failed', statuses: ['FAILED', 'PARTIALLY_FAILED'], tone: 'error' },
  { label: 'Cancelled', statuses: ['CANCELLED'], tone: 'neutral' },
  { label: 'Drafts', statuses: ['DRAFT'], tone: 'neutral' },
];

export function countOf(
  byStatus: Partial<Record<CampaignStatus, number>>,
  statuses: CampaignStatus[],
): number {
  return statuses.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0);
}

export const TYPE_WORDS: Record<CampaignTemplateKey, string> = {
  EVENT_ANNOUNCEMENT: 'Event announcement',
  EARLY_BIRD: 'Early bird',
  UPCOMING_SHOWS: 'Upcoming shows',
  OFFER: 'Offer',
  THANK_YOU: 'Thank you',
};
export const TYPE_ORDER = Object.keys(TYPE_WORDS) as CampaignTemplateKey[];

export function typeLabel(key: string): string {
  return TYPE_WORDS[key as CampaignTemplateKey] ?? key;
}

/** The consent a campaign needs, as the organizer console names it. */
export const PURPOSE_WORDS: Record<string, string> = {
  ORGANIZER_UPDATES: 'Event news',
  EARLY_ACCESS: 'Early access',
  OFFERS: 'Offers',
};

export const SOURCE_WORDS: Record<string, string> = {
  FOLLOWERS: 'Followers',
  REPEAT_BUYERS: 'Repeat buyers',
  EARLY_ACCESS: 'Early-access sign-ups',
  EVENT_BUYERS: 'People who booked an event',
};

/** Who the campaign was for, in one line. Never a person. */
export function audienceText(a: AdminCampaignRow['audience']): string {
  const parts = a.sources.map((s) => SOURCE_WORDS[s] ?? s);
  let text = parts.length ? parts.join(', ') : 'Not set';
  if (a.eventCount > 0) text += ` (${a.eventCount} ${a.eventCount === 1 ? 'event' : 'events'})`;
  if (a.cities.length > 0) text += `, in ${a.cities.join(', ')}`;
  if (a.savedSegment) text += ', from a saved segment';
  return text;
}

/** Why a campaign is paused, for staff. */
export function pausedReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (reason === 'ADMIN') return 'Paused by ETicketsGo staff. Only staff can lift it.';
  if (reason === 'ORGANIZER') return 'Paused by the organizer.';
  if (reason === 'QUOTA_EXHAUSTED') return 'Paused: the organizer has no emails left this month.';
  if (reason.startsWith('PROVIDER_REFUSED')) {
    const why = reason.slice('PROVIDER_REFUSED'.length).replace(/^:/, '');
    return `Paused: Amazon SES refused to send${why ? ` (${why})` : ''}.`;
  }
  return `Paused (${reason}).`;
}

/*
  The brake, exactly as the page has always offered it: pause what is scheduled, starting or
  sending; lift only a pause staff put on. The API enforces both again.
*/
export function canPauseStatus(status: CampaignStatus): boolean {
  return status === 'SCHEDULED' || status === 'QUEUED' || status === 'SENDING';
}
export function canLiftPause(pausedReason: string | null): boolean {
  return pausedReason === 'ADMIN';
}

/** The date a campaign is listed under: when it started, else its schedule, else its creation. */
export function whenOf(c: Pick<AdminCampaignRow, 'startedAt' | 'scheduledAt' | 'createdAt'>): {
  label: string;
  at: string;
} {
  if (c.startedAt) return { label: 'Started', at: c.startedAt };
  if (c.scheduledAt) return { label: 'Scheduled for', at: c.scheduledAt };
  return { label: 'Created', at: c.createdAt };
}

export function pct(v: number | null): string {
  if (v === null) return '-';
  const p = v * 100;
  // 0.1% matters for complaints, so small rates keep two decimals.
  return `${p.toFixed(2).replace(/\.?0+$/, '') || '0'}%`;
}

/** "3 of 69 (4.35%)", or "none sent" when there is nothing to divide by. */
export function rateText(part: number, whole: number): string {
  if (whole <= 0) return 'none sent';
  return `${part.toLocaleString('en-US')} of ${whole.toLocaleString('en-US')} (${pct(part / whole)})`;
}

export type Level = 'none' | 'ok' | 'review' | 'pause';

/** Where a rate sits against the SES levels. `none` when nothing was sent. */
export function levelOf(rate: number | null, review: number, pause: number): Level {
  if (rate === null) return 'none';
  if (rate >= pause) return 'pause';
  if (rate >= review) return 'review';
  return 'ok';
}

/**
 * Warnings for REAL mail only. Simulator mail is test mail whatever its rates say, and a level
 * reached on a handful of emails is said to be a small sample rather than an alarm.
 */
export function healthWarnings(h: CampaignSendingHealth): string[] {
  const out: string[] = [];
  for (const w of h.real) {
    const small = w.accepted < h.smallSample;
    const note = small
      ? ` That is only ${w.accepted.toLocaleString('en-US')} emails, so one message moves it a lot.`
      : '';
    const b = levelOf(w.hardBounceRate, h.thresholds.bounceReview, h.thresholds.bouncePause);
    const c = levelOf(w.complaintRate, h.thresholds.complaintReview, h.thresholds.complaintPause);
    if (b === 'review' || b === 'pause') {
      out.push(
        `Last ${w.days} days: hard bounces are ${rateText(w.hardBounced, w.accepted)} of real emails sent, ${
          b === 'pause'
            ? 'at or over the level where SES may pause sending'
            : 'at or over the level where SES reviews an account'
        }.${note}`,
      );
    }
    if (c === 'review' || c === 'pause') {
      out.push(
        `Last ${w.days} days: complaints are ${rateText(w.complained, w.accepted)} of real emails sent, ${
          c === 'pause'
            ? 'at or over the level where SES may pause sending'
            : 'at or over the level where SES reviews an account'
        }.${note}`,
      );
    }
  }
  return out;
}

export function windowOf(
  list: CampaignHealthWindow[],
  days: number,
): CampaignHealthWindow | undefined {
  return list.find((w) => w.days === days);
}

/** A campaign history entry (status change, test send, automatic pause) as a sentence. */
export function historyText(item: {
  type: string;
  detail: Record<string, string | boolean | null>;
}): { text: string; detail: string | null; problem: boolean } {
  const d = item.detail;
  const str = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : null);
  if (item.type === 'TEST_SENT') {
    const where = d.simulator === true ? ' to the SES mailbox simulator' : '';
    return d.accepted === false
      ? { text: `Test email refused by the provider${where}`, detail: null, problem: true }
      : { text: `Test email sent${where}`, detail: null, problem: false };
  }
  if (item.type === 'PAUSED_BY_SYSTEM') {
    return {
      text: 'Paused automatically',
      detail: pausedReasonText(str('reason')),
      problem: true,
    };
  }
  const action = str('action');
  const to = str('to');
  const from = str('from');
  const ACTIONS: Record<string, string> = {
    CREATE: 'Created as a draft',
    ADMIN_PAUSE: 'Paused by ETicketsGo staff',
  };
  const text =
    (action && ACTIONS[action]) ??
    (from && to
      ? `${statusLabel(from)} to ${statusLabel(to)}`
      : to
        ? `Now ${statusLabel(to).toLowerCase()}`
        : 'Status changed');
  const reason = str('reason');
  return {
    text,
    detail: reason ? `Reason: ${reason}` : null,
    problem: to === 'FAILED' || to === 'PARTIALLY_FAILED',
  };
}

/** Page sizes the list offers. */
export const PAGE_SIZES = [10, 25, 50, 100] as const;

export const SORT_WORDS: Record<string, string> = {
  created: 'Date created',
  scheduled: 'Scheduled date',
  started: 'Start date',
  name: 'Campaign name',
  status: 'Status',
};
