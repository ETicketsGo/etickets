import { NotificationType } from '@eticketsgo/shared-types';
import { buildEmailView } from './email-view';
import { renderEmailHtml } from './email-html';
import { payloadsFor, STAGE_VARIANTS } from './email-fixtures';
import { showRange } from './review-email';

const base = payloadsFor('IN')[NotificationType.EVENT_SUBMITTED];

const view = (payload: Record<string, unknown>, locale = 'en') =>
  buildEmailView({
    type: NotificationType.EVENT_SUBMITTED,
    locale,
    subject: 'Event awaiting review',
    body: 'An organizer submitted an event.',
    payload,
  });
const rows = (payload: Record<string, unknown>, locale = 'en') =>
  view(payload, locale).rows.map((r) => [r.label, r.value]);
const variant = (name: string) =>
  ({
    ...base,
    ...STAGE_VARIANTS.find((v) => v[0] === NotificationType.EVENT_SUBMITTED && v[1] === name)![2],
  }) as Record<string, unknown>;

describe('the event-awaiting-review email carries the details a reviewer needs', () => {
  it('shows a single show in the venue zone with venue, city, price range and status', () => {
    expect(rows(base)).toEqual([
      ['Event', 'Ilakathamafiliya'],
      ['Organizer', 'Vijayawada Live'],
      ['When', 'Sun 20 Dec 2026, 6:00 pm - 8:00 pm IST'],
      ['Venue', 'Ravindra Bharathi, Hyderabad'],
      ['Tickets', expect.stringMatching(/^₹295(\.00)? to ₹490(\.00)?$/)],
      ['Status', 'Draft, now awaiting review'],
      ['Submitted', '12 Dec 2026, 6:33 pm (IST)'],
    ]);
  });

  it('shows Free for a free event and one price when every ticket costs the same', () => {
    expect(rows(variant('free')).find((r) => r[0] === 'Tickets')![1]).toBe('Free');
    const same = rows({ ...base, priceMaxMinor: 29_500 }).find((r) => r[0] === 'Tickets')![1];
    expect(same).toMatch(/^₹295(\.00)?$/);
  });

  it('lists up to six dates then "and N more dates" with the span, in New York time', () => {
    const r = rows(variant('multi-show-usa'));
    const dates = r.filter((x) => /^(Dates|)$/.test(x[0] as string));
    expect(dates).toHaveLength(7);
    expect(r.find((x) => x[0] === 'Dates')![1]).toBe('Sat 31 Oct 2026, 7:00 pm - 9:00 pm EDT');
    expect(dates[6][1]).toBe('and 2 more dates, from Sat 31 Oct 2026 to Sun 22 Nov 2026');
    expect(r.find((x) => x[0] === 'Tickets')![1]).toBe('$25.00 to $60.00');
  });

  it('names the zone the show is in on each side of the November clock change', () => {
    const before = showRange(
      'en',
      '2026-10-31T23:00:00Z',
      '2026-11-01T01:00:00Z',
      'America/New_York',
    );
    const after = showRange(
      'en',
      '2026-11-07T23:00:00Z',
      '2026-11-08T01:00:00Z',
      'America/New_York',
    );
    expect(before).toBe('Sat 31 Oct 2026, 7:00 pm - 9:00 pm EDT');
    expect(after).toBe('Sat 7 Nov 2026, 6:00 pm - 8:00 pm EST');
  });

  it('names both days for a show that runs past midnight', () => {
    expect(showRange('en', '2026-12-20T17:00:00Z', '2026-12-20T20:00:00Z', 'Asia/Kolkata')).toBe(
      'Sun 20 Dec 2026, 10:30 pm - Mon 21 Dec 2026, 1:30 am IST',
    );
  });

  it('never prints server time: no zone in the payload reads as UTC, named', () => {
    const r = rows({ ...base, timeZone: undefined });
    expect(r.find((x) => x[0] === 'When')![1]).toMatch(/UTC$/);
  });

  it('renders an older payload exactly as before: event and organizer only', () => {
    expect(rows(variant('older-payload'))).toEqual([
      ['Event', 'Ilakathamafiliya'],
      ['Organizer', 'Vijayawada Live'],
    ]);
  });

  it('keeps the review button and the links, and renders in French', () => {
    const v = view(base, 'fr-CA');
    expect(v.cta?.url).toContain('/events/cmeventexample');
    expect(v.rows[0].url).toContain('/events/cmeventexample');
    expect(v.rows.map((r) => r.label)).toEqual(
      expect.arrayContaining(['Lieu', 'Billets', 'Soumis']),
    );
    expect(renderEmailHtml(v)).toContain('Ravindra Bharathi');
  });
});
