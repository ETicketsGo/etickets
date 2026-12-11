import { CounterSalesService } from './counter-sales.service';

/**
 * The counter lists what can be sold right now: dates to come, and running dates of an event
 * that keeps selling while it runs, labelled as started. A running date whose sales closed
 * (the stop-before-end minutes) is not listed.
 */
const HOUR = 3_600_000;

function session(id: string, startsInHours: number, event: Record<string, unknown>) {
  const startsAt = new Date(Date.now() + startsInHours * HOUR);
  return {
    id,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 3 * HOUR),
    seatMapId: null,
    screen: null,
    event: {
      id: `ev-${id}`,
      title: `Show ${id}`,
      isFree: false,
      venue: null,
      experienceType: 'EVENT',
      sellDuringEvent: false,
      sellDuringEventStopMinutes: 0,
      ...event,
    },
    ticketTypes: [],
  };
}

function setup(rows: unknown[]) {
  const prisma = { eventSession: { findMany: jest.fn().mockResolvedValue(rows) } };
  const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
  const service = new CounterSalesService(
    prisma as never,
    access as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, prisma };
}

describe('counter sessions', () => {
  it('asks for dates to come or running dates of events that sell while they run', async () => {
    const { service, prisma } = setup([]);
    await service.shows({ id: 'u1' } as never, 'org-1');
    const where = prisma.eventSession.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([
      { startsAt: { gt: expect.any(Date) } },
      expect.objectContaining({
        endsAt: { gt: expect.any(Date) },
        event: { sellDuringEvent: true, experienceType: { not: 'MOVIE' } },
      }),
    ]);
  });

  it('lists a running date still on sale as started, and drops one whose sales closed', async () => {
    const { service } = setup([
      session('running', -1, { sellDuringEvent: true }),
      session('closing', -1, { sellDuringEvent: true, sellDuringEventStopMinutes: 150 }),
      session('later', 24, {}),
    ]);
    const rows = await service.shows({ id: 'u1' } as never, 'org-1');
    expect(rows.map((r) => [r.sessionId, r.started])).toEqual([
      ['running', true],
      ['later', false],
    ]);
    const running = rows[0];
    expect(new Date(running.salesCloseAt).getTime()).toBeGreaterThan(Date.now());
  });
});
