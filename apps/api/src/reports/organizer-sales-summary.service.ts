import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingItemKind,
  NotificationType,
  RefundStatus,
  Role,
  unambiguousZoneFor,
  venueZone,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { NotificationPreferencesService } from '../notifications/notification-preferences.service';
import { redirectUrl } from '../common/console-urls';

/** The local hour from which yesterday's summary may go out (a sweep before it does nothing). */
export const SALES_SUMMARY_SEND_HOUR = 8;

/** Only sales and refunds this recent are looked at to find who may need a summary. */
const LOOKBACK_MS = 48 * 3_600_000;

export interface SalesSummarySweep {
  considered: number;
  /** Organizations with something to report, for which a summary was handed to the outbox. */
  organizations: number;
  /** People it was handed to (each is deduplicated again by the notification service). */
  sent: number;
  failed: number;
}

export interface SalesSummaryLine {
  eventId: string;
  eventTitle: string;
  currency: string;
  tickets: number;
  grossMinor: number;
  refundsMinor: number;
}

/** The "exactly true" switch, the same convention as the retention flags. */
export function salesSummaryEnabled(config: Pick<ConfigService, 'get'> | undefined): boolean {
  return config?.get<string>('ORGANIZER_DAILY_SALES_SUMMARY_ENABLED') === 'true';
}

