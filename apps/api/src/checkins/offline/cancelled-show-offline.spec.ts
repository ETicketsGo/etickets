import { OfflineManifestService } from './offline-manifest.service';
import { OfflineReconciliationService } from './offline-reconciliation.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { OrgAccessService } from '../../tenancy/org-access.service';
import type { AuditService } from '../../audit/audit.service';
import type { RequestUser } from '../../common/decorators';

/*
  A cancelled show admits nobody offline either. Cancelling a show (or the whole event) does not
  touch its tickets: they stay ACTIVE on a CONFIRMED booking until the refund runs, so a list built
  from the ticket rows alone - or a delta of "tickets changed since" - kept them admissible.
*/

const USER: RequestUser = {
  id: 'u1',
  email: 'staff@e.test',
  fullName: 'Staff',
  roles: ['ORGANIZER_OWNER'] as never,
};
const config = {
  get: (k: string) => (k.includes('SECRET') ? 'manifest-secret' : undefined),
  getOrThrow: () => 'manifest-secret',
} as never;
const access = {
  assertMember: jest.fn().mockResolvedValue(undefined),
} as unknown as OrgAccessService;
const audit = { record: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;

const TICKETS = [
  { id: 'tk1', nonce: 'n1', qrVersion: 1, status: 'ACTIVE', booking: { status: 'CONFIRMED' } },
  { id: 'tk2', nonce: 'n2', qrVersion: 1, status: 'ACTIVE', booking: { status: 'CONFIRMED' } },
];

function manifestPrisma(sessionStatus: string, eventStatus: string) {
  return {
    eventSession: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'se1',
        status: sessionStatus,
        event: { id: 'ev1', organizationId: 'org1', status: eventStatus },
      }),
    },
    checkInDevice: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'dev1',
        organizationId: 'org1',
        eventId: null,
        eventSessionId: null,
        status: 'ACTIVE',
        expiresAt: null,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    ticket: { findMany: jest.fn().mockResolvedValue(TICKETS) },
    checkInManifest: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
  };
}

describe('offline list: a cancelled show', () => {
  it.each([
    ['SCHEDULED', 'PUBLISHED', true],
    ['CANCELLED', 'PUBLISHED', false],
    ['SCHEDULED', 'CANCELLED', false],
  ])('session %s, event %s -> eligible %s', async (session, event, eligible) => {
    const prisma = manifestPrisma(session, event);
    const svc = new OfflineManifestService(
      prisma as unknown as PrismaService,
      config,
      access,
      audit,
    );
    const manifest = await svc.build(USER, 'se1', 'dev1');
    expect(manifest.entries.map((e) => e.eligible)).toEqual([eligible, eligible]);
    expect(svc.verify(manifest)).toBe(true);
  });

  it('the delta sends EVERY ticket of a cancelled show as not eligible, changed or not', async () => {
    const prisma = manifestPrisma('CANCELLED', 'PUBLISHED');
    const svc = new OfflineManifestService(
      prisma as unknown as PrismaService,
      config,
      access,
      audit,
    );
    const delta = await svc.buildDelta(USER, 'se1', Date.now(), 'dev1');
    // Not limited to "updated since": the tickets themselves did not change.
    expect(prisma.ticket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { eventSessionId: 'se1' } }),
    );
    expect(delta.changes.map((c) => [c.ticketId, c.eligible])).toEqual([
      ['tk1', false],
      ['tk2', false],
    ]);
  });

  it('the delta of a show going ahead still sends only what changed', async () => {
    const prisma = manifestPrisma('SCHEDULED', 'PUBLISHED');
    const svc = new OfflineManifestService(
      prisma as unknown as PrismaService,
      config,
      access,
      audit,
    );
    await svc.buildDelta(USER, 'se1', 1000, 'dev1');
    expect(prisma.ticket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { eventSessionId: 'se1', updatedAt: { gt: new Date(1000) } },
      }),
    );
  });
});

