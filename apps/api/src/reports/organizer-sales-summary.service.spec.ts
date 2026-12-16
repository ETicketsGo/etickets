import { NotificationType } from '@eticketsgo/shared-types';
import {
  OrganizerSalesSummaryService,
  localClock,
  previousDay,
  startOfLocalDay,
} from './organizer-sales-summary.service';

type Row = Record<string, unknown>;

function setup(
  opts: {
    flag?: string;
    zone?: { timezone: string | null; country: string | null } | null;
    bookings?: Row[];
    refunds?: Row[];
    members?: Row[];
    disabledChannels?: Record<string, string[]>;
  } = {},
) {
  const bookings = opts.bookings ?? [];
  const refunds = opts.refunds ?? [];
  const bookingFind = jest.fn().mockImplementation((args: { distinct?: string[] }) =>
    // The candidate query asks for distinct organizations; the lines query asks for the rows.
    Promise.resolve(args.distinct ? [{ organizationId: 'org1' }] : bookings),
  );
  const refundFind = jest
    .fn()
    .mockImplementation((args: { distinct?: string[] }) =>
      Promise.resolve(
        args.distinct ? (refunds.length ? [{ organizationId: 'org1' }] : []) : refunds,
      ),
    );
  const prisma = {
    booking: { findMany: bookingFind },
    refund: { findMany: refundFind },
    event: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          opts.zone === null
            ? []
            : [{ venue: opts.zone ?? { timezone: 'Asia/Kolkata', country: 'IN' } }],
        ),
    },
    organization: {
      findUnique: jest.fn().mockResolvedValue({ name: 'Stage Co', registeredCountry: null }),
    },
    organizationMember: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          opts.members ?? [
            { user: { id: 'u1', email: 'owner@example.test', locale: 'en' } },
            { user: { id: 'u2', email: 'mgr@example.test', locale: 'fr-CA' } },
          ],
        ),
    },
  };
  const send = jest.fn().mockResolvedValue(undefined);
  const resolveChannels = jest
    .fn()
    .mockImplementation(async (userId: string, _type: string, requested: string[]) =>
      requested.filter((c) => !(opts.disabledChannels?.[userId] ?? []).includes(c)),
    );
  const config = {
    get: (k: string) =>
      ({
        ORGANIZER_DAILY_SALES_SUMMARY_ENABLED: opts.flag ?? 'true',
        ORGANIZER_WEB_URL: 'https://org.example.test',
        APP_ENV: 'LOCAL',
      })[k],
  };
  const service = new OrganizerSalesSummaryService(
    prisma as never,
    { send } as never,
    { resolveChannels } as never,
    config as never,
  );
  return { service, prisma, send, resolveChannels };
}

const booking = (over: Row = {}) => ({
  eventId: 'e1',
  currency: 'INR',
  subtotalMinor: 50000,
  event: { title: 'Open Mic' },
  items: [{ quantity: 2 }, { quantity: 1 }],
  ...over,
});

// 03:00 UTC on 15 Dec = 08:30 in Kolkata on 15 Dec, so the report day is 14 Dec.
const MORNING = new Date('2026-12-15T03:00:00Z');

