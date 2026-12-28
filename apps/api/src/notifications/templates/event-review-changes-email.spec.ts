import { NotificationType } from '@eticketsgo/shared-types';
import { buildEmailView } from './email-view';
import { renderEmailHtml } from './email-html';
import { NotificationTemplateService } from './notification-template.service';

/**
 * The reviewer's email for each kind of review, and the changes it lists.
 *
 * Every approved event that came back for review used to send "Event awaiting review", the same
 * words as a brand new event, with nothing about what changed. A reviewer triages from the
 * inbox, so the kind of review is in the subject and the changes are in the mail.
 */
const ADMIN = 'https://admin-qa.eticketsgo.com';
const templates = new NotificationTemplateService();

const BASE = {
  eventId: 'evt_1',
  eventTitle: 'Joy of Loops – Crochet Workshop',
  organizationId: 'org_1',
  organizationName: 'Rotaract Club of Hyderabad Emerald',
  link: `${ADMIN}/admin/events/evt_1`,
  organizationLink: `${ADMIN}/admin/organizers/org_1`,
};

const PRICE = {
  field: 'ticket.priceMinor',
  group: 'tickets',
  kind: 'modified',
  valueType: 'money',
  before: 29500,
  after: 34900,
  subject: { ticket: 'General', session: '2026-12-12T07:30:00.000Z' },
  currency: 'INR',
  timeZone: 'Asia/Kolkata',
  reviewed: true,
  important: true,
};
const DESCRIPTION = {
  field: 'description',
  group: 'details',
  kind: 'modified',
  valueType: 'longText',
  before: 'Learn to crochet.',
  after: 'Learn to crochet. '.repeat(20).slice(0, 400),
  lengths: { before: 17, after: 1610 },
  reviewed: true,
  important: true,
};

function mail(payload: Record<string, unknown>, locale = 'en') {
  const { subject, body } = templates.render(NotificationType.EVENT_SUBMITTED, locale, payload);
  const v = buildEmailView({
    type: NotificationType.EVENT_SUBMITTED,
    locale,
    subject,
    body,
    payload,
  });
  return { subject, body, view: v, html: renderEmailHtml(v) };
}

describe('the reviewer email, by kind of review', () => {
  it('keeps a new event exactly as it was', () => {
    const m = mail({
      ...BASE,
      reviewKind: 'NEW',
      previousStatus: 'DRAFT',
      changeCount: null,
      changes: [],
    });
    expect(m.subject).toBe('Event awaiting review: Joy of Loops – Crochet Workshop');
    expect(m.view.cta?.label).toBe('Review the event');
  });

  it('reads an older payload with no kind as a new event', () => {
    expect(mail(BASE).subject).toBe('Event awaiting review: Joy of Loops – Crochet Workshop');
    expect(mail(BASE).view.rows.map((r) => r.label)).toEqual(['Event', 'Organizer']);
  });

  it('names changes to an approved event, with the statuses, the count and each change', () => {
    const m = mail({
      ...BASE,
      reviewKind: 'CHANGES',
      previousStatus: 'DRAFT',
      submittedAt: '2026-12-07T18:13:27.000Z',
      changeCount: 2,
      changes: [PRICE, DESCRIPTION],
      moreChanges: 0,
    });
    expect(m.subject).toBe('Changes awaiting reapproval: Joy of Loops – Crochet Workshop');
    expect(m.body).toContain('2 changes');
    expect(m.view.cta?.label).toBe('Review the changes');
    const rows = Object.fromEntries(m.view.rows.map((r) => [r.label, r.value]));
    expect(rows['Status']).toBe('Draft, now awaiting review');
    expect(rows['Submitted']).toBe('7 Dec 2026, 6:13 pm (UTC)');
    expect(rows['Changes']).toBe('2');
    expect(rows['Ticket price (General, 12 Dec 2026, 1:00 pm (IST))']).toBe('Was ₹295. Now ₹349.');
    // Long text is a length and an excerpt; the full comparison is in the console.
    expect(rows['Description']).toMatch(
      /^Was 17 characters: "Learn to crochet\.". Now 1610 characters: "Learn to crochet\..*\.\.\."\.$/,
    );
  });

  it('asks a paused event back on sale, saying nothing changed', () => {
    const m = mail({
      ...BASE,
      reviewKind: 'RESUME',
      previousStatus: 'PAUSED',
      changeCount: 0,
      changes: [],
    });
    expect(m.subject).toBe('Paused event asks to go back on sale: Joy of Loops – Crochet Workshop');
    const rows = Object.fromEntries(m.view.rows.map((r) => [r.label, r.value]));
    expect(rows['Status']).toBe('Paused, now awaiting review');
    expect(rows['Changes']).toBe('None since the last approval');
    expect(m.view.cta?.label).toBe('Review the event');
  });

  it('asks a changed paused event back on sale, and counts what is not listed', () => {
    const m = mail({
      ...BASE,
      reviewKind: 'RESUME_WITH_CHANGES',
      previousStatus: 'PAUSED',
      changeCount: 12,
      changes: [PRICE],
      moreChanges: 11,
    });
    expect(m.subject).toBe(
      'Changed event asks to go back on sale: Joy of Loops – Crochet Workshop',
    );
    expect(m.view.rows.at(-1)).toEqual({
      label: 'More',
      value: '11 more changes in the admin console',
    });
  });

  it('says only which fields changed when the approved values were never kept, inventing none', () => {
    const m = mail({
      ...BASE,
      reviewKind: 'RESUME_WITH_CHANGES',
      previousStatus: 'PAUSED',
      changeCount: null,
      changes: [],
      recordedFields: ['description'],
    });
    const rows = Object.fromEntries(m.view.rows.map((r) => [r.label, r.value]));
    expect(rows['Changed']).toBe(
      'Description. The approved values were not kept for this event, so only what changed is known, not what it was.',
    );
    expect(rows['Changes']).toBeUndefined();
  });
});

describe('organizer text in the reviewer email', () => {
  it('is escaped wherever it appears, including in the changes', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const m = mail({
      ...BASE,
      eventTitle: evil,
      organizationName: `${evil}&co`,
      reviewKind: 'CHANGES',
      previousStatus: 'DRAFT',
      changeCount: 1,
      changes: [
        { ...PRICE, subject: { ticket: evil, session: PRICE.subject.session } },
        { ...DESCRIPTION, after: evil },
      ],
    });
    expect(m.html).not.toContain('<img src=x');
    expect(m.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('carries no link but our own', () => {
    const m = mail({
      ...BASE,
      reviewKind: 'CHANGES',
      changeCount: 1,
      changes: [{ ...DESCRIPTION, after: 'Visit https://evil.example/now' }],
    });
    const hrefs = [...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(hrefs.every((h) => !h.includes('evil.example'))).toBe(true);
  });
});

describe('in French', () => {
  it('says the kind and the change in French', () => {
    const m = mail(
      { ...BASE, reviewKind: 'CHANGES', previousStatus: 'DRAFT', changeCount: 1, changes: [PRICE] },
      'fr-CA',
    );
    expect(m.subject).toBe(
      "Modifications en attente d'approbation : Joy of Loops – Crochet Workshop",
    );
    expect(m.view.cta?.label).toBe('Examiner les modifications');
    expect(
      m.view.rows.some(
        (r) => r.label.startsWith('Prix du billet') && r.value.startsWith('Avant :'),
      ),
    ).toBe(true);
  });
});