function safeZone(zone: string | null | undefined): string {
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

/** The calendar day (YYYY-MM-DD) and hour an instant is at in `zone`. */
export function localClock(at: Date, zone: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
}

/** Minutes the zone is ahead of UTC at an instant. */
function offsetMs(at: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(
    n('year'),
    n('month') - 1,
    n('day'),
    n('hour') % 24,
    n('minute'),
    n('second'),
  );
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The UTC instant at which local midnight of `day` (YYYY-MM-DD) begins in `zone`. */
export function startOfLocalDay(day: string, zone: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d);
  // Two passes settle on the right offset even when the day itself contains a clock change.
  let guess = wall - offsetMs(new Date(wall), zone);
  guess = wall - offsetMs(new Date(guess), zone);
  return new Date(guess);
}

/** The day before `day`, as YYYY-MM-DD. */
export function previousDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/** The next day after `day`, as YYYY-MM-DD. */
export function nextDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * One daily email and inbox card per organization to each owner and manager: yesterday's
 * tickets sold, gross and refunds per event.
 *
 * Read only: it never writes a financial record. Behind ORGANIZER_DAILY_SALES_SUMMARY_ENABLED
 * (exactly "true"). A day with no sale and no refund sends nothing. A rerun never sends twice:
 * the notification type's dedupe key is (type, channel, person, organization, day), decided in
 * the database.
 */
@Injectable()
export class OrganizerSalesSummaryService {
  private readonly logger = new Logger('OrganizerSalesSummary');

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly preferences: NotificationPreferencesService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** One sweep. Does nothing at all unless the flag is on. */
  async runDue(now: Date = new Date()): Promise<SalesSummarySweep> {
    const summary: SalesSummarySweep = { considered: 0, organizations: 0, sent: 0, failed: 0 };
    if (!salesSummaryEnabled(this.config)) return summary;

    const since = new Date(now.getTime() - LOOKBACK_MS);
    const [booked, refunded] = await Promise.all([
      this.prisma.booking.findMany({
        where: { confirmedAt: { gte: since } },
        distinct: ['organizationId'],
        select: { organizationId: true },
      }),
      this.prisma.refund.findMany({
        where: { status: RefundStatus.COMPLETED, updatedAt: { gte: since } },
        distinct: ['organizationId'],
        select: { organizationId: true },
      }),
    ]);
    const organizationIds = [
      ...new Set([...booked, ...refunded].map((r) => r.organizationId)),
    ].sort();

    for (const organizationId of organizationIds) {
      summary.considered += 1;
      try {
        const sent = await this.summariseOrganization(organizationId, now);
        if (sent > 0) {
          summary.organizations += 1;
          summary.sent += sent;
        }
      } catch (err) {
        summary.failed += 1;
        this.logger.warn(
          `sales summary for organization ${organizationId} failed, continuing - ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (summary.sent > 0 || summary.failed > 0) {
      this.logger.log(
        `sales summaries: ${summary.organizations} organizations, ${summary.sent} sent, ${summary.failed} failed`,
      );
    }
    return summary;
  }

  /**
   * The time zone an organization lives its day in: the zone of its most recent events' venues,
   * else the zone its registered country has only one of, else UTC. Never guessed for a country
   * with several zones.
   */
  async zoneFor(organizationId: string): Promise<string> {
    const events = await this.prisma.event.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { venue: { select: { timezone: true, country: true } } },
    });
    for (const e of events) {
      const zone = venueZone(e.venue?.timezone, e.venue?.country);
      if (zone) return safeZone(zone);
    }
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { registeredCountry: true },
    });
    return safeZone(unambiguousZoneFor(org?.registeredCountry));
  }

  /** Tickets, gross and refunds per event and currency inside [from, to). Read only. */
  async linesFor(organizationId: string, from: Date, to: Date): Promise<SalesSummaryLine[]> {
    const [bookings, refunds] = await Promise.all([
      this.prisma.booking.findMany({
        where: { organizationId, confirmedAt: { gte: from, lt: to } },
        select: {
          eventId: true,
          currency: true,
          subtotalMinor: true,
          event: { select: { title: true } },
          items: { where: { kind: BookingItemKind.TICKET }, select: { quantity: true } },
        },
      }),
      this.prisma.refund.findMany({
        where: {
          organizationId,
          status: RefundStatus.COMPLETED,
          updatedAt: { gte: from, lt: to },
        },
        select: {
          amountMinor: true,
          booking: {
            select: { eventId: true, currency: true, event: { select: { title: true } } },
          },
        },
      }),
    ]);

    const byKey = new Map<string, SalesSummaryLine>();
    const bucket = (eventId: string, title: string, currency: string) => {
      const key = `${eventId}|${currency}`;
      let line = byKey.get(key);
      if (!line) {
        line = { eventId, eventTitle: title, currency, tickets: 0, grossMinor: 0, refundsMinor: 0 };
        byKey.set(key, line);
      }
      return line;
    };
    for (const b of bookings) {
      const line = bucket(b.eventId, b.event.title, b.currency);
      line.tickets += b.items.reduce((sum, i) => sum + i.quantity, 0);
      line.grossMinor += b.subtotalMinor;
    }
    for (const r of refunds) {
      const line = bucket(r.booking.eventId, r.booking.event.title, r.booking.currency);
      line.refundsMinor += r.amountMinor;
    }
    return [...byKey.values()].sort(
      (a, b) => a.eventTitle.localeCompare(b.eventTitle) || a.currency.localeCompare(b.currency),
    );
  }

  /** Returns how many people the summary was handed to (0 when it is not time or nothing sold). */
  private async summariseOrganization(organizationId: string, now: Date): Promise<number> {
    const zone = await this.zoneFor(organizationId);
    const clock = localClock(now, zone);
    if (clock.hour < SALES_SUMMARY_SEND_HOUR) return 0;

    const day = previousDay(clock.day);
    const from = startOfLocalDay(day, zone);
    const to = startOfLocalDay(clock.day, zone);
    const lines = await this.linesFor(organizationId, from, to);
    // Nothing sold and nothing refunded: no email.
    if (lines.length === 0) return 0;

    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true },
    });
    const members = await this.prisma.organizationMember.findMany({
      where: {
        organizationId,
        role: { in: [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER] },
        status: 'ACTIVE',
        user: { status: 'ACTIVE' },
      },
      select: { user: { select: { id: true, email: true, locale: true } } },
    });

    const eventIds = [...new Set(lines.map((l) => l.eventId))];
    const path =
      eventIds.length === 1 ? `/organizer/events/${eventIds[0]}/reports` : '/organizer/events';
    const link = this.consoleLink(path);
    const payload = {
      organizationId,
      organizationName: org?.name ?? '',
      day,
      ...(link ? { link } : {}),
      lines: lines.map((l) => ({
        eventTitle: l.eventTitle,
        currency: l.currency,
        tickets: l.tickets,
        grossMinor: l.grossMinor,
        refundsMinor: l.refundsMinor,
      })),
    };

    let sent = 0;
    for (const member of members) {
      const email = member.user.email?.trim();
      if (!email) continue;
      // The person's own opt-out: a channel they turned off is not asked for. Both off sends nothing.
      const channels = await this.preferences.resolveChannels(
        member.user.id,
        NotificationType.ORGANIZER_DAILY_SALES_SUMMARY,
        ['email', 'in_app'],
      );
      if (channels.length === 0) continue;
      await this.notifications.send({
        type: NotificationType.ORGANIZER_DAILY_SALES_SUMMARY,
        userId: member.user.id,
        toEmail: email,
        channels,
        ...(member.user.locale ? { locale: member.user.locale } : {}),
        payload,
      });
      sent += 1;
    }
    return sent;
  }

  /** A link on the organizer console, or null when this deployment does not say where it is. */
  private consoleLink(path: string): string | null {
    if (!this.config) return null;
    try {
      return redirectUrl(this.config, {
        site: 'organizer',
        path,
        purpose: 'organizer sales summary link',
      });
    } catch {
      return null;
    }
  }
}
