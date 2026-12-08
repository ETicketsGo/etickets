import { t, type Locale } from '@eticketsgo/i18n';
import { NotificationType } from '@eticketsgo/shared-types';
import type { EmailRow } from './email-html';
import { reviewKindOf, whenValue } from './notification-template.service';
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

export function reviewRows(locale: Locale, p: Payload): EmailRow[] {
  if (reviewKindOf(p) === 'NEW' && !Array.isArray(p.changes)) return [];
  const rows: EmailRow[] = [];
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
    const at = whenValue(locale, { startsAt: p.submittedAt, timeZone: 'UTC' });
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
