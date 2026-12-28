import { EventStatus, NotificationType } from '@eticketsgo/shared-types';
import { EventsService } from './events.service';
import { EventModerationService } from './moderation/event-moderation.service';

/**
 * Reviewing the changes to an approved event, end to end through EventsService, on an
 * in-memory event and audit log.
 *
 * ── WHAT WAS WRONG ─────────────────────────────────────────────────────────────────
 * An approved event that came back to review sent the reviewer a generic "event awaiting
 * review" and showed them the whole event, with nothing saying what had changed - and nothing
 * kept what had been approved, so nobody could have said. A price changed while paused went
 * back on sale on resume without review. And an approval was of whatever the event was at the
 * moment the button landed, even if the organizer had changed it since the page was loaded.
 */
const ORGANIZER = { id: 'u-org', email: 'o@t.test', fullName: 'Omar', roles: [] } as never;
const ADMIN = { id: 'u-admin', email: 'a@t.test', fullName: 'Aditi', roles: ['ADMIN'] } as never;

type Row = Record<string, unknown> & { createdAt: Date; id: string };

function world(over: { status?: string; autoApprove?: boolean } = {}) {
  let clock = Date.parse('2026-12-07T10:00:00Z');
  const tick = () => new Date((clock += 1000));
  const event = {
    id: 'ev-1',
    organizationId: 'org-1',
    venueId: 'ven-1',
    status: over.status ?? EventStatus.DRAFT,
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
    publishedAt: null as Date | null,
    reviewNote: null as string | null,
    needsReviewOnResume: false,
    pausedByAdminAt: null,
    venue: {
      id: 'ven-1',
      name: 'The Grind Cafe',
      address: null,
      city: 'Hyderabad',
      region: null,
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
  };
  const audit: Row[] = [];
  let n = 0;
  const write = (e: Record<string, unknown>) => {
    audit.push({
      ...e,
      metadata: e.metadata ?? null,
      id: `a${String(++n).padStart(4, '0')}`,
      createdAt: tick(),
    });
  };
  const matches = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'createdAt') return r.createdAt > (v as { gt: Date }).gt;
      if (v && typeof v === 'object' && 'in' in (v as object))
        return (v as { in: unknown[] }).in.includes(r[k]);
      return r[k] === v;
    });
  const newestFirst = (rows: Row[]) =>
    [...rows].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
    );
  const withActor = (r: Row) => ({
    ...r,
    actor:
      r.actorUserId === 'u-admin'
        ? { id: 'u-admin', fullName: 'Aditi' }
        : r.actorUserId
          ? { id: 'u-org', fullName: 'Omar' }
          : null,
  });

  const prisma: Record<string, unknown> = {
    event: {
      findUnique: jest.fn(async () => structuredClone(event)),
      update: jest.fn(async ({ where, data }) => {
        if (where.status && where.status !== event.status)
          throw Object.assign(new Error('gone'), { code: 'P2025' });
        Object.assign(event, data);
        return structuredClone(event);
      }),
    },
    auditLog: {
      findMany: jest.fn(async ({ where, take }) =>
        newestFirst(audit.filter((r) => matches(r, where)))
          .slice(0, take ?? 1000)
          .map(withActor),
      ),
      findFirst: jest.fn(async ({ where }) => {
        const r = newestFirst(audit.filter((x) => matches(x, where)))[0];
        return r ? withActor(r) : null;
      }),
    },
    organization: {
      findUnique: jest.fn(async () => ({
        name: 'Rotaract Club of Hyderabad Emerald',
        status: 'APPROVED',
        autoApproveEvents: over.autoApprove ?? false,
      })),
    },
    eventSession: { count: jest.fn(async () => 1) },
    ticketType: { count: jest.fn(async () => 1) },
    organizerPayoutAccount: {
      findMany: jest.fn(async () => [
        {
          bankName: 'B',
          accountLast4: '1',
          verifiedAt: new Date(),
          rejectedAt: null,
          rejectionReason: null,
        },
      ]),
    },
    booking: { count: jest.fn(async () => 0) },
    $queryRaw: jest.fn(async () => []),
  };
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));

  const notifyAdmins = jest.fn().mockResolvedValue(1);
  const notifyOrganizationOwners = jest.fn().mockResolvedValue(undefined);
  const moderation = new EventModerationService(prisma as never);
  const service = new EventsService(
    prisma as never,
    { assertMember: async () => undefined } as never,
    {
      record: async (e: Record<string, unknown>) => write(e),
      recordInTransaction: async (_tx: unknown, e: Record<string, unknown>) => write(e),
    } as never,
    { notifyAdmins, notifyOrganizationOwners } as never,
    { get: () => 'https://admin.test' } as never,
    {} as never,
    { check: async () => ({ sellable: true, blockers: [], warnings: [] }) } as never,
    undefined,
    moderation,
  );
  const actions = () => audit.map((r) => r.action);
  /** Approve the first submission, so later reviews have an approved version to compare. */
  const approveFirst = async () => {
    await service.submitForReview(ORGANIZER, 'ev-1');
    const state = await service.adminReviewState('ev-1');
    await service.review(ADMIN, 'ev-1', { decision: 'APPROVE', revision: state.revision });
    notifyAdmins.mockClear();
    notifyOrganizationOwners.mockClear();
  };
  return {
    event,
    audit,
    service,
    moderation,
    notifyAdmins,
    notifyOrganizationOwners,
    actions,
    approveFirst,
  };
}

