import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PublicEventsService } from '../../events/public-events.service';
import {
  DiscoveryContext,
  DiscoverySection,
  DiscoveryStrategy,
} from './discovery-strategy.interface';
import { DEFAULT_RANK_WEIGHTS } from './ranking';
import { rankedEventCards } from './ranked-events';
import { TRENDING_FLOOR } from './discovery-signals';

const LIMIT = 8;

/**
 * Events selling now (TRENDING_FLOOR: recent confirmed bookings), ranked by those bookings
 * blended with how soon they start. Nothing selling: an empty section, which is not drawn.
 */
@Injectable()
export class TrendingStrategy implements DiscoveryStrategy {
  readonly key = 'trending';

  constructor(
    private readonly prisma: PrismaService,
    private readonly publicEvents: PublicEventsService,
  ) {}

  async discover(ctx: DiscoveryContext): Promise<DiscoverySection> {
    const items = await rankedEventCards(
      this.prisma,
      this.publicEvents,
      ctx,
      DEFAULT_RANK_WEIGHTS,
      LIMIT,
      TRENDING_FLOOR,
    );
    return { key: this.key, title: 'Trending now', kind: 'events', items };
  }
}
