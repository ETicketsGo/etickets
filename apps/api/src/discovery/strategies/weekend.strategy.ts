import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PublicEventsService } from '../../events/public-events.service';
import { zonedWallClockToInstant } from '../../shows/shows.service';
import {
  DiscoveryContext,
  DiscoverySection,
  DiscoveryStrategy,
} from './discovery-strategy.interface';
import { venueInScope } from './scope';
import type { EventCard } from './ranked-events';

const LIMIT = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Saturday 00:00 to the end of Sunday on the clock of `timeZone`, never starting before `now`.
 *
 * ── WHY A ZONE ─────────────────────────────────────────────────────────────────────
 * This was the server's clock, which is UTC. A Hyderabad show at 01:00 on Saturday (19:30 UTC
 * on Friday) was not "this weekend", and one at 01:00 on Monday was. In Boise, a Friday 19:00
 * show is Saturday 01:00 UTC, so Friday night was listed as the weekend. The weekend is the
 * one on the venue's wall.
 *
 * On a Sunday the weekend is the one in progress (it started yesterday).
 */
export function weekendWindow(now: Date, timeZone = 'UTC'): { dateFrom: Date; dateTo: Date } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const dow = WEEKDAYS.indexOf(get('weekday'));
  const daysToSat = dow === 0 ? -1 : 6 - dow;
  const today = Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day')));
  const day = (offset: number) => new Date(today + offset * DAY_MS).toISOString().slice(0, 10);
  const saturday = zonedWallClockToInstant(day(daysToSat), '00:00', timeZone);
  const monday = zonedWallClockToInstant(day(daysToSat + 2), '00:00', timeZone);
  return { dateFrom: now > saturday ? now : saturday, dateTo: new Date(monday.getTime() - 1) };
}

/**
 * Events with a show this weekend, each by its own venue's clock, soonest first.
 *
 * A place can span zones (a country does, the United States several), so the weekend is asked
 * for once per zone the place's venues keep, and an event is kept only from its own zone's
 * answer. A venue with no zone recorded is read on UTC, as before.
 *
 * Shared by the "This weekend" section and the apps' discovery feed, so the two cannot disagree.
 */
export async function weekendEventCards(
  prisma: PrismaService,
  publicEvents: PublicEventsService,
  place: { city?: string; country?: string },
  now: Date,
  limit: number,
): Promise<EventCard[]> {
  const venues = await prisma.venue.findMany({
    where: venueInScope(place),
    select: { timezone: true },
    distinct: ['timezone'],
  });
  const zones = venues.length > 0 ? venues.map((v) => v.timezone) : [null];
  const found = new Map<string, EventCard>();
  for (const zone of zones) {
    const { dateFrom, dateTo } = weekendWindow(now, zone ?? 'UTC');
    const { data } = await publicEvents.list({
      page: 1,
      // Other zones' events share the page; read enough that this zone's are not crowded out.
      pageSize: limit * 4,
      city: place.city,
      country: place.country,
      dateFrom,
      dateTo,
    });
    for (const e of data) {
      if ((e.venue.timezone ?? null) !== zone || found.has(e.id)) continue;
      found.set(e.id, e);
    }
  }
  const at = (e: EventCard) =>
    e.nextSessionAt ? new Date(e.nextSessionAt).getTime() : Number.POSITIVE_INFINITY;
  return [...found.values()].sort((a, b) => at(a) - at(b)).slice(0, limit);
}

/** Events with at least one show during the coming Saturday/Sunday, at their venue. */
@Injectable()
export class WeekendStrategy implements DiscoveryStrategy {
  readonly key = 'weekend';

  constructor(
    private readonly prisma: PrismaService,
    private readonly publicEvents: PublicEventsService,
  ) {}

  async discover(ctx: DiscoveryContext): Promise<DiscoverySection> {
    const items = await weekendEventCards(
      this.prisma,
      this.publicEvents,
      { city: ctx.city, country: ctx.country },
      ctx.now,
      LIMIT,
    );
    return { key: this.key, title: 'This weekend', kind: 'events', items };
  }
}
