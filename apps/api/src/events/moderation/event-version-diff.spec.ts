import { toEventVersion, versionRevision, type EventVersion } from './event-version';
import { diffEventVersions, reviewedChanges } from './event-diff';
import { formatChange } from './change-format';

/**
 * The version a reviewer approves, and the difference between two of them.
 *
 * These are the facts the admin console, the reviewer's email and the organizer portal all
 * print, so they are pinned here once: what counts as a change, what does not, and how each
 * kind of change is reported.
 */
function row(over: Record<string, unknown> = {}) {
  return {
    title: 'Joy of Loops',
    category: 'Workshop',
    typeLabel: null,
    description: 'Learn to crochet.',
    attendanceMode: 'IN_PERSON',
    feeMode: 'CUSTOMER_PAYS',
    isFree: false,
    taxCategory: null,
    refundsEnabled: true,
    refundCutoffHours: 48,
    refundPolicy: null,
    ageLimit: null,
    termsAndConditions: null,
    artists: null,
    venue: {
      id: 'ven-1',
      name: 'The Grind Cafe',
      address: 'Road 1',
      city: 'Hyderabad',
      region: 'Telangana',
      country: 'IN',
      timezone: 'Asia/Kolkata',
    },
    sessions: [
      {
        id: 's1',
        startsAt: new Date('2026-12-12T07:30:00Z'),
        endsAt: new Date('2026-12-12T10:30:00Z'),
        status: 'SCHEDULED',
        seatMapId: null,
        screen: null,
        standingSpace: null,
        ticketTypes: [
          {
            id: 't1',
            name: 'General',
            priceMinor: 29500,
            currency: 'INR',
            quantityTotal: 30,
            maxPerOrder: 10,
            status: 'ACTIVE',
            salesStartAt: null,
            salesEndAt: null,
            taxCategory: null,
          },
        ],
      },
    ],
    addOns: [],
    bundles: [],
    images: [{ id: 'img-1', position: 0 }],
    ...over,
  };
}

const v = (over: Record<string, unknown> = {}) => toEventVersion(row(over));
const ticket = (over: Record<string, unknown>) => {
  const base = row().sessions[0];
  return [{ ...base, ticketTypes: [{ ...base.ticketTypes[0], ...over }] }];
};

describe('an event version', () => {
  it('has the same revision for the same content, whatever order the rows came in', () => {
    const a = v({
      images: [
        { id: 'img-2', position: 1 },
        { id: 'img-1', position: 0 },
      ],
    });
    const b = v({
      images: [
        { id: 'img-1', position: 0 },
        { id: 'img-2', position: 1 },
      ],
    });
    expect(versionRevision(a)).toBe(versionRevision(b));
    expect(versionRevision(a)).toMatch(/^[0-9a-f]{20}$/);
  });

  it('treats blank text and missing text as the same content', () => {
    expect(versionRevision(v({ refundPolicy: '' }))).toBe(
      versionRevision(v({ refundPolicy: null })),
    );
    expect(versionRevision(v({ description: '  Learn to crochet.  ' }))).toBe(versionRevision(v()));
  });

  it('has a different revision for any content change', () => {
    expect(versionRevision(v({ title: 'Joy of Loops 2' }))).not.toBe(versionRevision(v()));
  });
});

