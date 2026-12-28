import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ShowsService } from './shows.service';
import { EventSeatAvailabilityService } from './event-seat-availability.service';
import {
  availableSeatsByTicketType,
  seatedStockByTicketType,
} from '../inventory/seated-availability';
import { SeatBasedInventoryStrategy } from '../inventory/seat-based.strategy';
import { Prisma } from '@prisma/client';
import { assertWholeRows, singleWholeUnitSize } from '../inventory/whole-rows';
import { capacityByEvent, seatCountsBySession } from './session-seat-counts';

/**
 * integration-real-postgres - seats an organizer closes or hides for ONE event.
 *
 * The owner's case: a four-sided arena whose corner blocks see nothing at a concert, and seats
 * behind the stage. Proven against a real database because the guards are SQL WHERE clauses:
 * a sold seat must stay sold, a house seat must stay a house seat, and a buyer must never be
 * offered - or even shown - what the organizer took away. Skips when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../.env', '../../../../.env']) {
    try {
      const txt = readFileSync(resolve(__dirname, p), 'utf8');
      const m = txt.match(/^DATABASE_URL=(.*)$/m);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

const ORGANIZER_ID = `itest-esa-${Date.now()}`;
const ORGANIZER = { id: ORGANIZER_ID, email: 'e@t.test', fullName: 'E', roles: [] } as never;
const allowAll = { assertMember: async () => undefined } as never;
const cfg = { get: () => 15 } as never;

describe('integration-real-postgres: event seat availability', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  let shows: ShowsService;
  let seating: EventSeatAvailabilityService;

  const suffix = `esa-${Date.now()}`;
  let orgId = '';
  let cinemaId = '';
  let screenId = '';
  let movieId = '';
  let sessionId = '';
  let eventId = '';

  /** North: 2 rows of 4. NW corner: 1 row of 3. Backstage: 1 row of 4. 15 seats. */
  const LAYOUT = {
    name: 'Arena',
    sections: [
      {
        name: 'North',
        categoryName: 'Lower',
        basePriceMinor: 120_000,
        rowLabels: ['A', 'B'],
        seatsPerRow: 4,
      },
      {
        name: 'NW corner',
        categoryName: 'Corner',
        basePriceMinor: 60_000,
        rowLabels: ['A'],
        seatsPerRow: 3,
      },
      {
        name: 'Backstage',
        categoryName: 'Behind',
        basePriceMinor: 40_000,
        rowLabels: ['A'],
        seatsPerRow: 4,
      },
    ],
  };

  const showSeat = async (section: string, row: string, seat: string) =>
    db!.showSeat.findFirst({
      where: {
        eventSessionId: sessionId,
        seat: { label: seat, row: { label: row, section: { name: section } } },
      },
    });

  beforeAll(async () => {
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[integration-real-postgres] SKIPPED - DB unavailable');
      return;
    }
    const audit = { record: async () => undefined } as never;
    /* A real person: who closed a seat is written on it. */
    await db.user.create({
      data: {
        id: ORGANIZER_ID,
        email: `${ORGANIZER_ID}@example.test`,
        passwordHash: 'x',
        fullName: 'E',
      },
    });
    shows = new ShowsService(db as never, allowAll, audit, cfg);
    seating = new EventSeatAvailabilityService(db as never, allowAll, audit);

    const org = await db.organization.create({
      data: { name: `Esa ${suffix}`, slug: `esa-${suffix}`, status: 'APPROVED' },
    });
    orgId = org.id;
    const venue = await db.venue.create({
      data: { organizationId: orgId, name: `V ${suffix}`, city: 'Hyderabad', country: 'India' },
    });
    const cinema = await db.cinema.create({
      data: { organizationId: orgId, venueId: venue.id, name: `C ${suffix}`, city: 'Hyderabad' },
    });
    cinemaId = cinema.id;
    screenId = (
      await db.screen.create({
        data: { cinemaId, name: `S ${suffix}`, screenType: '2D', capacity: 15 },
      })
    ).id;
    movieId = (
      await db.movie.create({
        data: {
          organizationId: orgId,
          title: `Esa ${suffix}`,
          slug: `esa-${suffix}`,
          status: 'PUBLISHED',
          runtimeMinutes: 100,
          language: 'English',
        },
      })
    ).id;
    await shows.generateSeatMap(ORGANIZER, screenId, LAYOUT as never);
    /* The layout marks North A1 as restricted view and the corner's seat 3 as a house seat. */
    await db.seat.updateMany({
      where: { seatMap: { screenId }, label: '1', row: { label: 'A', section: { name: 'North' } } },
      data: { kind: 'RESTRICTED_VIEW' },
    });
    await db.seat.updateMany({
      where: { seatMap: { screenId }, label: '3', row: { section: { name: 'NW corner' } } },
      data: { kind: 'HOUSE' },
    });
    const scheduled = await shows.scheduleShow(ORGANIZER, movieId, {
      screenId,
      startsAt: new Date(Date.now() + 200 * 86_400_000),
      endsAt: new Date(Date.now() + 200 * 86_400_000 + 3 * 3_600_000),
    } as never);
    sessionId = scheduled.sessionId;
    const session = await db.eventSession.findUnique({ where: { id: sessionId } });
    eventId = session.eventId;
    await db.event.update({ where: { id: eventId }, data: { status: 'PUBLISHED' } });
  }, 120_000);

  afterAll(async () => {
    if (!db || !available) return;
    await db.showSeat.deleteMany({ where: { seat: { seatMap: { screenId } } } });
    await db.ticketInventory.deleteMany({ where: { ticketType: { eventSession: { screenId } } } });
    await db.ticketType.deleteMany({ where: { eventSession: { screenId } } });
    await db.eventSession.deleteMany({ where: { screenId } });
    await db.event.deleteMany({ where: { organizationId: orgId } });
    await db.movie.deleteMany({ where: { organizationId: orgId } });
    await db.seat.deleteMany({ where: { seatMap: { screenId } } });
    await db.seatRow.deleteMany({ where: { section: { seatMap: { screenId } } } });
    await db.seatSection.deleteMany({ where: { seatMap: { screenId } } });
    await db.seatCategory.deleteMany({ where: { seatMap: { screenId } } });
    await db.seatMap.deleteMany({ where: { screenId } });
    await db.screen.deleteMany({ where: { cinemaId } });
    await db.cinema.deleteMany({ where: { organizationId: orgId } });
    await db.venue.deleteMany({ where: { organizationId: orgId } });
    await db.organization.deleteMany({ where: { id: orgId } });
    await db.user.deleteMany({ where: { id: ORGANIZER_ID } });
    await db.$disconnect();
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      60_000,
    );

  const freeSeats = async () => {
    const types = await db!.ticketType.findMany({
      where: { eventSessionId: sessionId },
      select: { id: true, name: true },
    });
    const map = await availableSeatsByTicketType(
      db as never,
      types.map((t: { id: string }) => t.id),
    );
    return Object.fromEntries(
      types.map((t: { id: string; name: string }) => [t.name, map.get(t.id)]),
    );
  };

  maybe('a restricted-view seat starts closed and a house seat held back', async () => {
    expect((await showSeat('North', 'A', '1'))!.overrideKind).toBe('CLOSED');
    expect((await showSeat('NW corner', 'A', '3'))!.overrideKind).toBe('HOUSE');
    const s = await seating.summary(ORGANIZER, eventId, sessionId);
    expect(s.totals).toMatchObject({
      physical: 15,
      onSale: 13,
      closed: 1,
      house: 1,
      restrictedView: 1,
      restrictedViewOnSale: 0,
    });
  });

  maybe('available counts the seats a buyer can take, not the counters', async () => {
    /* Lower: 8 seats, 1 restricted (closed). Corner: 3 seats, 1 house. */
    expect(await freeSeats()).toEqual({ Lower: 7, Corner: 2, Behind: 4 });
  });

  /*
    The stock behind the "Filling fast" badge. Capacity is what could be sold at all: a closed
    restricted-view seat and a house seat are out of it. A HELD seat is still capacity but is not
    a sale; only a SOLD seat counts as sold, so an abandoned cart cannot push a show to "filling fast".
  */
  maybe('seated stock: closed and house seats are not capacity; held is not sold', async () => {
    const stock = async () => {
      const types = await db!.ticketType.findMany({
        where: { eventSessionId: sessionId },
        select: { id: true, name: true },
      });
      const map = await seatedStockByTicketType(
        db as never,
        types.map((t: { id: string }) => t.id),
      );
      return Object.fromEntries(
        types.map((t: { id: string; name: string }) => [t.name, map.get(t.id)]),
      );
    };
    /* Lower: 8 seats, 1 restricted-view (closed). Corner: 3, 1 house. Behind: 4. */
    expect(await stock()).toEqual({
      Lower: { capacity: 7, sold: 0 },
      Corner: { capacity: 2, sold: 0 },
      Behind: { capacity: 4, sold: 0 },
    });
    const seat = (await showSeat('North', 'B', '2'))!;
    await db!.showSeat.update({ where: { id: seat.id }, data: { status: 'HELD' } });
    expect((await stock()).Lower).toEqual({ capacity: 7, sold: 0 });
    await db!.showSeat.update({ where: { id: seat.id }, data: { status: 'SOLD' } });
    expect((await stock()).Lower).toEqual({ capacity: 7, sold: 1 });
    await db!.showSeat.update({ where: { id: seat.id }, data: { status: 'AVAILABLE' } });
  });

  maybe(
    'closing a section never takes a sold seat; the buyer sees the rest unavailable',
    async () => {
      await db!.showSeat.update({
        where: { id: (await showSeat('North', 'B', '2'))!.id },
        data: { status: 'SOLD' },
      });
      const r = await seating.apply(ORGANIZER, eventId, {
        action: 'CLOSE',
        target: { sections: ['North', 'NW corner'] },
      });
      expect(r.sessions[0]).toMatchObject({ matched: 11, keptSold: 1, keptOtherBlock: 1 });
      /* 6 North on sale + 2 corner on sale + the already-closed restricted seat. */
      expect(r.sessions[0].changed).toBe(9);
      expect((await showSeat('North', 'B', '2'))!.status).toBe('SOLD');
      expect((await showSeat('NW corner', 'A', '3'))!.overrideKind).toBe('HOUSE');
      expect(await freeSeats()).toEqual({ Lower: 0, Corner: 0, Behind: 4 });

      const layout = (await shows.getPublicSeatLayout(sessionId)) as {
        sections: { name: string; rows: { seats: { status: string }[] }[] }[];
      };
      const north = layout.sections.find((s) => s.name === 'North')!;
      expect(north.rows.flatMap((r) => r.seats).some((s) => s.status === 'AVAILABLE')).toBe(false);
    },
  );

  maybe('hiding the seats behind the stage removes them from the buyer entirely', async () => {
    const r = await seating.apply(ORGANIZER, eventId, {
      action: 'HIDE',
      target: { sections: ['Backstage'] },
    });
    expect(r.sessions[0].changed).toBe(4);
    const layout = (await shows.getPublicSeatLayout(sessionId)) as { sections: { name: string }[] };
    expect(layout.sections.map((s) => s.name)).not.toContain('Backstage');
    expect((await seating.summary(ORGANIZER, eventId, sessionId)).totals.hidden).toBe(4);
  });

  maybe('opening releases only what was closed or hidden here; house and sold stay', async () => {
    const r = await seating.apply(ORGANIZER, eventId, {
      action: 'OPEN',
      target: { everything: true },
    });
    expect(r.sessions[0].keptSold).toBe(1);
    expect((await showSeat('NW corner', 'A', '3'))!.overrideKind).toBe('HOUSE');
    expect((await showSeat('North', 'B', '2'))!.status).toBe('SOLD');
    const t = (await seating.summary(ORGANIZER, eventId, sessionId)).totals;
    /* "Everything" does not include restricted view: that is only ever opened by name. */
    expect(t).toMatchObject({ physical: 15, sold: 1, house: 1, closed: 1, hidden: 0, onSale: 12 });
    expect(t.restrictedViewOnSale).toBe(0);
  });

  maybe('selling restricted view never reopens a block the organizer closed', async () => {
    await seating.apply(ORGANIZER, eventId, { action: 'CLOSE', target: { sections: ['North'] } });
    const r = await seating.apply(ORGANIZER, eventId, {
      action: 'OPEN',
      target: { restrictedView: true },
    });
    expect(r.sessions[0].changed).toBe(0);
    expect((await showSeat('North', 'A', '1'))!.status).toBe('BLOCKED');

    await seating.apply(ORGANIZER, eventId, { action: 'OPEN', target: { sections: ['North'] } });
    expect((await showSeat('North', 'A', '1'))!.status).toBe('BLOCKED');
    const opened = await seating.apply(ORGANIZER, eventId, {
      action: 'OPEN',
      target: { restrictedView: true },
    });
    expect(opened.sessions[0].changed).toBe(1);
    expect((await showSeat('North', 'A', '1'))!.status).toBe('AVAILABLE');
    expect((await seating.summary(ORGANIZER, eventId, sessionId)).totals.restrictedViewOnSale).toBe(
      1,
    );
  });

  maybe('single rows and seats, by name', async () => {
    const r = await seating.apply(ORGANIZER, eventId, {
      action: 'CLOSE',
      target: {
        rows: [{ section: 'North', row: 'A' }],
        seats: [{ section: 'Backstage', row: 'A', seat: '4' }],
      },
    });
    expect(r.sessions[0].changed).toBe(5);
    await seating.apply(ORGANIZER, eventId, { action: 'OPEN', target: { everything: true } });
  });

  maybe('one closed seat does not keep the restricted seat in its row shut', async () => {
    await seating.apply(ORGANIZER, eventId, {
      action: 'CLOSE',
      target: { restrictedView: true, seats: [{ section: 'North', row: 'A', seat: '2' }] },
    });
    expect((await showSeat('North', 'A', '1'))!.status).toBe('BLOCKED');
    const r = await seating.apply(ORGANIZER, eventId, {
      action: 'OPEN',
      target: { restrictedView: true },
    });
    expect(r.sessions[0].changed).toBe(1);
    expect((await showSeat('North', 'A', '1'))!.status).toBe('AVAILABLE');
    expect((await showSeat('North', 'A', '2'))!.status).toBe('BLOCKED');
    await seating.apply(ORGANIZER, eventId, {
      action: 'OPEN',
      target: { seats: [{ section: 'North', row: 'A', seat: '2' }] },
    });
  });

  maybe('a sold seat in a hidden block comes back hidden when it is refunded', async () => {
    const sold = (await showSeat('North', 'B', '2'))!;
    expect(sold.status).toBe('SOLD');
    await seating.apply(ORGANIZER, eventId, { action: 'HIDE', target: { sections: ['North'] } });
    expect((await showSeat('North', 'B', '2'))!).toMatchObject({
      status: 'SOLD',
      eventClosedKind: 'HIDDEN',
    });
    const layout = (await shows.getPublicSeatLayout(sessionId)) as { sections: { name: string }[] };
    expect(layout.sections.map((x) => x.name)).not.toContain('North');

    await new SeatBasedInventoryStrategy().refund(
      db as never,
      {
        eventSessionId: sessionId,
        tickets: [{ seatId: sold.seatId, ticketTypeId: 'none' }],
      } as never,
    );
    expect((await showSeat('North', 'B', '2'))!).toMatchObject({
      status: 'BLOCKED',
      overrideKind: 'HIDDEN',
    });
    expect(await freeSeats()).toMatchObject({ Lower: 0 });

    await seating.apply(ORGANIZER, eventId, {
      action: 'OPEN',
      target: { everything: true, restrictedView: true },
    });
    expect((await showSeat('North', 'B', '2'))!).toMatchObject({
      status: 'AVAILABLE',
      overrideKind: null,
      eventClosedKind: null,
    });
  });

  maybe(
    'one set of counts: closed, hidden and house seats are not on sale; sold stays sold',
    async () => {
      const counts = async () =>
        (await seatCountsBySession(db as never, [sessionId])).get(sessionId);
      /* Everything is open here, apart from the corner's house seat. */
      expect(await counts()).toEqual({
        physical: 15,
        sellable: 14,
        sold: 0,
        held: 0,
        available: 14,
        partSoldUnits: 0,
      });

      await db!.showSeat.update({
        where: { id: (await showSeat('North', 'B', '2'))!.id },
        data: { status: 'SOLD' },
      });
      await seating.apply(ORGANIZER, eventId, {
        action: 'CLOSE',
        target: { sections: ['Backstage'] },
      });
      await seating.apply(ORGANIZER, eventId, { action: 'HIDE', target: { sections: ['North'] } });
      const c = await counts();
      /* 4 closed + 7 hidden (the sold seat stays sold) + 1 house = 12 blocked. */
      expect(c).toEqual({
        physical: 15,
        sellable: 3,
        sold: 1,
        held: 0,
        available: 2,
        partSoldUnits: 0,
      });
      const t = (await seating.summary(ORGANIZER, eventId, sessionId)).totals;
      expect(c!.sellable).toBe(t.onSale + t.sold + t.held);

      await seating.apply(ORGANIZER, eventId, { action: 'OPEN', target: { everything: true } });
      await db!.showSeat.update({
        where: { id: (await showSeat('North', 'B', '2'))!.id },
        data: { status: 'AVAILABLE', eventClosedKind: null },
      });
    },
  );

  maybe('a cancelled date cannot be changed', async () => {
    const before = await db.eventSession.findUnique({ where: { id: sessionId } });
    await db.eventSession.update({ where: { id: sessionId }, data: { status: 'CANCELLED' } });
    try {
      await expect(
        seating.apply(ORGANIZER, eventId, {
          sessionIds: [sessionId],
          action: 'OPEN',
          target: { everything: true },
        }),
      ).rejects.toThrow(/cancelled/);
      /* Reading it is still fine. */
      await expect(seating.summary(ORGANIZER, eventId, sessionId)).resolves.toBeTruthy();
    } finally {
      await db.eventSession.update({ where: { id: sessionId }, data: { status: before.status } });
    }
  });

  maybe('a date from another event is refused', async () => {
    await expect(
      seating.apply(ORGANIZER, eventId, {
        sessionIds: ['ckzzzzzzzzzzzzzzzzzzzzzzz'],
        action: 'CLOSE',
        target: { everything: true },
      }),
    ).rejects.toThrow(/not part of this event/);
  });

  maybe('somebody outside the organization is refused before anything is read', async () => {
    const stranger = new EventSeatAvailabilityService(
      db as never,
      {
        assertMember: async () => {
          throw new Error('Forbidden');
        },
      } as never,
    );
    await expect(stranger.summary(ORGANIZER, eventId, sessionId)).rejects.toThrow('Forbidden');
    await expect(
      stranger.apply(ORGANIZER, eventId, { action: 'HIDE', target: { everything: true } }),
    ).rejects.toThrow('Forbidden');
  });

  maybe(
    'a box is held whole: part of it is refused, a house seat in it is not required',
    async () => {
      await seating.apply(ORGANIZER, eventId, {
        action: 'OPEN',
        target: { everything: true, restrictedView: true },
      });
      await db.seatSection.updateMany({
        where: { name: 'Backstage', seatMap: { screenId } },
        data: { soldWhole: true, arrangement: 'BOXES' },
      });
      const box = await Promise.all(['1', '2', '3', '4'].map((n) => showSeat('Backstage', 'A', n)));
      const ids = box.map((b) => b!.seatId);
      await expect(assertWholeRows(db as never, sessionId, ids.slice(0, 2))).rejects.toThrow(
        /Backstage A is a box sold as a whole. Choose all 4/,
      );
      await expect(assertWholeRows(db as never, sessionId, ids)).resolves.toBeUndefined();

      /* Seat 4 kept back by the house: the box is the 3 open seats. */
      await db.showSeat.update({
        where: { id: box[3]!.id },
        data: { status: 'BLOCKED', overrideKind: 'HOUSE' },
      });
      await expect(
        assertWholeRows(db as never, sessionId, ids.slice(0, 3)),
      ).resolves.toBeUndefined();
      /* The whole open box sizes a pay-at-venue reservation; part of it, or more, does not. */
      await expect(singleWholeUnitSize(db as never, sessionId, ids.slice(0, 3))).resolves.toBe(3);
      await expect(
        singleWholeUnitSize(db as never, sessionId, ids.slice(0, 2)),
      ).resolves.toBeNull();
      /*
        Seat 3 is sold (one ticket of the box kept after a partial refund). The rest are NOT
        sold seat by seat: the box is off sale, the sold seat is untouched, and every count a
        buyer or the organizer reads leaves the two free seats out.
      */
      await db.showSeat.update({ where: { id: box[2]!.id }, data: { status: 'SOLD' } });
      await expect(assertWholeRows(db as never, sessionId, ids.slice(0, 2))).rejects.toThrow(
        /Backstage A is a box sold as a whole and part of it is already sold/,
      );
      await expect(assertWholeRows(db as never, sessionId, ids.slice(0, 1))).rejects.toThrow(
        /part of it is already sold/,
      );
      await expect(
        singleWholeUnitSize(db as never, sessionId, ids.slice(0, 2)),
      ).resolves.toBeNull();
      expect((await freeSeats()).Behind).toBe(0);
      const layout = (await shows.getPublicSeatLayout(sessionId)) as {
        sections: { name: string; rows: { seats: { status: string }[] }[] }[];
      };
      const backstage = layout.sections.find((x) => x.name === 'Backstage')!;
      expect(backstage.rows.flatMap((r) => r.seats).map((x) => x.status)).toEqual([
        'BLOCKED',
        'BLOCKED',
        'SOLD',
        'BLOCKED',
      ]);
      const counts = (await seatCountsBySession(db as never, [sessionId])).get(sessionId)!;
      expect(counts.partSoldUnits).toBe(2);
      const panel = await seating.summary(ORGANIZER, eventId, sessionId);
      expect(panel.totals.partSoldUnits).toBe(2);
      expect(panel.totals.onSale).toBe(counts.available);
      expect(panel.totals.sold).toBe(counts.sold);
      const caps = await capacityByEvent(db as never, Prisma.sql`e."id" = ${eventId}`);
      expect(caps.get(eventId)!.seatCapacity).toBe(counts.sellable);
      expect(caps.get(eventId)!.seatSold).toBe(counts.sold);
      await db.showSeat.update({ where: { id: box[2]!.id }, data: { status: 'AVAILABLE' } });
      expect(
        (await seatCountsBySession(db as never, [sessionId])).get(sessionId)!.partSoldUnits,
      ).toBe(0);
      /* Ordinary blocks are untouched by the rule. */
      const north = (await showSeat('North', 'B', '1'))!;
      await expect(
        assertWholeRows(db as never, sessionId, [north.seatId]),
      ).resolves.toBeUndefined();
      await db.showSeat.update({
        where: { id: box[3]!.id },
        data: { status: 'AVAILABLE', overrideKind: null },
      });
    },
  );
});
