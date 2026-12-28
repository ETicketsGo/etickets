import { EventsService } from './events.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { eventAvailabilitySchema } from '@eticketsgo/validation';

/**
 * Who may change what the event page says about tickets left, and what is recorded.
 * The route is PATCH /events/:id/availability-display; the body is checked by the schema the
 * controller's ZodValidationPipe uses.
 */
const BODY = { availabilityDisplay: 'BOTH', fewLeftThreshold: 20, fillingFastPercent: 80 } as const;

function harness(opts: { role?: string; status?: string; memberOrg?: string } = {}) {
  const event = {
    id: 'e1',
    organizationId: 'orgA',
    status: opts.status ?? 'PUBLISHED',
    availabilityDisplay: 'COUNT',
    fewLeftThreshold: 10,
    fillingFastPercent: 70,
  };
  const record = jest.fn().mockResolvedValue(undefined);
  const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    ...event,
    ...data,
  }));
  const prisma = {
    event: { findUnique: async () => event, update },
    organizationMember: {
      findUnique: async ({
        where,
      }: {
        where: { organizationId_userId: { organizationId: string } };
      }) =>
        opts.role && where.organizationId_userId.organizationId === (opts.memberOrg ?? 'orgA')
          ? {
              role: opts.role,
              status: 'ACTIVE',
              organization: { status: 'APPROVED', name: 'A' },
            }
          : null,
    },
  } as never;
  const audit = { record } as never;
  const access = new OrgAccessService(prisma, audit);
  const service = new EventsService(
    prisma,
    access,
    audit,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const user = { id: 'u1', email: 'u@t.test', fullName: 'U', roles: [] } as never;
  return { service, user, update, record };
}

describe('setAvailabilityDisplay', () => {
  it.each(['ORGANIZER_OWNER', 'ORGANIZER_MANAGER'])(
    'lets %s change it, and records it',
    async (role) => {
      const h = harness({ role });
      const out = await h.service.setAvailabilityDisplay(h.user, 'e1', BODY);
      expect(out).toMatchObject(BODY);
      expect(h.update).toHaveBeenCalledTimes(1);
      expect(h.record).toHaveBeenCalledTimes(1);
      expect(h.record.mock.calls[0][0]).toMatchObject({
        action: 'EVENT_AVAILABILITY_DISPLAY_CHANGED',
        organizationId: 'orgA',
        entityId: 'e1',
      });
    },
  );

  it.each(['CHECKIN_STAFF', 'CUSTOMER'])('refuses %s', async (role) => {
    const h = harness({ role });
    await expect(h.service.setAvailabilityDisplay(h.user, 'e1', BODY)).rejects.toMatchObject({
      status: 403,
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('refuses a member of another organization', async () => {
    const h = harness({ role: 'ORGANIZER_OWNER', memberOrg: 'orgB' });
    await expect(h.service.setAvailabilityDisplay(h.user, 'e1', BODY)).rejects.toMatchObject({
      status: 403,
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('writes no audit row when nothing changed', async () => {
    const h = harness({ role: 'ORGANIZER_OWNER' });
    await h.service.setAvailabilityDisplay(h.user, 'e1', {
      availabilityDisplay: 'COUNT',
      fewLeftThreshold: 10,
      fillingFastPercent: 70,
    });
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each(['CANCELLED', 'ARCHIVED'])('refuses a %s event', async (status) => {
    const h = harness({ role: 'ORGANIZER_OWNER', status });
    await expect(h.service.setAvailabilityDisplay(h.user, 'e1', BODY)).rejects.toMatchObject({
      status: 409,
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('is allowed while the event is on sale', async () => {
    const h = harness({ role: 'ORGANIZER_OWNER', status: 'PUBLISHED' });
    await expect(h.service.setAvailabilityDisplay(h.user, 'e1', BODY)).resolves.toBeDefined();
  });
});

describe('the availability request body (400 before the service is reached)', () => {
  it.each([
    { fewLeftThreshold: 0 },
    { fewLeftThreshold: 101 },
    { fillingFastPercent: 49 },
    { fillingFastPercent: 96 },
    { availabilityDisplay: 'LOUD' },
    { fewLeftThreshold: 'ten' },
  ])('rejects %j', (bad) => {
    expect(eventAvailabilitySchema.safeParse({ ...BODY, ...bad }).success).toBe(false);
  });
  it('accepts a good one', () => {
    expect(eventAvailabilitySchema.safeParse(BODY).success).toBe(true);
  });
});