describe('the version an approval keeps', () => {
  it('records the exact version approved in the approval row', async () => {
    const w = world();
    await w.approveFirst();
    const approval = w.audit.find((r) => r.action === 'EVENT_APPROVED')!;
    const meta = approval.metadata as {
      approvedVersion: { revision: string; version: { title: string } };
    };
    expect(meta.approvedVersion.version.title).toBe('Joy of Loops');
    expect(meta.approvedVersion.revision).toMatch(/^[0-9a-f]{20}$/);
    expect(w.event.status).toBe(EventStatus.PUBLISHED);
  });

  it('marks a first submission as a new event', async () => {
    const w = world();
    await w.service.submitForReview(ORGANIZER, 'ev-1');
    expect(w.notifyAdmins).toHaveBeenCalledWith(
      NotificationType.EVENT_SUBMITTED,
      expect.objectContaining({ reviewKind: 'NEW', previousStatus: 'DRAFT', changeCount: null }),
      { intentKey: expect.stringMatching(/^event-review:ev-1:/) },
    );
  });
});

describe('pause, change, resume', () => {
  it('sends a price change made while paused to review, and says what changed', async () => {
    const w = world();
    await w.approveFirst();
    await w.service.setPaused(ORGANIZER, 'ev-1', true);
    // As updateTicketType writes it: the ticket row, not the event.
    w.event.sessions[0].ticketTypes[0].priceMinor = 34900;
    const result = (await w.service.setPaused(ORGANIZER, 'ev-1', false)) as {
      sentForReview?: boolean;
    };

    expect(result.sentForReview).toBe(true);
    expect(w.event.status).toBe(EventStatus.UNDER_REVIEW);
    const [, payload] = w.notifyAdmins.mock.calls[0];
    expect(payload).toMatchObject({
      reviewKind: 'RESUME_WITH_CHANGES',
      previousStatus: 'PAUSED',
      changeCount: 1,
      changes: [
        expect.objectContaining({ field: 'ticket.priceMinor', before: 29500, after: 34900 }),
      ],
    });
    const state = await w.service.adminReviewState('ev-1');
    expect(state.kind).toBe('RESUME_WITH_CHANGES');
    expect(state.changes.map((c) => c.display)).toEqual([
      expect.objectContaining({ before: '₹295', after: '₹349' }),
    ]);
  });

  it('puts it straight back on sale when the change was undone before resuming', async () => {
    const w = world();
    await w.approveFirst();
    await w.service.setPaused(ORGANIZER, 'ev-1', true);
    w.event.sessions[0].ticketTypes[0].priceMinor = 34900;
    w.event.sessions[0].ticketTypes[0].priceMinor = 29500;
    const result = (await w.service.setPaused(ORGANIZER, 'ev-1', false)) as {
      sentForReview?: boolean;
    };
    expect(result.sentForReview).toBe(false);
    expect(w.event.status).toBe(EventStatus.PUBLISHED);
    expect(w.notifyAdmins).not.toHaveBeenCalled();
  });

  it('does not send a new cover alone to review (images change without review)', async () => {
    const w = world();
    await w.approveFirst();
    await w.service.setPaused(ORGANIZER, 'ev-1', true);
    w.event.images = [{ id: 'img-2', position: 0 }];
    const result = (await w.service.setPaused(ORGANIZER, 'ev-1', false)) as {
      sentForReview?: boolean;
    };
    expect(result.sentForReview).toBe(false);
  });

  it('sends a rescheduled show to review', async () => {
    const w = world();
    await w.approveFirst();
    await w.service.setPaused(ORGANIZER, 'ev-1', true);
    w.event.sessions[0].startsAt = new Date('2026-12-19T07:30:00Z');
    const result = (await w.service.setPaused(ORGANIZER, 'ev-1', false)) as {
      sentForReview?: boolean;
    };
    expect(result.sentForReview).toBe(true);
  });

  it('a paused event submitted with nothing changed asks only to go back on sale', async () => {
    const w = world();
    await w.approveFirst();
    await w.service.setPaused(ORGANIZER, 'ev-1', true);
    await w.service.submitForReview(ORGANIZER, 'ev-1');
    expect(w.notifyAdmins.mock.calls[0][1]).toMatchObject({ reviewKind: 'RESUME', changeCount: 0 });
  });
});

