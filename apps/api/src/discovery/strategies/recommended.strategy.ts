import { Injectable } from '@nestjs/common';
import { DiscoverySection, DiscoveryStrategy } from './discovery-strategy.interface';

/**
 * "Recommended for you" - drawn only once there is a "you" to recommend for.
 *
 * ── WHY IT IS EMPTY TODAY ──────────────────────────────────────────────────────────
 * It used to be the trending list passed through the recommendation port with no user (the
 * section feed is anonymous and cached per place) and a pass-through engine: the same events
 * as "Trending", in the same order, under a title that promised they were chosen for the
 * reader. Nothing about the reader was known or used.
 *
 * So it returns no items and the composer drops it. It stays registered in its place in the
 * order, so a personalised feed (a signed-in reader, an engine that ranks by their history)
 * brings it back here without touching the composer or the clients.
 */
@Injectable()
export class RecommendedStrategy implements DiscoveryStrategy {
  readonly key = 'recommended';

  async discover(): Promise<DiscoverySection> {
    return { key: this.key, title: 'Recommended for you', kind: 'events', items: [] };
  }
}
