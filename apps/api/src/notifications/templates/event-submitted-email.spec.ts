import { NotificationType } from '@eticketsgo/shared-types';
import { buildEmailView } from './email-view';
import { renderEmailHtml } from './email-html';
import { adminConsoleLink } from '../../common/console-urls';

/**
 * "Event awaiting review", as staff receive it.
 *
 * Found in a QA demonstration: the organizer "Crochett.and.co" was named in running text, Gmail
 * read the name as a web address, and the reviewer's click from the mail went to a domain that
 * does not resolve. The mail now names the event and the organizer as OUR links, into this
 * deployment's admin console, and carries nothing that points at the organizer's own site.
 */
const ADMIN = 'https://admin-qa.eticketsgo.com';
const config = (vars: Record<string, string | undefined>) =>
  ({ get: (k: string) => vars[k] }) as never;

const view = (payload: Record<string, unknown>, locale = 'en') =>
  buildEmailView({
    type: NotificationType.EVENT_SUBMITTED,
    locale,
    subject: 'Event awaiting review: Yarn Afternoon',
    body: "Crochett.and.co submitted 'Yarn Afternoon' for review. It cannot go on sale until an admin approves it.",
    payload,
  });

const PAYLOAD = {
  eventId: 'evt_1',
  eventTitle: 'Yarn Afternoon',
  organizationId: 'org_1',
  organizationName: 'Crochett.and.co',
  link: `${ADMIN}/admin/events/evt_1`,
  organizationLink: `${ADMIN}/admin/organizers/org_1`,
};

describe('the event-awaiting-review email', () => {
  it('links the event and the organizer to their admin console pages', () => {
    const v = view(PAYLOAD);
    expect(v.rows).toEqual([
      { label: 'Event', value: 'Yarn Afternoon', url: `${ADMIN}/admin/events/evt_1` },
      { label: 'Organizer', value: 'Crochett.and.co', url: `${ADMIN}/admin/organizers/org_1` },
    ]);
    expect(v.cta).toEqual({ label: 'Review the event', url: `${ADMIN}/admin/events/evt_1` });
  });

  it('never leaves the organizer name as bare text a mail client could turn into a link', () => {
    const html = renderEmailHtml(view(PAYLOAD));
    expect(html).toContain(`<a href="${ADMIN}/admin/organizers/org_1"`);
    // On the visible page the name appears only inside our own anchor: the sentence that
    // carried it is replaced. (The hidden inbox-preview line is text in the message list.)
    const bare = html
      .replace(/<div style="[^"]*display:none[^"]*">[\s\S]*?<\/div>/, '')
      .replace(/<a [^>]*>[^<]*<\/a>/g, '');
    expect(bare).not.toContain('Crochett.and.co');
    expect(html).not.toMatch(/href="https?:\/\/crochett/i);
  });

  it('still sends, without links, when the deployment has no admin URL', () => {
    const v = view({ ...PAYLOAD, link: undefined, organizationLink: undefined });
    expect(v.rows.map((r) => r.value)).toEqual(['Yarn Afternoon', 'Crochett.and.co']);
    expect(v.rows.every((r) => !r.url)).toBe(true);
    expect(v.cta).toBeNull();
  });

  it('drops a link that is not http(s)', () => {
    const v = view({ ...PAYLOAD, organizationLink: 'javascript:alert(1)' });
    expect(v.rows[1]!.url).toBeNull();
  });

  it('is French for a French reader', () => {
    const v = view(PAYLOAD, 'fr-CA');
    expect(v.rows.map((r) => r.label)).toEqual(['Événement', 'Organisateur']);
    expect(v.cta?.label).toBe("Examiner l'événement");
  });
});

describe('admin console links', () => {
  it('are built on the deployment own console, QA and PROD alike', () => {
    expect(
      adminConsoleLink(
        config({ ADMIN_WEB_URL: 'https://admin-qa.eticketsgo.com/', APP_ENV: 'QA' }),
        '/admin/events/e1',
      ),
    ).toBe('https://admin-qa.eticketsgo.com/admin/events/e1');
    expect(
      adminConsoleLink(
        config({ ADMIN_WEB_URL: 'https://admin.eticketsgo.com', APP_ENV: 'PRODUCTION' }),
        '/admin/organizers/o1',
      ),
    ).toBe('https://admin.eticketsgo.com/admin/organizers/o1');
  });

  it('are absent, not localhost and not an error, when a deployed environment has no URL', () => {
    expect(adminConsoleLink(config({ APP_ENV: 'PRODUCTION' }), '/admin/events/e1')).toBeNull();
    expect(adminConsoleLink(config({ APP_ENV: 'LOCAL' }), '/admin/events/e1')).toBe(
      'http://localhost:3002/admin/events/e1',
    );
  });
});