describe('approving the version that was reviewed', () => {
  async function underReviewWithChange() {
    const w = world();
    await w.approveFirst();
    await w.service.setPaused(ORGANIZER, 'ev-1', true);
    await w.service.update(ORGANIZER, 'ev-1', { description: 'Learn to crochet. Bring a hook.' });
    await w.service.setPaused(ORGANIZER, 'ev-1', false);
    return w;
  }

  it('refuses an approval of a version the organizer has changed since, and approves nothing', async () => {
    const w = await underReviewWithChange();
    const seen = await w.service.adminReviewState('ev-1');
    // The organizer edits again while the reviewer reads.
    await w.service.update(ORGANIZER, 'ev-1', { title: 'Joy of Loops: Winter' });
    await expect(
      w.service.review(ADMIN, 'ev-1', { decision: 'APPROVE', revision: seen.revision }),
    ).rejects.toMatchObject({ details: expect.objectContaining({ reason: 'STALE_REVISION' }) });
    expect(w.event.status).toBe(EventStatus.UNDER_REVIEW);
    expect(w.actions().filter((a) => a === 'EVENT_APPROVED')).toHaveLength(1);
    expect(w.notifyOrganizationOwners).not.toHaveBeenCalled();

    // The latest version, reviewed, is approved - and is what the approval keeps.
    const latest = await w.service.adminReviewState('ev-1');
    expect(latest.changes.map((c) => c.field).sort()).toEqual(['description', 'title']);
    expect(latest.submission?.changedSinceSubmitted).toBe(true);
    await w.service.review(ADMIN, 'ev-1', { decision: 'APPROVE', revision: latest.revision });
    expect(w.event.status).toBe(EventStatus.PUBLISHED);
    const last = w.audit.filter((r) => r.action === 'EVENT_APPROVED').pop()!;
    expect(
      (last.metadata as { approvedVersion: { revision: string } }).approvedVersion.revision,
    ).toBe(latest.revision);
  });

  it('approves once and notifies once when the button is pressed twice', async () => {
    const w = await underReviewWithChange();
    const state = await w.service.adminReviewState('ev-1');
    await w.service.review(ADMIN, 'ev-1', { decision: 'APPROVE', revision: state.revision });
    await expect(
      w.service.review(ADMIN, 'ev-1', { decision: 'APPROVE', revision: state.revision }),
    ).rejects.toMatchObject({ message: expect.stringContaining('Only events under review') });
    expect(w.notifyOrganizationOwners).toHaveBeenCalledTimes(1);
  });

  it('refuses an edit that lands after the approval, instead of changing a published event', async () => {
    const w = await underReviewWithChange();
    const state = await w.service.adminReviewState('ev-1');
    // Read while under review...
    const findUnique = w.event as unknown as { status: string };
    await w.service.review(ADMIN, 'ev-1', { decision: 'APPROVE', revision: state.revision });
    expect(findUnique.status).toBe(EventStatus.PUBLISHED);
    // ...and a published event cannot be edited at all.
    await expect(w.service.update(ORGANIZER, 'ev-1', { title: 'Sneaky' })).rejects.toBeDefined();
    expect(w.event.title).toBe('Joy of Loops');
  });

  it('rejects the changes: off sale, back to the organizer with the reason, revision recorded', async () => {
    const w = await underReviewWithChange();
    const state = await w.service.adminReviewState('ev-1');
    await w.service.review(ADMIN, 'ev-1', {
      decision: 'REJECT',
      note: 'Keep the hook list short.',
      revision: state.revision,
    });
    expect(w.event.status).toBe(EventStatus.DRAFT);
    const rejected = w.audit.find((r) => r.action === 'EVENT_REJECTED')!;
    expect(rejected.metadata).toEqual({
      note: 'Keep the hook list short.',
      revision: state.revision,
    });
    expect(w.notifyOrganizationOwners).toHaveBeenCalledWith(
      'org-1',
      NotificationType.EVENT_REJECTED,
      expect.objectContaining({ reason: 'Keep the hook list short.' }),
    );
    // The organizer sees the outcome and the note.
    const mine = await w.service.organizerReviewStatus(ORGANIZER, 'ev-1', 'en');
    expect(mine.lastDecision).toMatchObject({
      decision: 'REJECTED',
      note: 'Keep the hook list short.',
      by: null,
    });
    // Sent again, it is a change to an approved event, compared with what was approved.
    await w.service.submitForReview(ORGANIZER, 'ev-1');
    expect(w.notifyAdmins.mock.calls.at(-1)![1]).toMatchObject({
      reviewKind: 'CHANGES',
      changeCount: 1,
    });
    /*
      The same version sent back after a rejection is a new round: the reviewers are paged
      again. Keyed on the revision alone it matched the first notice and was dropped.
    */
    const keys = w.notifyAdmins.mock.calls.map((c) => (c[2] as { intentKey: string }).intentKey);
    const [first, again] = keys.slice(-2);
    expect(again).not.toBe(first);
    expect(again.split(':').slice(0, 3)).toEqual(first.split(':').slice(0, 3));
  });
});

