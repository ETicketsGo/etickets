import { NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from './notification-template.service';
import { buildEmailView } from './email-view';
import { renderEmailHtml } from './email-html';
import { payloadsFor, STAGE_VARIANTS } from './email-fixtures';
import { lifecycleIntentKey } from '../producers/event-lifecycle-notices.service';

/**
 * The platform team's notice that an organizer cancelled, archived, paused or moved an event
 * they reviewed (EVENT_LIFECYCLE_CHANGED).
 *
 * Each action has its own subject, the facts are rows (event and organizer linked into OUR admin
 * console, dates at the venue, status before and after, who in what role, when, why), English is
 * plain ASCII, and French says the same.
 */
const ADMIN = 'https://admin-qa.eticketsgo.com/admin';
const templates = new NotificationTemplateService();
const type = NotificationType.EVENT_LIFECYCLE_CHANGED;

const base = (market: 'IN' | 'US') => payloadsFor(market)[type];
const variant = (name: string) => STAGE_VARIANTS.find(([t, n]) => t === type && n === name)![2];

function render(payload: Record<string, unknown>, locale = 'en') {
  const out = templates.render(type, locale, payload);
  const view = buildEmailView({ type, locale, subject: out.subject, body: out.body, payload });
  return { ...out, view, rows: Object.fromEntries(view.rows.map((r) => [r.label, r])) };
}

describe('EVENT_LIFECYCLE_CHANGED email', () => {
  it('names the archived event, the organizer, the dates at the venue, who and why (India)', () => {
    const r = render(base('IN'));
    expect(r.subject).toBe('Event deleted by the organizer and archived: Ilakathamafiliya');
    expect(r.body).toContain('Lakshmi Prasanna (organizer owner) at Vijayawada Live deleted');
    expect(r.body).toContain('Status: Published to Archived.');
    expect(r.body).toContain('Reason: We moved the workshop to a new venue');
    expect(r.rows.Event).toEqual({
      label: 'Event',
      value: 'Ilakathamafiliya',
      url: `${ADMIN}/events/cmeventexample`,
    });
    expect(r.rows.Organizer.url).toBe(`${ADMIN}/organizers/cmorgexample`);
    // 15:30 UTC is 9:00 pm in Kolkata; three dates, the first named and two more counted.
    expect(r.rows.Schedule.value).toBe('29 Sept 2026, 9:00 pm (IST), and 2 more dates');
    expect(r.rows.Status.value).toBe('Published -> Archived');
    expect(r.rows['Done by'].value).toBe('Lakshmi Prasanna (organizer owner)');
    expect(r.rows['Done at'].value).toBe('20 Sept 2026, 10:45 am (IST)');
    expect(r.view.cta).toEqual({
      label: 'Open the event',
      url: `${ADMIN}/events/cmeventexample`,
    });
  });

  it('shows a US reschedule across the clock change in the venue zone, EDT then EST', () => {
    const r = render({ ...base('US'), ...variant('rescheduled') });
    expect(r.subject).toBe('Show moved by the organizer: Boise Jazz Night');
    expect(r.rows.Was.value).toBe('31 Oct 2026, 7:00 pm (EDT)');
    expect(r.rows.Now.value).toBe('7 Nov 2026, 6:00 pm (EST)');
    expect(r.rows['Done by'].value).toBe('Dana Whitfield (organizer manager)');
    expect(r.body).toContain('from 31 Oct 2026, 7:00 pm (EDT) to 7 Nov 2026, 6:00 pm (EST)');
    expect(r.rows.Reason).toBeUndefined();
  });

  it('has a subject of its own for every action', () => {
    const subjects = ['cancelled', 'show-cancelled', 'rescheduled', 'paused'].map(
      (name) => render({ ...base('IN'), ...variant(name) }).subject,
    );
    expect(subjects).toEqual([
      'Event cancelled by the organizer: Ilakathamafiliya',
      'Show cancelled by the organizer: Ilakathamafiliya',
      'Show moved by the organizer: Ilakathamafiliya',
      'Ticket sales paused by the organizer: Ilakathamafiliya',
    ]);
    expect(render({ ...base('IN'), ...variant('show-cancelled') }).rows.Show.value).toBe(
      '6 Oct 2026, 7:00 pm (IST)',
    );
  });

  it('writes English in plain ASCII', () => {
    for (const name of ['cancelled', 'show-cancelled', 'rescheduled', 'paused']) {
      for (const market of ['IN', 'US'] as const) {
        const r = render({ ...base(market), ...variant(name) });
        // eslint-disable-next-line no-control-regex
        expect(`${r.subject} ${r.body}`).toMatch(/^[\x00-\x7F]*$/);
      }
    }
  });

  it('says the same in Canadian French', () => {
    const r = render(base('US'), 'fr-CA');
    expect(r.subject).toBe("Événement supprimé par l'organisateur et archivé : Boise Jazz Night");
    expect(r.body).toContain(
      "Dana Whitfield (propriétaire de l'organisation) chez Treasure Valley Arts",
    );
    expect(r.body).toContain('Statut : Publié à Archivé.');
    expect(r.rows.Horaire.value).toContain('et 2 autres dates');
    expect(r.view.cta?.label).toBe("Ouvrir l'événement");
  });

  it('renders HTML with the links inside our own anchors', () => {
    const r = render(base('IN'));
    const html = renderEmailHtml(r.view);
    expect(html).toContain(`<a href="${ADMIN}/events/cmeventexample"`);
  });

  it('keys each notice on the event, the action and what makes it the same notice', () => {
    expect(lifecycleIntentKey({ eventId: 'e1', action: 'ARCHIVED' })).toBe(
      'event-lifecycle:e1:ARCHIVED:event',
    );
    expect(
      lifecycleIntentKey({ eventId: 'e1', action: 'RESCHEDULED', discriminator: 's1@t' }),
    ).toBe('event-lifecycle:e1:RESCHEDULED:s1@t');
  });
});
