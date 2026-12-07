import { t, type Locale } from '@eticketsgo/i18n';
import { moneyValue, whenValue } from '../../notifications/templates/notification-template.service';
import type { EventChange } from './event-diff';

/**
 * One change as words: what it is about, and the value before and after.
 *
 * Shared by the reviewer's email and the admin console, so the two say the same thing about
 * the same change. Organizer text (a title, a ticket name) is returned as plain text; every
 * place that renders it escapes it (the email layout escapes every value, React escapes text).
 */
export interface FormattedChange {
  label: string;
  kind: EventChange['kind'];
  before: string;
  after: string;
}

/** Long text is summarised to this many characters in an email; the console shows it whole. */
export const EMAIL_TEXT_LIMIT = 160;

const fieldKey = (field: string) => `emails.changes.fields.${field.replace(/\./g, '_')}`;

function humanEnum(value: string): string {
  const s = value.replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function clip(value: string, limit: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 3).trimEnd()}...` : flat;
}

function when(locale: Locale, iso: unknown, timeZone: string | null | undefined): string {
  return whenValue(locale, { startsAt: iso, timeZone: timeZone ?? 'UTC' });
}

function money(locale: Locale, minor: unknown, currency: string | undefined): string {
  return moneyValue(locale, { amountMinor: minor, currency: currency ?? 'INR' }, 'amountMinor');
}

function value(
  locale: Locale,
  c: EventChange,
  v: unknown,
  opts: { textLimit: number | null },
  side: 'before' | 'after',
): string {
  if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) {
    return t(locale, 'emails.changes.none');
  }
  switch (c.valueType) {
    case 'longText': {
      const s = String(v);
      if (opts.textLimit === null) return s;
      const lengths = (c as { lengths?: { before: number; after: number } }).lengths;
      return t(locale, 'emails.changes.longText', {
        count: lengths?.[side] || s.length,
        excerpt: clip(s, opts.textLimit),
      });
    }
    case 'text':
      return opts.textLimit === null ? String(v) : clip(String(v), Math.max(opts.textLimit, 120));
    case 'number':
      return String(v);
    case 'hours':
      return t(locale, 'emails.changes.hoursBefore', { count: Number(v) });
    case 'boolean':
      return t(locale, v ? 'emails.changes.yes' : 'emails.changes.no');
    case 'money':
      return money(locale, v, c.currency);
    case 'datetime':
      return when(locale, v, c.timeZone);
    case 'enum':
      return humanEnum(String(v));
    case 'list':
      return (v as unknown[]).map(String).join(', ');
    case 'item': {
      if (c.field === 'session') return when(locale, v, c.timeZone);
      if (c.field === 'image') return t(locale, 'emails.changes.image');
      if (c.field === 'session.seatMap') return t(locale, 'emails.changes.seatMap');
      if (v && typeof v === 'object') {
        const o = v as {
          name?: string;
          priceMinor?: number | null;
          currency?: string;
          quantityTotal?: number;
        };
        const parts = [o.name ?? ''];
        if (o.priceMinor !== undefined && o.priceMinor !== null)
          parts.push(money(locale, o.priceMinor, o.currency));
        if (o.quantityTotal !== undefined)
          parts.push(t(locale, 'emails.changes.quantity', { count: o.quantityTotal }));
        return parts.filter(Boolean).join(', ');
      }
      return String(v);
    }
  }
  return String(v);
}

function subjectText(locale: Locale, c: EventChange): string {
  const s = c.subject;
  if (!s) return '';
  const parts: string[] = [];
  if (s.ticket) parts.push(s.ticket);
  if (s.addOn) parts.push(s.addOn);
  if (s.bundle) parts.push(s.bundle);
  if (s.session) parts.push(when(locale, s.session, c.timeZone));
  return parts.join(', ');
}

/**
 * `textLimit` null shows text whole (the console); a number summarises long text (an email).
 */
export function formatChange(
  locale: Locale,
  c: EventChange,
  opts: { textLimit: number | null } = { textLimit: null },
): FormattedChange {
  const name = t(locale, fieldKey(c.field));
  const about = subjectText(locale, c);
  return {
    label: about ? `${name} (${about})` : name,
    kind: c.kind,
    before:
      c.kind === 'added'
        ? t(locale, 'emails.changes.notThere')
        : value(locale, c, c.before, opts, 'before'),
    after:
      c.kind === 'removed'
        ? t(locale, 'emails.changes.removedValue')
        : value(locale, c, c.after, opts, 'after'),
  };
}
