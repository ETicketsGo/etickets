import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  NotificationType,
  PUBLISHED_SUPPORT_EMAIL,
  Role,
  UserStatus,
  isReservedEmail,
} from '@eticketsgo/shared-types';
import { DEFAULT_LOCALE, isLocale } from '@eticketsgo/i18n';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { NotificationTemplateService } from '../notifications/templates/notification-template.service';
import { SuppressionService } from '../notifications/delivery/suppression.service';
import { MESSAGE_AUDIENCE } from '../notifications/message-class';
import { isSafeReplyTo } from '../notifications/channels/reply-to';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { retentionFlags } from './retention-rules';

/** One person may get at most this many admin messages in 24 hours, from all admins together. */
export const ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY = 3;
/** One administrator may send at most this many in 24 hours. It is a letter, not a campaign. */
export const ADMIN_MESSAGES_PER_ADMIN_PER_DAY = 30;
const DAY_MS = 86_400_000;

/**
 * Replace `{name}` (or `{{name}}`) with the person's first name, or "there" when we have none.
 * Plain text in, plain text out: the email layout escapes it like any other paragraph.
 */
export function mergeName(text: string, fullName: string | null | undefined): string {
  const first = (fullName ?? '').trim().split(/\s+/)[0] ?? '';
  const name = first && first.toLowerCase() !== 'deleted' ? first : 'there';
  return text.replace(/\{\{\s*name\s*\}\}|\{\s*name\s*\}/gi, name);
}

/** What the history list shows of one message. No body, no payload: subject, type, status. */
export interface CommunicationRow {
  id: string;
  type: string;
  channel: string;
  subject: string;
  status: string;
  deliveryStatus: string | null;
  failureReason: string | null;
  createdAt: Date;
  sentAt: Date | null;
  recipientName?: string | null;
}

/**
 * Administrators writing to one person, and the record of what the platform has sent them.
 *
 * ── SENDING ────────────────────────────────────────────────────────────────────────
 * A personal service message (ADMIN_MESSAGE): one recipient, plain text with `{name}` merged,
 * in the branded email layout. Behind ADMIN_DIRECT_EMAIL_ENABLED. The route needs
 * SUPPORT_MANAGE and a fresh second factor, like the other actions that speak for the platform
 * to a customer. Refused for an account that is not active, an address that cannot receive
 * mail, or one on the suppression list (a bounce or complaint), and capped per recipient and
 * per admin per day. The email and its audit row are written in one transaction, under a
 * per-recipient lock so two admins cannot both take the last slot of the day.
 *
 * ── HISTORY ────────────────────────────────────────────────────────────────────────
 * Every notification to the person (or, for an organizer, organizer-facing messages to its
 * team and admin messages to them), newest first: type, subject, date, our status and the
 * provider's last word on delivery (NotificationDelivery, updated from SES events). Reading
 * it is audited, because it is a view of somebody's correspondence.
 */
