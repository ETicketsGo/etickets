import { AdminPermission, NotificationType } from '@eticketsgo/shared-types';
import { ADMIN_PERMISSION_KEY, MFA_RECENT_KEY } from '../common/decorators';
import { AdminMessageService } from './admin-message.service';
import { AdminCommunicationsController } from './retention.controller';

/*
  Admin direct email: the rules not already proven in retention-phase2.spec.ts (switch, merge,
  audit in the same transaction, suppression, caps, lock order) and its Postgres twin.
  Here: who may send (capability + fresh second factor + request throttle), the team check
  for a letter written from an organizer's page, and the history reading the provider's
  delivery events (SES updates NotificationDelivery; the newest attempt is what is shown).
*/

const cfg = (values: Record<string, string | undefined>) =>
  ({ get: (k: string) => values[k] }) as never;

describe('admin direct email: who may send', () => {
  const proto = AdminCommunicationsController.prototype;
  const meta = (key: string, handler: unknown) => Reflect.getMetadata(key, handler as object);

  it('sending needs SUPPORT_MANAGE and a fresh second factor', () => {
    expect(meta(ADMIN_PERMISSION_KEY, proto.send)).toEqual([AdminPermission.SUPPORT_MANAGE]);
    expect(meta(MFA_RECENT_KEY, proto.send)).toBe(true);
  });

  it('sending is throttled per caller on top of the daily caps', () => {
    // @nestjs/throttler stores the limit under `THROTTLER:LIMIT<name>`.
    expect(meta('THROTTLER:LIMITdefault', proto.send)).toBe(10);
    expect(meta('THROTTLER:TTLdefault', proto.send)).toBe(60_000);
  });

  it('reading history is a read capability, never SUPPORT_MANAGE', () => {
    expect(meta(ADMIN_PERMISSION_KEY, proto.forUser)).toEqual([AdminPermission.BOOKING_READ]);
    expect(meta(ADMIN_PERMISSION_KEY, proto.forOrganization)).toEqual([
      AdminPermission.ORGANIZER_READ,
    ]);
  });
});

describe('admin direct email: service rules', () => {
  function make(opts: { member?: boolean; deliveries?: unknown[] } = {}) {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      notification: { count: jest.fn().mockResolvedValue(0) },
      auditLog: { count: jest.fn().mockResolvedValue(0) },
    };
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u_1',
          email: 'asha@gmail.com',
          fullName: 'Asha Rao',
          status: 'ACTIVE',
          locale: 'en',
        }),
      },
      organizationMember: {
        findUnique: jest.fn().mockResolvedValue(opts.member ? { id: 'm_1' } : null),
      },
      notification: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'n_1',
            userId: 'u_1',
            type: NotificationType.ADMIN_MESSAGE,
            channel: 'email',
            locale: 'en',
            status: 'SENT',
            payload: { subject: 'About your booking, Asha', body: 'secret body' },
            createdAt: new Date('2026-12-10T10:00:00Z'),
            sentAt: new Date('2026-12-10T10:00:05Z'),
            deliveries: opts.deliveries ?? [{ status: 'BOUNCED', failureReason: 'Permanent' }],
          },
        ]),
      },
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const notifications = { send: jest.fn().mockResolvedValue(undefined) };
    const audit = {
      recordInTransaction: jest.fn().mockResolvedValue(undefined),
      record: jest.fn().mockResolvedValue(undefined),
    };
    const suppression = { isSuppressed: jest.fn().mockResolvedValue(false) };
    const service = new AdminMessageService(
      prisma as never,
      notifications as never,
      { render: jest.fn() } as never,
      audit as never,
      suppression as never,
      cfg({ ADMIN_DIRECT_EMAIL_ENABLED: 'true' }),
    );
    return { service, prisma, notifications, audit };
  }
  const admin = { id: 'adm_1' } as never;
  const input = { subject: 'Hi {name}', body: 'Hello' };

  it("refuses a letter from an organizer's page to somebody not on that team", async () => {
    const { service, notifications, audit } = make({ member: false });
    await expect(
      service.send(admin, 'u_1', { ...input, organizationId: 'org_1' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(notifications.send).not.toHaveBeenCalled();
    expect(audit.recordInTransaction).not.toHaveBeenCalled();
  });

  it('files a team letter under the organizer, in the email and in the audit row', async () => {
    const { service, notifications, audit } = make({ member: true });
    await service.send(admin, 'u_1', { ...input, organizationId: 'org_1' });
    expect(notifications.send.mock.calls[0][0].payload.organizationId).toBe('org_1');
    expect(audit.recordInTransaction.mock.calls[0][1].metadata.organizationId).toBe('org_1');
  });

  it('history shows the newest provider delivery event, not just our own send status', async () => {
    const { service, prisma } = make();
    const out = await service.historyForUser(admin, 'u_1');
    expect(out.items[0]).toMatchObject({
      status: 'SENT',
      deliveryStatus: 'BOUNCED',
      failureReason: 'Permanent',
      subject: 'About your booking, Asha',
    });
    // Newest attempt only (the SES event recorder updates NotificationDelivery rows).
    const query = prisma.notification.findMany.mock.calls[0][0];
    expect(query.select.deliveries).toMatchObject({ orderBy: { attemptNumber: 'desc' }, take: 1 });
    // The list never carries a letter's body.
    expect(JSON.stringify(out.items)).not.toContain('secret body');
  });

  it('shows no delivery status until the provider has reported one', async () => {
    const { service } = make({ deliveries: [] });
    const out = await service.historyForUser(admin, 'u_1');
    expect(out.items[0]).toMatchObject({ deliveryStatus: null, failureReason: null });
  });

  it("audits every read of a person's correspondence", async () => {
    const { service, audit } = make();
    await service.historyForUser(admin, 'u_1', { ip: '203.0.113.9' });
    expect(audit.record).toHaveBeenCalledWith({
      actorUserId: 'adm_1',
      action: 'ADMIN_VIEWED_COMMUNICATIONS',
      entityType: 'User',
      entityId: 'u_1',
      metadata: { count: 1 },
      ip: '203.0.113.9',
    });
  });
});
