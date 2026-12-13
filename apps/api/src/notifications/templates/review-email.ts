import { t, type Locale } from '@eticketsgo/i18n';
import { zoneAbbrev } from '@eticketsgo/shared-types';
import { NotificationType } from '@eticketsgo/shared-types';
import type { EmailRow } from './email-html';
import { moneyValue, reviewKindOf, whenValue } from './notification-template.service';
import { EMAIL_TEXT_LIMIT, formatChange } from '../../events/moderation/change-format';
import type { EventChange } from '../../events/moderation/event-diff';

type Payload = Record<string, unknown>;

/**
 * The reviewer's email about a submission: what kind of review it is and, for an approved event
 * coming back, what changed.
 *
 * Built from the payload only, like every other email, so a row queued before this existed
 * renders as the plain "event awaiting review" it always was. Organizer text goes into rows,
 * which the layout escapes; nothing here is treated as markup or as a link.
 *
 * Long text (a description, the terms) is a length and an excerpt here. The full comparison is
 * in the admin console, which is where the button goes.
 */
export function reviewLead(locale: Locale, p: Payload): string {
  const kind = reviewKindOf(p);
  return t(
    locale,
    kind === 'NEW' ? 'emails.leads.EVENT_SUBMITTED' : `emails.leads.EVENT_SUBMITTED_${kind}`,
  );
}

export function reviewCta(p: Payload): string {
  const kind = reviewKindOf(p);
  return kind === 'CHANGES' || kind === 'RESUME_WITH_CHANGES' ? 'reviewChanges' : 'reviewEvent';
}

const STATUS_WORDS: Record<string, string> = {
  DRAFT: 'draft',
  PAUSED: 'paused',
  PUBLISHED: 'published',
  UNDER_REVIEW: 'underReview',
};

const FORMAT_LOCALE: Record<Locale, string> = { en: 'en-IN', 'fr-CA': 'fr-CA' };

const asString = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** A zone the runtime knows, else UTC: an unknown name must not cost the reviewer the mail. */
function usableZone(raw: unknown): string {
  const zone = asString(raw);
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

function zoneName(locale: Locale, at: Date, timeZone: string): string {
  if (locale === 'en') return zoneAbbrev(at, timeZone) || timeZone;
  return (
    new Intl.DateTimeFormat(FORMAT_LOCALE[locale], { timeZone, timeZoneName: 'short' })
      .formatToParts(at)
      .find((part) => part.type === 'timeZoneName')?.value ?? timeZone
  );
}

/** "Sat 20 Dec 2026": built from parts, because the locales disagree about commas. */
const dayOf = (locale: Locale, at: Date, timeZone: string) => {
  const parts = new Intl.DateTimeFormat(FORMAT_LOCALE[locale], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).formatToParts(at);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return [pick('weekday'), pick('day'), pick('month'), pick('year')].filter(Boolean).join(' ');
};

const clockOf = (locale: Locale, at: Date, timeZone: string) =>
  at.toLocaleTimeString(FORMAT_LOCALE[locale], { hour: 'numeric', minute: '2-digit', timeZone });

/**
 * "Sat 20 Dec 2026, 6:00 pm - 8:00 pm IST": the date, the range and the zone named once.
 * A show that runs past midnight names both days. Times are the venue's, never the server's;
 * the zone is read at the START so a show on a daylight-saving change still names one zone.
 */
export function showRange(locale: Locale, startIso: string, endIso: string, zone: string): string {
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) return '';
  const end = new Date(endIso);
  const name = zoneName(locale, start, zone);
  const from = `${dayOf(locale, start, zone)}, ${clockOf(locale, start, zone)}`;
  if (Number.isNaN(end.getTime())) return `${from} ${name}`;
  const sameDay = dayOf(locale, start, zone) === dayOf(locale, end, zone);
  const to = sameDay
    ? clockOf(locale, end, zone)
    : `${dayOf(locale, end, zone)}, ${clockOf(locale, end, zone)}`;
  return `${from} - ${to} ${name}`;
}

