import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { IS_PUBLIC_KEY } from '../common/decorators';
import { SavedEventsController } from './saved-events.controller';
import { SAVED_EVENTS_MAX, SavedEventsService } from './saved-events.service';

const USER = { id: 'u1' } as never;

function setup(
  opts: {
    event?: { id: string; status: string } | null;
    existing?: { eventId: string; createdAt: Date } | null;
    count?: number;
    rows?: { eventId: string; createdAt: Date }[];
  } = {},
) {
  const created = new Date('2026-12-15T10:00:00Z');
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'u1' }]),
    savedEvent: {
      findUnique: jest.fn().mockResolvedValue(opts.existing ?? null),
      count: jest.fn().mockResolvedValue(opts.count ?? 0),
      create: jest.fn().mockResolvedValue({ eventId: 'e1', createdAt: created }),
    },
  };
  const prisma = {
    event: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          opts.event === undefined ? { id: 'e1', status: 'PUBLISHED' } : opts.event,
        ),
    },
    savedEvent: {
      findMany: jest.fn().mockResolvedValue(opts.rows ?? []),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: jest.fn().mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { service: new SavedEventsService(prisma as never), prisma, tx };
}

describe('SavedEventsService', () => {
  it("lists only the caller's events, newest first, as ids", async () => {
    const { service, prisma } = setup({
      rows: [{ eventId: 'e2', createdAt: new Date('2026-12-15T09:00:00Z') }],
    });
    await expect(service.list(USER)).resolves.toEqual({
      data: [{ eventId: 'e2', savedAt: '2026-12-15T09:00:00.000Z' }],
      max: SAVED_EVENTS_MAX,
    });
    expect(prisma.savedEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1' }, take: SAVED_EVENTS_MAX }),
    );
  });

  it("saves an event under a lock on the person's row", async () => {
    const { service, tx } = setup();
    await expect(service.save(USER, 'e1')).resolves.toEqual({
      eventId: 'e1',
      savedAt: '2026-12-15T10:00:00.000Z',
    });
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.savedEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: { userId: 'u1', eventId: 'e1' } }),
    );
  });

  it('saving again is a no-op that returns the same answer (idempotent PUT)', async () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const { service, tx } = setup({
      existing: { eventId: 'e1', createdAt: at },
      count: SAVED_EVENTS_MAX,
    });
    await expect(service.save(USER, 'e1')).resolves.toEqual({
      eventId: 'e1',
      savedAt: at.toISOString(),
    });
    expect(tx.savedEvent.create).not.toHaveBeenCalled();
  });

  it('refuses the 201st event with a clear message, but still accepts one already saved', async () => {
    const { service, tx } = setup({ count: SAVED_EVENTS_MAX });
    await expect(service.save(USER, 'e1')).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('200'),
    });
    expect(tx.savedEvent.create).not.toHaveBeenCalled();
    const ok = setup({ count: SAVED_EVENTS_MAX - 1 });
    await expect(ok.service.save(USER, 'e1')).resolves.toBeDefined();
  });

  it.each(['DRAFT', 'UNDER_REVIEW', 'ARCHIVED'])(
    'answers not found for a %s event',
    async (status) => {
      const { service, prisma } = setup({ event: { id: 'e1', status } });
      await expect(service.save(USER, 'e1')).rejects.toMatchObject({ status: 404 });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('answers not found for an event that does not exist', async () => {
    const { service } = setup({ event: null });
    await expect(service.save(USER, 'nope')).rejects.toMatchObject({ status: 404 });
  });

  it("removes only the caller's row, and removing what is not saved is fine", async () => {
    const { service, prisma } = setup();
    await service.remove(USER, 'e1');
    expect(prisma.savedEvent.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1', eventId: 'e1' },
    });
  });
});

describe('saved events: who may call, and what is removed with what', () => {
  it('is not a public route: sign-in is required (the global guard applies)', () => {
    const proto = SavedEventsController.prototype as unknown as Record<string, object>;
    for (const name of ['list', 'save', 'remove']) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, proto[name])).toBeUndefined();
    }
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, SavedEventsController)).toBeUndefined();
    expect(Reflect.getMetadata('path', SavedEventsController)).toBe('users/me/saved-events');
  });

  it('cascades from the user and from the event, one row per pair', () => {
    const schema = readFileSync(resolve(__dirname, '../../prisma/schema.prisma'), 'utf8');
    const model = schema.slice(schema.indexOf('model SavedEvent {'));
    expect(model).toContain(
      'user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)',
    );
    expect(model).toContain(
      'event     Event    @relation(fields: [eventId], references: [id], onDelete: Cascade)',
    );
    expect(model).toContain('@@unique([userId, eventId])');
    const sql = readFileSync(
      resolve(__dirname, '../../prisma/migrations/20261222090000_saved_events/migration.sql'),
      'utf8',
    );
    expect(sql).toContain(
      '"SavedEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE',
    );
    expect(sql).toContain(
      '"SavedEvent_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE',
    );
    expect(sql).not.toMatch(/DROP|ALTER TABLE "(?!SavedEvent)/);
  });
});
