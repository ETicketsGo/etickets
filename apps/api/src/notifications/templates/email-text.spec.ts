import { NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from './notification-template.service';
import { buildEmailView } from './email-view';
import { escapeHtml, renderEmailHtml } from './email-html';
import { renderEmailText } from './email-text';
import { payloadsFor, STAGE_VARIANTS, type Payload } from './email-fixtures';

/**
 * The text part carries the same facts as the HTML: every row (label: value), dates and times
 * with their zone label as the HTML shows them, and the action link as a plain URL.
 */
const templates = new NotificationTemplateService();

const TYPES: NotificationType[] = [
  NotificationType.EVENT_SUBMITTED, // the review email
  NotificationType.EVENT_LIFECYCLE_CHANGED,
  NotificationType.EVENT_CANCELLED_BY_ADMIN,
  NotificationType.BOOKING_CONFIRMED,
  NotificationType.SHOW_CANCELLED,
  NotificationType.SHOW_CHANGED,
];

function both(type: NotificationType, payload: Payload, locale: 'en' | 'fr-CA') {
  const out = templates.render(type, locale, payload);
  const view = buildEmailView({
    type,
    locale,
    subject: out.subject,
    body: out.body,
    payload,
    helpUrl: 'https://qa.eticketsgo.com/help',
  });
  return { view, html: renderEmailHtml(view), text: renderEmailText(view) };
}

const cases: [string, NotificationType, Payload][] = [];
for (const market of ['US', 'IN'] as const) {
  for (const type of TYPES) cases.push([`${type} ${market}`, type, payloadsFor(market)[type]]);
}
for (const [type, name, overrides] of STAGE_VARIANTS) {
  if (TYPES.includes(type)) {
    cases.push([`${type} ${name}`, type, { ...payloadsFor('US')[type], ...overrides }]);
  }
}

describe.each(['en', 'fr-CA'] as const)('email text part (%s)', (locale) => {
  it.each(cases)('%s: every HTML row is in the text', (_name, type, payload) => {
    const { view, html, text } = both(type, payload, locale);
    expect(view.rows.length).toBeGreaterThan(0);
    for (const row of view.rows) {
      expect(html).toContain(escapeHtml(row.value));
      expect(text).toContain(`${row.label}: ${row.value}`);
    }
    if (view.cta) expect(text).toContain(view.cta.url);
    expect(text).not.toMatch(/undefined|NaN|\bemails\.[a-zA-Z]+\.|\{\{|\[object/);
  });
});

describe('email text part content', () => {
  it('keeps the zone label on India and US dates', () => {
    const india = both(
      NotificationType.BOOKING_CONFIRMED,
      payloadsFor('IN')[NotificationType.BOOKING_CONFIRMED],
      'en',
    );
    expect(india.text).toMatch(/\(IST\)|IST/);
    const us = both(
      NotificationType.BOOKING_CONFIRMED,
      payloadsFor('US')[NotificationType.BOOKING_CONFIRMED],
      'en',
    );
    expect(us.text).toMatch(/M[DS]T/);
  });

  it('is plain ASCII in English (apart from the rupee sign in prices)', () => {
    for (const [, type, payload] of cases) {
      expect(both(type, payload, 'en').text).toMatch(/^[\x09\x0a\x20-\x7e\u20b9]*$/);
    }
  });
});