/** The when / where / how-much rows. Empty for a payload from before they were carried. */
function factRows(locale: Locale, p: Payload): EmailRow[] {
  const rows: EmailRow[] = [];
  const zone = usableZone(p.timeZone);
  const sessions = Array.isArray(p.sessions)
    ? (p.sessions as { startsAt?: unknown; endsAt?: unknown }[])
    : [];
  const lines = sessions
    .map((s) => showRange(locale, asString(s.startsAt), asString(s.endsAt), zone))
    .filter(Boolean);
  const total = typeof p.sessionCount === 'number' ? p.sessionCount : lines.length;
  lines.forEach((value, i) =>
    rows.push({
      label: i === 0 ? t(locale, total > 1 ? 'emails.review.dates' : 'emails.review.when') : '',
      value,
    }),
  );
  const more = total - lines.length;
  const lastIso = asString(p.lastStartsAt);
  const first = sessions[0] ? new Date(asString(sessions[0].startsAt)) : null;
  const last = lastIso ? new Date(lastIso) : null;
  if (
    more > 0 &&
    first &&
    last &&
    !Number.isNaN(first.getTime()) &&
    !Number.isNaN(last.getTime())
  ) {
    rows.push({
      label: '',
      value: t(locale, 'emails.review.moreDates', {
        count: more,
        first: dayOf(locale, first, zone),
        last: dayOf(locale, last, zone),
      }),
    });
  }
  const venue = asString(p.venueName);
  const city = asString(p.venueCity);
  if (venue || city) {
    rows.push({
      label: t(locale, 'emails.review.venue'),
      value: [venue, city].filter(Boolean).join(', '),
    });
  }
  const price = priceValue(locale, p);
  if (price) rows.push({ label: t(locale, 'emails.review.tickets'), value: price });
  return rows;
}

function priceValue(locale: Locale, p: Payload): string {
  if (p.isFree === true) return t(locale, 'emails.review.free');
  if (typeof p.priceMinMinor !== 'number' || typeof p.priceMaxMinor !== 'number') return '';
  const lo = moneyValue(locale, p, 'priceMinMinor');
  const hi = moneyValue(locale, p, 'priceMaxMinor');
  return p.priceMinMinor === p.priceMaxMinor ? lo : t(locale, 'emails.review.range', { lo, hi });
}

export function reviewRows(locale: Locale, p: Payload): EmailRow[] {
  const facts = factRows(locale, p);
  if (reviewKindOf(p) === 'NEW' && !Array.isArray(p.changes)) return facts;
  const rows: EmailRow[] = [...facts];
  const prev = typeof p.previousStatus === 'string' ? STATUS_WORDS[p.previousStatus] : undefined;
  if (prev) {
    rows.push({
      label: t(locale, 'emails.changes.labels.status'),
      value: t(locale, 'emails.changes.statusMove', {
        from: t(locale, `emails.changes.status.${prev}`),
        to: t(locale, 'emails.changes.status.underReview'),
      }),
    });
  }
  if (typeof p.submittedAt === 'string') {
    // The venue's clock when the payload names it (the same zone as the show times above).
    const at = whenValue(locale, {
      startsAt: p.submittedAt,
      timeZone: typeof p.timeZone === 'string' && p.timeZone ? usableZone(p.timeZone) : 'UTC',
    });
    if (at) rows.push({ label: t(locale, 'emails.changes.labels.submittedAt'), value: at });
  }
  const changes = Array.isArray(p.changes) ? (p.changes as EventChange[]) : [];
  const count = typeof p.changeCount === 'number' ? p.changeCount : null;
  if (count !== null) {
    rows.push({
      label: t(locale, 'emails.changes.labels.changeCount'),
      value: count === 0 ? t(locale, 'emails.changes.noChanges') : String(count),
    });
  }
  for (const c of changes) {
    const f = formatChange(locale, c, { textLimit: EMAIL_TEXT_LIMIT });
    rows.push({
      label: f.label,
      value:
        c.kind === 'added'
          ? t(locale, 'emails.changes.addedValue', { after: f.after })
          : c.kind === 'removed'
            ? t(locale, 'emails.changes.removedRow', { before: f.before })
            : t(locale, 'emails.changes.wasNow', { before: f.before, after: f.after }),
    });
  }
  const more = typeof p.moreChanges === 'number' ? p.moreChanges : 0;
  if (more > 0) {
    rows.push({
      label: t(locale, 'emails.changes.labels.more'),
      value: t(locale, 'emails.changes.moreChanges', { count: more }),
    });
  }
  const recorded = Array.isArray(p.recordedFields)
    ? (p.recordedFields as unknown[]).map(String)
    : [];
  if (recorded.length > 0) {
    rows.push({
      label: t(locale, 'emails.changes.labels.changedFields'),
      value: t(locale, 'emails.changes.notKept', {
        fields: recorded.map((f) => t(locale, `emails.changes.fields.${f}`)).join(', '),
      }),
    });
  }
  return rows;
}

export const isReviewEmail = (type: NotificationType) => type === NotificationType.EVENT_SUBMITTED;
