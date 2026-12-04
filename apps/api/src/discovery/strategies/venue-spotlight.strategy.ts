import { Injectable } from '@nestjs/common';
import { EventStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DiscoveryContext,
  DiscoverySection,
  DiscoveryStrategy,
} from './discovery-strategy.interface';
import { venueInScope } from './scope';
import { PUBLIC_ORGANIZER } from '../../organizations/public-organizer';

/** A published event of an approved organizer: what the public may see. */
const LISTED = { status: EventStatus.PUBLISHED, organization: PUBLIC_ORGANIZER };

const LIMIT = 8;

/** A spotlit venue card. */
export interface VenueSpotlightItem {
  id: string;
  name: string;
  city: string;
  /** Null when the venue has not been asked. Never guessed. */
  country: string | null;
  eventCount: number;
}

/** Venues that currently host published events (optionally scoped to a city). */
@Injectable()
export class VenueSpotlightStrategy implements DiscoveryStrategy {
  readonly key = 'venue-spotlight';

  constructor(private readonly prisma: PrismaService) {}

  async discover(ctx: DiscoveryContext): Promise<DiscoverySection> {
    const venues = await this.prisma.venue.findMany({
      where: {
        ...venueInScope(ctx),
        events: { some: LISTED },
      },
      select: {
        id: true,
        name: true,
        city: true,
        country: true,
        _count: { select: { events: { where: LISTED } } },
      },
      orderBy: { events: { _count: 'desc' } },
      take: LIMIT,
    });
    const items: VenueSpotlightItem[] = venues.map((v) => ({
      id: v.id,
      name: v.name,
      city: v.city,
      country: v.country,
      eventCount: v._count.events,
    }));
    return { key: this.key, title: 'Popular venues', kind: 'venues', items };
  }
}