describe('the zone arithmetic', () => {
  it('finds the local day and hour', () => {
    expect(localClock(MORNING, 'Asia/Kolkata')).toEqual({ day: '2026-12-15', hour: 8 });
    expect(localClock(MORNING, 'America/Los_Angeles')).toEqual({ day: '2026-12-14', hour: 19 });
  });

  it('starts a local day at the right instant, including across a clock change', () => {
    expect(startOfLocalDay('2026-12-14', 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-13T18:30:00.000Z',
    );
    expect(startOfLocalDay('2026-12-14', 'America/New_York').toISOString()).toBe(
      '2026-12-14T05:00:00.000Z',
    );
    // US clocks went forward on 8 March 2026: that day is 23 hours long.
    const start = startOfLocalDay('2026-03-08', 'America/New_York');
    const next = startOfLocalDay('2026-03-09', 'America/New_York');
    expect(start.toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(next.toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect((next.getTime() - start.getTime()) / 3_600_000).toBe(23);
  });

  it('steps back one calendar day over a month end', () => {
    expect(previousDay('2026-03-01')).toBe('2026-02-28');
  });
});

describe('OrganizerSalesSummaryService', () => {
  it('sends nothing at all when the flag is not exactly "true"', async () => {
    for (const flag of ['false', 'TRUE', '1', '']) {
      const { service, send, prisma } = setup({ flag, bookings: [booking()] });
      const out = await service.runDue(MORNING);
      expect(out).toEqual({ considered: 0, organizations: 0, sent: 0, failed: 0 });
      expect(send).not.toHaveBeenCalled();
      expect(prisma.booking.findMany).not.toHaveBeenCalled();
    }
  });

  it('sends yesterday per event to every owner and manager, in the organization day', async () => {
    const { service, send, prisma } = setup({
      bookings: [booking(), booking({ subtotalMinor: 10000, items: [{ quantity: 4 }] })],
      refunds: [
        {
          amountMinor: 2500,
          booking: { eventId: 'e1', currency: 'INR', event: { title: 'Open Mic' } },
        },
      ],
    });
    const out = await service.runDue(MORNING);
    expect(out).toMatchObject({ considered: 1, organizations: 1, sent: 2, failed: 0 });

    // The window is the Kolkata calendar day 14 Dec, as UTC instants.
    const where = (
      prisma.booking.findMany.mock.calls[1][0] as {
        where: { confirmedAt: { gte: Date; lt: Date } };
      }
    ).where;
    expect(where.confirmedAt.gte.toISOString()).toBe('2026-12-13T18:30:00.000Z');
    expect(where.confirmedAt.lt.toISOString()).toBe('2026-12-14T18:30:00.000Z');

    expect(send).toHaveBeenCalledTimes(2);
    const first = send.mock.calls[0][0];
    expect(first).toMatchObject({
      type: NotificationType.ORGANIZER_DAILY_SALES_SUMMARY,
      userId: 'u1',
      channels: ['email', 'in_app'],
      payload: {
        organizationId: 'org1',
        organizationName: 'Stage Co',
        day: '2026-12-14',
        link: 'https://org.example.test/organizer/events/e1/reports',
        lines: [
          {
            eventTitle: 'Open Mic',
            currency: 'INR',
            tickets: 7,
            grossMinor: 60000,
            refundsMinor: 2500,
          },
        ],
      },
    });
    expect(send.mock.calls[1][0].locale).toBe('fr-CA');
  });

  it('reports each currency on its own line and links to the events list for several events', async () => {
    const { service, send } = setup({
      bookings: [
        booking(),
        booking({
          eventId: 'e2',
          currency: 'USD',
          subtotalMinor: 4000,
          event: { title: 'Gala' },
          items: [{ quantity: 2 }],
        }),
      ],
    });
    await service.runDue(MORNING);
    const payload = send.mock.calls[0][0].payload;
    expect(payload.link).toBe('https://org.example.test/organizer/events');
    expect(payload.lines.map((l: Row) => [l.eventTitle, l.currency, l.grossMinor])).toEqual([
      ['Gala', 'USD', 4000],
      ['Open Mic', 'INR', 50000],
    ]);
  });

  it('counts a refund on a day with no sale, and sends nothing on a day with neither', async () => {
    const refundOnly = setup({
      refunds: [
        { amountMinor: 900, booking: { eventId: 'e1', currency: 'USD', event: { title: 'Gala' } } },
      ],
    });
    await refundOnly.service.runDue(MORNING);
    expect(refundOnly.send).toHaveBeenCalledTimes(2);
    expect(refundOnly.send.mock.calls[0][0].payload.lines).toEqual([
      { eventTitle: 'Gala', currency: 'USD', tickets: 0, grossMinor: 0, refundsMinor: 900 },
    ]);

    const quiet = setup();
    const out = await quiet.service.runDue(MORNING);
    expect(quiet.send).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
  });

  it('waits for the morning in the organization zone and takes the day boundary from it', async () => {
    // 02:00 UTC is 07:30 in Kolkata: too early. 19:00 UTC is already the next morning there.
    const early = setup({ bookings: [booking()] });
    await early.service.runDue(new Date('2026-12-15T02:00:00Z'));
    expect(early.send).not.toHaveBeenCalled();

    // 12:00 UTC is 04:00 in Los Angeles: not yet its morning.
    const la = setup({
      bookings: [booking()],
      zone: { timezone: 'America/Los_Angeles', country: 'US' },
    });
    await la.service.runDue(new Date('2026-12-15T12:00:00Z'));
    expect(la.send).not.toHaveBeenCalled();

    // 16:30 UTC is 08:30 in Los Angeles on 15 Dec: the report is for 14 Dec, 08:00 UTC to 08:00 UTC.
    await la.service.runDue(new Date('2026-12-15T16:30:00Z'));
    const call = la.send.mock.calls[0][0];
    expect(call.payload.day).toBe('2026-12-14');
    const where = (
      la.prisma.booking.findMany.mock.calls.at(-1)?.[0] as {
        where: { confirmedAt: { gte: Date; lt: Date } };
      }
    ).where;
    expect(where.confirmedAt.gte.toISOString()).toBe('2026-12-14T08:00:00.000Z');
    expect(where.confirmedAt.lt.toISOString()).toBe('2026-12-15T08:00:00.000Z');
  });

  it('names the same day for every rerun, so the notification dedupe key is identical', async () => {
    const { service, send } = setup({ bookings: [booking()] });
    await service.runDue(new Date('2026-12-15T03:00:00Z'));
    await service.runDue(new Date('2026-12-15T09:30:00Z'));
    const keys = send.mock.calls.map(
      ([i]) => `${i.userId}|${i.payload.organizationId}|${i.payload.day}`,
    );
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).toBe(keys[2]);
  });

  it('respects a person who turned it off, per channel', async () => {
    const { service, send } = setup({
      bookings: [booking()],
      disabledChannels: { u1: ['email', 'in_app'], u2: ['email'] },
    });
    const out = await service.runDue(MORNING);
    expect(out.sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ userId: 'u2', channels: ['in_app'] });
  });

  it('keeps going when one organization fails', async () => {
    const { service, prisma, send } = setup({ bookings: [booking()] });
    prisma.event.findMany.mockRejectedValueOnce(new Error('db down'));
    const out = await service.runDue(MORNING);
    expect(out).toMatchObject({ considered: 1, failed: 1, sent: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});