describe('an event approved before versions were kept', () => {
  it('says the approved values are not known, names what the history recorded, and invents nothing', async () => {
    const w = world({ status: EventStatus.PAUSED });
    // History as PROD has it for "Joy of Loops": approved with no version, then an edit.
    w.audit.push(
      {
        id: 'a0001',
        action: 'EVENT_APPROVED',
        entityType: 'Event',
        entityId: 'ev-1',
        actorUserId: 'u-admin',
        metadata: {},
        createdAt: new Date('2026-12-07T09:00:00Z'),
      },
      {
        id: 'a0002',
        action: 'EVENT_EDITED_WHILE_PAUSED',
        entityType: 'Event',
        entityId: 'ev-1',
        actorUserId: 'u-org',
        metadata: { fields: ['description'] },
        createdAt: new Date('2026-12-07T09:30:00Z'),
      },
    );
    w.event.needsReviewOnResume = true;
    await w.service.setPaused(ORGANIZER, 'ev-1', false);
    const state = await w.service.adminReviewState('ev-1');
    expect(state.baseline.state).toBe('not_kept');
    expect(state.changes).toEqual([]);
    expect(state.recordedFields).toEqual(['description']);
    expect(state.approvedVersion).toBeNull();
    expect(w.notifyAdmins.mock.calls[0][1]).toMatchObject({
      reviewKind: 'RESUME_WITH_CHANGES',
      changeCount: null,
      recordedFields: ['description'],
    });
  });
});

describe('a trusted organizer', () => {
  it('publishes changes made while paused without review, and keeps the version that went live', async () => {
    const w = world({ autoApprove: true });
    await w.service.submitForReview(ORGANIZER, 'ev-1');
    expect(w.event.status).toBe(EventStatus.PUBLISHED);
    await w.service.setPaused(ORGANIZER, 'ev-1', true);
    w.event.sessions[0].ticketTypes[0].quantityTotal = 40;
    const result = (await w.service.setPaused(ORGANIZER, 'ev-1', false)) as {
      sentForReview?: boolean;
    };
    expect(result.sentForReview).toBe(false);
    const auto = w.audit.filter((r) => r.action === 'EVENT_AUTO_APPROVED').pop()!;
    expect(auto.metadata).toMatchObject({
      via: 'RESUME_AFTER_EDIT',
      approvedVersion: expect.any(Object),
    });
    expect(w.notifyAdmins).not.toHaveBeenCalled();
  });
});