describe('offline upload: a scan made on a show cancelled after download', () => {
  const ISSUED = {
    eventSessionId: 'se1',
    version: 1,
    deviceId: 'dev1',
    validFrom: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 30 * 60_000),
    signature: 'sig-1',
  };

  it.each([
    ['CANCELLED', 'PUBLISHED'],
    ['SCHEDULED', 'CANCELLED'],
  ])('session %s, event %s -> revoked, ticket not spent', async (session, event) => {
    const prisma = {
      organization: { findUnique: jest.fn().mockResolvedValue({ status: 'APPROVED' }) },
      checkInDevice: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'dev1', organizationId: 'org1', status: 'ACTIVE' }),
        update: jest.fn().mockResolvedValue({}),
      },
      ticket: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tk1',
          status: 'ACTIVE',
          nonce: 'n1',
          qrVersion: 1,
          eventSessionId: 'se1',
          checkIns: [],
          eventSession: { status: session, event: { organizationId: 'org1', status: event } },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      checkIn: { create: jest.fn().mockResolvedValue({}) },
      offlineReconciliationRecord: { create: jest.fn().mockResolvedValue({ id: 'rec1' }) },
      checkInManifest: { findMany: jest.fn().mockResolvedValue([ISSUED]) },
    };
    const svc = new OfflineReconciliationService(prisma as unknown as PrismaService, access, audit);
    const res = await svc.reconcile(USER, 'dev1', [
      {
        ticketId: 'tk1',
        deviceId: 'dev1',
        nonce: 'n1',
        version: 1,
        eventSessionId: 'se1',
        checkedInAt: Date.now(),
        wasOverride: false,
        manifestVersion: 1,
        manifestSignature: 'sig-1',
      },
    ]);
    expect(res).toEqual([{ ticketId: 'tk1', outcome: 'REVOKED_AFTER_DOWNLOAD' }]);
    expect(prisma.ticket.updateMany).not.toHaveBeenCalled();
    expect(prisma.checkIn.create).not.toHaveBeenCalled();
  });
});

describe('offline upload: a scan made BEFORE the cancellation stands', () => {
  const ISSUED = {
    eventSessionId: 'se1',
    version: 1,
    deviceId: 'dev1',
    validFrom: new Date(Date.now() - 60 * 60_000),
    expiresAt: new Date(Date.now() + 30 * 60_000),
    signature: 'sig-1',
  };
  const cancelledAt = new Date(Date.now() - 10 * 60_000);

  function prismaWith(session: { status: string; cancelledAt: Date | null }) {
    return {
      organization: { findUnique: jest.fn().mockResolvedValue({ status: 'APPROVED' }) },
      checkInDevice: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'dev1', organizationId: 'org1', status: 'ACTIVE' }),
        update: jest.fn().mockResolvedValue({}),
      },
      ticket: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tk1',
          status: 'ACTIVE',
          nonce: 'n1',
          qrVersion: 1,
          eventSessionId: 'se1',
          checkIns: [],
          eventSession: {
            ...session,
            event: { organizationId: 'org1', status: 'PUBLISHED', cancelledAt: null },
          },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      checkIn: { create: jest.fn().mockResolvedValue({}) },
      offlineReconciliationRecord: { create: jest.fn().mockResolvedValue({ id: 'rec1' }) },
      checkInManifest: { findMany: jest.fn().mockResolvedValue([ISSUED]) },
    };
  }
  const scanAt = (checkedInAt: number) => ({
    ticketId: 'tk1',
    deviceId: 'dev1',
    nonce: 'n1',
    version: 1,
    eventSessionId: 'se1',
    checkedInAt,
    wasOverride: false,
    manifestVersion: 1,
    manifestSignature: 'sig-1',
  });

  it('a scan 20 minutes before the cancellation is accepted and claimed', async () => {
    const prisma = prismaWith({ status: 'CANCELLED', cancelledAt });
    const svc = new OfflineReconciliationService(prisma as unknown as PrismaService, access, audit);
    const res = await svc.reconcile(USER, 'dev1', [scanAt(cancelledAt.getTime() - 20 * 60_000)]);
    expect(res).toEqual([{ ticketId: 'tk1', outcome: 'ACCEPTED' }]);
    // The claim does not require the show to still be on: the scan predates the cancellation.
    const where = prisma.ticket.updateMany.mock.calls[0][0].where;
    expect(where.eventSession.status).toBeUndefined();
    expect(prisma.checkIn.create).toHaveBeenCalled();
  });

  it('a scan after the cancellation is revoked', async () => {
    const prisma = prismaWith({ status: 'CANCELLED', cancelledAt });
    const svc = new OfflineReconciliationService(prisma as unknown as PrismaService, access, audit);
    const res = await svc.reconcile(USER, 'dev1', [scanAt(cancelledAt.getTime() + 60_000)]);
    expect(res).toEqual([{ ticketId: 'tk1', outcome: 'REVOKED_AFTER_DOWNLOAD' }]);
    expect(prisma.ticket.updateMany).not.toHaveBeenCalled();
  });

  it('no recorded cancellation time: revoked (no admission is invented)', async () => {
    const prisma = prismaWith({ status: 'CANCELLED', cancelledAt: null });
    const svc = new OfflineReconciliationService(prisma as unknown as PrismaService, access, audit);
    const res = await svc.reconcile(USER, 'dev1', [scanAt(Date.now() - 30 * 60_000)]);
    expect(res).toEqual([{ ticketId: 'tk1', outcome: 'REVOKED_AFTER_DOWNLOAD' }]);
  });
});