@Injectable()
export class AdminMessageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly templates: NotificationTemplateService,
    private readonly audit: AuditService,
    @Optional() private readonly suppression?: SuppressionService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private get enabled(): boolean {
    return retentionFlags(this.config).adminDirectEmail;
  }

  async send(
    admin: RequestUser,
    recipientId: string,
    input: { subject: string; body: string; organizationId?: string },
    context: { ip?: string | null } = {},
    now = new Date(),
  ): Promise<{ messageId: string; status: 'QUEUED' }> {
    if (!this.enabled) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'Writing to customers from the console is switched off.',
        HttpStatus.FORBIDDEN,
      );
    }
    const user = await this.prisma.user.findUnique({
      where: { id: recipientId },
      select: { id: true, email: true, fullName: true, status: true, locale: true },
    });
    if (!user) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Account not found.', HttpStatus.NOT_FOUND);
    }
    const email = user.email?.trim() ?? '';
    if (user.status !== UserStatus.ACTIVE || !email.includes('@') || isReservedEmail(email)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This account has no email address we can write to.',
        HttpStatus.CONFLICT,
      );
    }
    if (await this.suppression?.isSuppressed('email', email, 'transactional')) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Email to this address bounced or was reported, so it is on the do-not-send list.',
        HttpStatus.CONFLICT,
      );
    }

    // Written from an organizer's page: the person must be on that team, and the message is
    // filed under the organizer so it shows in the organizer's history.
    if (input.organizationId) {
      const member = await this.prisma.organizationMember.findUnique({
        where: {
          organizationId_userId: { organizationId: input.organizationId, userId: user.id },
        },
        select: { id: true },
      });
      if (!member) {
        throw new AppException(
          ErrorCodes.NOT_FOUND,
          'This person is not on that organizer team.',
          HttpStatus.NOT_FOUND,
        );
      }
    }

    const messageId = randomUUID();
    const subject = mergeName(input.subject, user.fullName)
      .replace(/[\r\n]+/g, ' ')
      .trim();
    const body = mergeName(input.body, user.fullName).trim();
    const locale = isLocale(user.locale ?? '') ? (user.locale as string) : DEFAULT_LOCALE;
    const since = new Date(now.getTime() - DAY_MS);

    await this.prisma.$transaction(async (tx) => {
      // Admin first, then recipient, always in that order: both caps hold under parallel sends,
      // and two sends can never wait on each other's lock.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`admin-message-actor:${admin.id}`}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`admin-message:${user.id}`}))`;
      const [toRecipient, byAdmin] = await Promise.all([
        tx.notification.count({
          where: {
            userId: user.id,
            type: NotificationType.ADMIN_MESSAGE,
            createdAt: { gte: since },
          },
        }),
        tx.auditLog.count({
          where: { actorUserId: admin.id, action: 'ADMIN_MESSAGE_SENT', createdAt: { gte: since } },
        }),
      ]);
      if (toRecipient >= ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY) {
        throw new AppException(
          ErrorCodes.RATE_LIMITED,
          `This person has had ${ADMIN_MESSAGES_PER_RECIPIENT_PER_DAY} messages from the team in the last 24 hours. Try again tomorrow.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (byAdmin >= ADMIN_MESSAGES_PER_ADMIN_PER_DAY) {
        throw new AppException(
          ErrorCodes.RATE_LIMITED,
          `You have sent ${ADMIN_MESSAGES_PER_ADMIN_PER_DAY} messages in the last 24 hours, the most allowed.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      await this.notifications.send(
        {
          type: NotificationType.ADMIN_MESSAGE,
          userId: user.id,
          toEmail: email,
          channels: ['email'],
          locale,
          payload: {
            messageId,
            subject,
            body,
            recipientName: user.fullName,
            ...(input.organizationId ? { organizationId: input.organizationId } : {}),
            // An answer goes to the support mailbox, not the no-reply sender.
            ...(this.supportInbox() ? { replyTo: this.supportInbox() } : {}),
          },
          intentKey: `admin-message:${messageId}`,
        },
        tx,
      );
      await this.audit.recordInTransaction(tx, {
        actorUserId: admin.id,
        action: 'ADMIN_MESSAGE_SENT',
        entityType: 'User',
        entityId: user.id,
        // The subject, never the body: the audit log is not a second copy of the letter.
        metadata: {
          messageId,
          subject,
          bodyLength: body.length,
          ...(input.organizationId ? { organizationId: input.organizationId } : {}),
        },
        ip: context.ip ?? null,
      });
    });
    return { messageId, status: 'QUEUED' };
  }

  /** The support mailbox, the same rule as the support desk's mail (support-mail.service.ts). */
  private supportInbox(): string | null {
    const override = this.config?.get<string>('SUPPORT_INBOX_EMAIL')?.trim();
    if (override && isSafeReplyTo(override)) return override.toLowerCase();
    return this.config?.get<string>('APP_ENV') === 'PRODUCTION' ? PUBLISHED_SUPPORT_EMAIL : null;
  }

  /** One person's messages, newest first. Audited. */
  async historyForUser(admin: RequestUser, userId: string, opts: { ip?: string | null } = {}) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, fullName: true, email: true, status: true },
    });
    if (!user) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Account not found.', HttpStatus.NOT_FOUND);
    }
    const items = (await this.rows({ userId })).map(({ about: _about, ...rest }) => rest);
    await this.audit.record({
      actorUserId: admin.id,
      action: 'ADMIN_VIEWED_COMMUNICATIONS',
      entityType: 'User',
      entityId: userId,
      metadata: { count: items.length },
      ip: opts.ip ?? null,
    });
    return {
      directEmailEnabled: this.enabled,
      recipient: { id: user.id, name: user.fullName, email: user.email, status: user.status },
      items,
    };
  }

  /**
   * An organizer's messages: organizer-facing notifications to its team members that are about
   * THIS organizer (the payload names it, or one of its events), sent while they were on the
   * team, and admin messages written from this organizer's page. Not the members' own ticket
   * emails, and not what they got as members of another organizer.
   */
  async historyForOrganization(
    admin: RequestUser,
    organizationId: string,
    opts: { ip?: string | null } = {},
  ) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        name: true,
        members: {
          select: {
            role: true,
            status: true,
            createdAt: true,
            user: { select: { id: true, fullName: true, email: true, status: true } },
          },
        },
      },
    });
    if (!org) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organizer not found.', HttpStatus.NOT_FOUND);
    }
    const members = org.members.filter((m) => m.user);
    const userIds = members.map((m) => m.user.id);
    const organizerTypes = (Object.keys(MESSAGE_AUDIENCE) as NotificationType[]).filter(
      (t) => MESSAGE_AUDIENCE[t] === 'ORGANIZER' || t === NotificationType.ADMIN_MESSAGE,
    );
    const names = new Map(members.map((m) => [m.user.id, m.user.fullName]));
    const joined = new Map(members.map((m) => [m.user.id, m.createdAt]));
    const candidates = userIds.length
      ? await this.rows({ userId: { in: userIds }, type: { in: organizerTypes } }, true, 500)
      : [];
    const eventIds = [
      ...new Set(candidates.map((r) => r.about.eventId).filter((v): v is string => !!v)),
    ];
    const ownEvents = new Set(
      eventIds.length
        ? (
            await this.prisma.event.findMany({
              where: { id: { in: eventIds }, organizationId },
              select: { id: true },
            })
          ).map((e) => e.id)
        : [],
    );
    const items = candidates
      .filter((row) => {
        const since = joined.get(row.recipientId ?? '');
        if (!since || row.createdAt < since) return false;
        if (row.about.organizationId) return row.about.organizationId === organizationId;
        return !!row.about.eventId && ownEvents.has(row.about.eventId);
      })
      .slice(0, 100)
      .map((row) => ({ ...row, recipientName: names.get(row.recipientId ?? '') ?? null }));
    await this.audit.record({
      actorUserId: admin.id,
      organizationId,
      action: 'ADMIN_VIEWED_COMMUNICATIONS',
      entityType: 'Organization',
      entityId: organizationId,
      metadata: { count: items.length },
      ip: opts.ip ?? null,
    });
    return {
      directEmailEnabled: this.enabled,
      organization: { id: org.id, name: org.name },
      // Who the console can write to: active owners and managers with an account in good standing.
      contacts: members
        .filter(
          (m) =>
            m.status === 'ACTIVE' &&
            m.user.status === UserStatus.ACTIVE &&
            (m.role === Role.ORGANIZER_OWNER || m.role === Role.ORGANIZER_MANAGER),
        )
        .map((m) => ({ id: m.user.id, name: m.user.fullName, email: m.user.email, role: m.role })),
      items: items.map(({ recipientId: _ignored, about: _about, ...rest }) => rest),
    };
  }

  private async rows(
    where: Record<string, unknown>,
    withRecipient = false,
    take = 100,
  ): Promise<
    (CommunicationRow & {
      recipientId?: string | null;
      about: { organizationId: string | null; eventId: string | null };
    })[]
  > {
    const rows = await this.prisma.notification.findMany({
      where: { ...where, channel: { not: 'in_app' } },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        userId: true,
        type: true,
        channel: true,
        locale: true,
        status: true,
        payload: true,
        createdAt: true,
        sentAt: true,
        deliveries: {
          orderBy: { attemptNumber: 'desc' },
          take: 1,
          select: { status: true, failureReason: true },
        },
      },
    });
    return rows.map((n) => ({
      id: n.id,
      type: n.type,
      channel: n.channel,
      subject: this.subjectOf(n.type as NotificationType, n.locale, n.payload),
      status: n.status,
      deliveryStatus: n.deliveries[0]?.status ?? null,
      failureReason: n.deliveries[0]?.failureReason ?? null,
      createdAt: n.createdAt,
      sentAt: n.sentAt,
      ...(withRecipient ? { recipientId: n.userId } : {}),
      about: aboutOf(n.payload),
    }));
  }

  /** The subject as it was rendered, from the stored payload. Never fails the list. */
  private subjectOf(type: NotificationType, locale: string, payload: unknown): string {
    try {
      const p = (payload ?? {}) as Record<string, unknown>;
      if (type === NotificationType.ADMIN_MESSAGE && typeof p.subject === 'string') {
        return p.subject;
      }
      return this.templates.render(type, locale, p as never).subject;
    } catch {
      return type;
    }
  }
}

/** Which organizer and event a stored payload says it is about. */
function aboutOf(payload: unknown): { organizationId: string | null; eventId: string | null } {
  const p = (payload ?? {}) as Record<string, unknown>;
  return {
    organizationId: typeof p.organizationId === 'string' ? p.organizationId : null,
    eventId: typeof p.eventId === 'string' ? p.eventId : null,
  };
}
