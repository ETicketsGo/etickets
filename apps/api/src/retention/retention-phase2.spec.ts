import { NotificationType } from '@eticketsgo/shared-types';
import { EmailChannel } from '../notifications/channels/email.channel';
import type { RenderedNotification } from '../notifications/channels/notification-channel.interface';
import type { EmailTransport } from '../notifications/channels/transports/email.transport';
import { listUnsubscribeHeaders } from '../notifications/channels/transports/email.transport';
import { listUnsubscribeFor } from '../notifications/channels/list-unsubscribe';
import {
  normaliseReason,
  scrubComment,
  startOfUtcDay,
  EVENT_CHANGE_REASONS,
} from './exit-feedback';
import { ExitFeedbackService } from './exit-feedback.service';
import { AdminMessageService, mergeName } from './admin-message.service';

const cfg = (values: Record<string, string | undefined>) =>
  ({ get: (k: string) => values[k] }) as never;

const ONE_CLICK = 'https://api.example.test/api/public/unsubscribe/abc.def';

describe('one-click unsubscribe headers (RFC 8058) on "How was it?" emails', () => {
  it('builds both headers for FEEDBACK_REQUEST from the API one-click URL', () => {
    expect(
      listUnsubscribeFor(NotificationType.FEEDBACK_REQUEST, { oneClickUnsubscribeUrl: ONE_CLICK }),
    ).toEqual({
      'List-Unsubscribe': `<${ONE_CLICK}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });

  it('never gives them to a ticket, a password reset or an admin letter', () => {
    for (const type of [
      NotificationType.BOOKING_CONFIRMED,
      NotificationType.PASSWORD_RESET_REQUESTED,
      NotificationType.ADMIN_MESSAGE,
    ]) {
      expect(listUnsubscribeFor(type, { oneClickUnsubscribeUrl: ONE_CLICK })).toBeNull();
    }
  });

  it.each([
    'http://api.example.test/api/public/unsubscribe/abc',
    'https://api.example.test/api/public/unsubscribe/abc?x=1',
    'https://evil.example.test/somewhere/else',
    'https://api.example.test/api/public/unsubscribe/abc\r\nBcc: x@y.z',
    'not a url',
  ])('refuses %j', (url) => {
    expect(
      listUnsubscribeFor(NotificationType.FEEDBACK_REQUEST, { oneClickUnsubscribeUrl: url }),
    ).toBeNull();
  });

  it('reaches the transport through the email channel, in the form SES is given', async () => {
    const sent: RenderedNotification[] = [];
    const transport: EmailTransport = {
      name: 'ses',
      send: async (msg: RenderedNotification) => {
        sent.push(msg);
        return { provider: 'ses' };
      },
    } as never;
    const channel = new EmailChannel(transport);
    const base = {
      channel: 'email' as const,
      locale: 'en',
      toEmail: 'asha@gmail.com',
      subject: 's',
      body: 'b',
      payload: { oneClickUnsubscribeUrl: ONE_CLICK },
    };
    await channel.deliver({ ...base, type: NotificationType.FEEDBACK_REQUEST });
    await channel.deliver({ ...base, type: NotificationType.BOOKING_CONFIRMED });
    expect(listUnsubscribeHeaders(sent[0])).toEqual({
      'List-Unsubscribe': `<${ONE_CLICK}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(listUnsubscribeHeaders(sent[1])).toBeNull();
  });
});

describe('exit feedback rules', () => {
  it('keeps known reason codes and turns anything else into OTHER', () => {
    expect(normaliseReason(EVENT_CHANGE_REASONS, 'low_sales')).toBe('LOW_SALES');
    expect(normaliseReason(EVENT_CHANGE_REASONS, 'because')).toBe('OTHER');
    expect(normaliseReason(EVENT_CHANGE_REASONS, '  ')).toBeNull();
  });

  it('removes email addresses and phone numbers from comments', () => {
    expect(scrubComment('Mail me at asha.k@gmail.com or call +91 98480 12345 please')).toBe(
      'Mail me at [email removed] or call [number removed] please',
    );
    expect(scrubComment('Seats were in row 12, price 450')).toBe('Seats were in row 12, price 450');
    expect(scrubComment('   ')).toBeNull();
    expect(scrubComment('x'.repeat(2000))).toHaveLength(1000);
  });

  it('rounds the stamp to the day', () => {
    expect(startOfUtcDay(new Date('2026-12-14T17:43:12.345Z')).toISOString()).toBe(
      '2026-12-14T00:00:00.000Z',
    );
  });
});

describe('event change feedback', () => {
  function make(flags: Record<string, string | undefined>, event: unknown) {
    const prisma = {
      event: { findUnique: jest.fn().mockResolvedValue(event) },
      feedback: { create: jest.fn().mockResolvedValue({}) },
    };
    const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const service = new ExitFeedbackService(prisma as never, access as never, cfg(flags));
    return { prisma, access, service };
  }
  const user = { id: 'u_org' } as never;

  it('is offered and written only with EXIT_FEEDBACK_ENABLED on', async () => {
    const off = make({}, { id: 'ev_1', organizationId: 'o_1', title: 'Gig' });
    expect(off.service.options().enabled).toBe(false);
    await expect(
      off.service.recordEventChange(user, 'o_1', {
        eventId: 'ev_1',
        action: 'CANCEL',
        reason: 'LOW_SALES',
      }),
    ).resolves.toEqual({ recorded: false });
    expect(off.prisma.feedback.create).not.toHaveBeenCalled();
    // Membership is checked even when off: the route never answers for somebody else's org.
    expect(off.access.assertMember).toHaveBeenCalledWith(user, 'o_1', [
      'ORGANIZER_OWNER',
      'ORGANIZER_MANAGER',
    ]);
  });

  it('records the action, reason, event and the title from the database', async () => {
    const { prisma, service } = make(
      { EXIT_FEEDBACK_ENABLED: 'true' },
      { id: 'ev_1', organizationId: 'o_1', title: 'Gig' },
    );
    await service.recordEventChange(user, 'o_1', {
      eventId: 'ev_1',
      action: 'CANCEL',
      reason: 'low_sales',
      comment: 'Only 4 sold',
    });
    expect(prisma.feedback.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: 'EVENT_CHANGE',
        userId: 'u_org',
        organizationId: 'o_1',
        status: 'CLOSED',
        message: 'Only 4 sold',
        metadata: { action: 'CANCEL', reason: 'LOW_SALES', eventId: 'ev_1', eventTitle: 'Gig' },
      }),
    });
  });

  it("refuses another organizer's event", async () => {
    const { service } = make(
      { EXIT_FEEDBACK_ENABLED: 'true' },
      { id: 'ev_1', organizationId: 'o_other', title: 'Gig' },
    );
    await expect(
      service.recordEventChange(user, 'o_1', {
        eventId: 'ev_1',
        action: 'DELETE',
        reason: 'OTHER',
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('accepts a deleted draft (no event row any more) without a title', async () => {
    const { prisma, service } = make({ EXIT_FEEDBACK_ENABLED: 'true' }, null);
    await service.recordEventChange(user, 'o_1', {
      eventId: 'ev_gone',
      action: 'DELETE',
      reason: 'TEST_OR_MISTAKE',
    });
    expect(prisma.feedback.create.mock.calls[0][0].data.metadata).toMatchObject({
      eventId: 'ev_gone',
      eventTitle: null,
    });
  });
});

describe('admin personal email', () => {
  it('merges the first name, or "there"', () => {
    expect(mergeName('Hi {name}, and {{ name }}', 'Asha Rao')).toBe('Hi Asha, and Asha');
    expect(mergeName('Hi {name},', 'Deleted user')).toBe('Hi there,');
    expect(mergeName('Hi {NAME},', '')).toBe('Hi there,');
  });

  function make(
    opts: {
      flags?: Record<string, string | undefined>;
      user?: Record<string, unknown> | null;
      suppressed?: boolean;
      toRecipient?: number;
      byAdmin?: number;
    } = {},
  ) {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      notification: { count: jest.fn().mockResolvedValue(opts.toRecipient ?? 0) },
      auditLog: { count: jest.fn().mockResolvedValue(opts.byAdmin ?? 0) },
    };
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(
          opts.user === undefined
            ? {
                id: 'u_1',
                email: 'asha@gmail.com',
                fullName: 'Asha Rao',
                status: 'ACTIVE',
                locale: 'en',
              }
            : opts.user,
        ),
      },
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const notifications = { send: jest.fn().mockResolvedValue(undefined) };
    const audit = {
      recordInTransaction: jest.fn().mockResolvedValue(undefined),
      record: jest.fn(),
    };
    const suppression = { isSuppressed: jest.fn().mockResolvedValue(opts.suppressed ?? false) };
    const service = new AdminMessageService(
      prisma as never,
      notifications as never,
      { render: jest.fn() } as never,
      audit as never,
      suppression as never,
      cfg(opts.flags ?? { ADMIN_DIRECT_EMAIL_ENABLED: 'true' }),
    );
    return { service, prisma, tx, notifications, audit, suppression };
  }
  const admin = { id: 'adm_1' } as never;
  const input = { subject: 'About your booking, {name}', body: 'Hi {name},\n\nAll sorted.' };

  it('is refused while ADMIN_DIRECT_EMAIL_ENABLED is off', async () => {
    const { service, notifications } = make({ flags: {} });
    await expect(service.send(admin, 'u_1', input)).rejects.toMatchObject({ status: 403 });
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('sends one email-only ADMIN_MESSAGE with the name merged, and audits it in the same transaction', async () => {
    const { service, tx, notifications, audit } = make();
    const result = await service.send(admin, 'u_1', input, { ip: '203.0.113.9' });
    expect(result.status).toBe('QUEUED');
    const [sent, passedTx] = notifications.send.mock.calls[0];
    expect(passedTx).toBe(tx);
    expect(sent).toMatchObject({
      type: 'ADMIN_MESSAGE',
      userId: 'u_1',
      toEmail: 'asha@gmail.com',
      channels: ['email'],
      payload: { subject: 'About your booking, Asha', body: 'Hi Asha,\n\nAll sorted.' },
    });
    expect(audit.recordInTransaction).toHaveBeenCalledWith(tx, {
      actorUserId: 'adm_1',
      action: 'ADMIN_MESSAGE_SENT',
      entityType: 'User',
      entityId: 'u_1',
      metadata: {
        messageId: result.messageId,
        subject: 'About your booking, Asha',
        bodyLength: 'Hi Asha,\n\nAll sorted.'.length,
      },
      ip: '203.0.113.9',
    });
    // Locks: the admin first, then the recipient, so both daily caps hold under parallel sends.
    const locks = tx.$executeRaw.mock.calls.map((c: unknown[]) => String(c[1]));
    expect(locks).toEqual(['admin-message-actor:adm_1', 'admin-message:u_1']);
    // The body never goes to the audit log.
    expect(JSON.stringify(audit.recordInTransaction.mock.calls[0][1])).not.toContain('All sorted');
  });

  it('refuses an address on the do-not-send list', async () => {
    const { service, notifications, suppression } = make({ suppressed: true });
    await expect(service.send(admin, 'u_1', input)).rejects.toMatchObject({ status: 409 });
    expect(suppression.isSuppressed).toHaveBeenCalledWith(
      'email',
      'asha@gmail.com',
      'transactional',
    );
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it.each([
    ['a suspended account', { status: 'SUSPENDED' }],
    ['a phone-only account', { email: 'phone+919848012345@users.eticketsgo.internal' }],
  ])('refuses %s', async (_label, patch) => {
    const { service } = make({
      user: { id: 'u_1', email: 'asha@gmail.com', fullName: 'A', status: 'ACTIVE', ...patch },
    });
    await expect(service.send(admin, 'u_1', input)).rejects.toMatchObject({ status: 409 });
  });

  it('caps messages per recipient and per admin per day', async () => {
    const full = make({ toRecipient: 3 });
    await expect(full.service.send(admin, 'u_1', input)).rejects.toMatchObject({ status: 429 });
    expect(full.notifications.send).not.toHaveBeenCalled();
    const busy = make({ byAdmin: 30 });
    await expect(busy.service.send(admin, 'u_1', input)).rejects.toMatchObject({ status: 429 });
  });
});