describe('what changed between two versions', () => {
  it('lists nothing for the same version', () => {
    expect(diffEventVersions(v(), v())).toEqual([]);
  });

  it('lists one field that changed, with its value before and after', () => {
    const changes = diffEventVersions(v(), v({ title: 'Joy of Loops: Winter' }));
    expect(changes).toEqual([
      expect.objectContaining({
        field: 'title',
        kind: 'modified',
        before: 'Joy of Loops',
        after: 'Joy of Loops: Winter',
        reviewed: true,
      }),
    ]);
  });

  it('lists every field when several change, and only those', () => {
    const changes = diffEventVersions(
      v(),
      v({ description: 'New text', ageLimit: 18, refundsEnabled: false, category: 'Craft' }),
    );
    expect(changes.map((c) => c.field).sort()).toEqual(
      ['ageLimit', 'category', 'description', 'refundsEnabled'].sort(),
    );
    expect(changes.find((c) => c.field === 'ageLimit')!.kind).toBe('added');
  });

  it('lists nothing for a change that was made and then undone', () => {
    const approved = v();
    const reverted = v({ title: 'Joy of Loops' });
    expect(diffEventVersions(approved, reverted)).toEqual([]);
  });

  it.each([
    ['an increase', 34900],
    ['a decrease', 19900],
  ])('reports a ticket price %s', (_name, price) => {
    const [c] = diffEventVersions(v(), v({ sessions: ticket({ priceMinor: price }) }));
    expect(c).toMatchObject({
      field: 'ticket.priceMinor',
      group: 'tickets',
      before: 29500,
      after: price,
      currency: 'INR',
      subject: { ticket: 'General', session: '2026-12-12T07:30:00.000Z' },
    });
  });

  it('reports the stock of a ticket changing', () => {
    const [c] = diffEventVersions(v(), v({ sessions: ticket({ quantityTotal: 50 }) }));
    expect(c).toMatchObject({ field: 'ticket.quantityTotal', before: 30, after: 50 });
  });

  it('reports a show moved to another time', () => {
    const s = row().sessions[0];
    const moved = [
      {
        ...s,
        startsAt: new Date('2026-12-13T07:30:00Z'),
        endsAt: new Date('2026-12-13T10:30:00Z'),
      },
    ];
    const changes = diffEventVersions(v(), v({ sessions: moved }));
    expect(changes.map((c) => c.field)).toEqual(['session.startsAt', 'session.endsAt']);
    expect(changes[0]).toMatchObject({ group: 'schedule', timeZone: 'Asia/Kolkata' });
  });

  it('reports a ticket added and a ticket removed as such', () => {
    const s = row().sessions[0];
    const vip = { ...s.ticketTypes[0], id: 't2', name: 'VIP', priceMinor: 99900 };
    const added = diffEventVersions(
      v(),
      v({ sessions: [{ ...s, ticketTypes: [s.ticketTypes[0], vip] }] }),
    );
    expect(added).toEqual([
      expect.objectContaining({
        field: 'ticket',
        kind: 'added',
        after: expect.objectContaining({ name: 'VIP' }),
      }),
    ]);
    const removed = diffEventVersions(v(), v({ sessions: [{ ...s, ticketTypes: [] }] }));
    expect(removed).toEqual([
      expect.objectContaining({
        field: 'ticket',
        kind: 'removed',
        before: expect.objectContaining({ name: 'General' }),
      }),
    ]);
  });

  it('reports a new show with its tickets', () => {
    const s = row().sessions[0];
    const second = {
      ...s,
      id: 's2',
      startsAt: new Date('2026-12-19T07:30:00Z'),
      ticketTypes: [{ ...s.ticketTypes[0], id: 't3' }],
    };
    const changes = diffEventVersions(v(), v({ sessions: [s, second] }));
    expect(changes.map((c) => `${c.field}:${c.kind}`)).toEqual(['session:added', 'ticket:added']);
  });

  it('reports a replaced cover as one image removed and one added, neither needing review', () => {
    const changes = diffEventVersions(v(), v({ images: [{ id: 'img-9', position: 0 }] }));
    expect(changes.map((c) => `${c.field}:${c.kind}`)).toEqual(['image:removed', 'image:added']);
    expect(reviewedChanges(changes)).toEqual([]);
  });

  it('reports a move to another venue', () => {
    const changes = diffEventVersions(
      v(),
      v({ venue: { ...row().venue, id: 'ven-2', name: 'Anthara Cafe', address: 'Road 2' } }),
    );
    expect(changes.map((c) => c.field)).toEqual(['venue', 'venue.name', 'venue.address']);
  });

  it('reports add-ons and offers', () => {
    const addOn = {
      id: 'a1',
      type: 'MERCH',
      name: 'Yarn kit',
      description: null,
      priceMinor: 20000,
      currency: 'INR',
      maxPerOrder: 5,
      enabled: true,
      salesStartAt: null,
      salesEndAt: null,
    };
    const changes = diffEventVersions(
      v({ addOns: [addOn] }),
      v({ addOns: [{ ...addOn, priceMinor: 25000 }] }),
    );
    expect(changes).toEqual([
      expect.objectContaining({
        field: 'addOn.priceMinor',
        group: 'extras',
        before: 20000,
        after: 25000,
      }),
    ]);
  });
});

describe('a change in words', () => {
  const words = (version: EventVersion, other: EventVersion, limit: number | null = null) =>
    diffEventVersions(version, other).map((c) => formatChange('en', c, { textLimit: limit }));

  it('says a price in the currency it is charged in', () => {
    const [f] = words(v(), v({ sessions: ticket({ priceMinor: 34900 }) }));
    expect(f.label).toMatch(/^Ticket price \(General, 12 Dec 2026/);
    expect(f.before).toBe('₹295');
    expect(f.after).toBe('₹349');
  });

  it('says a US price in dollars', () => {
    const [f] = words(
      v({ sessions: ticket({ currency: 'USD', priceMinor: 2000 }) }),
      v({ sessions: ticket({ currency: 'USD', priceMinor: 2500 }) }),
    );
    expect([f.before, f.after]).toEqual(['$20.00', '$25.00']);
  });

  it('says a show time at the venue, with its zone', () => {
    const s = row().sessions[0];
    const [f] = words(v(), v({ sessions: [{ ...s, startsAt: new Date('2026-12-13T07:30:00Z') }] }));
    expect(f.after).toBe('13 Dec 2026, 1:00 pm (IST)');
  });

  it('summarises long text in an email and keeps it whole for the console', () => {
    const long = 'x'.repeat(1600);
    const [email] = words(v(), v({ description: long }), 160);
    expect(email.after).toMatch(/^1600 characters: "x+\.\.\."$/);
    const [consoleView] = words(v(), v({ description: long }));
    expect(consoleView.after).toBe(long);
  });

  it('says what was added and removed instead of printing nothing', () => {
    const [f] = words(v(), v({ ageLimit: 18 }));
    expect(f).toMatchObject({ kind: 'added', before: 'Not there', after: '18' });
  });
});
