import { placeOf } from './scope';
import type { PublicEventsService } from '../../events/public-events.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { confirmedBookingCounts } from './booking-counts';
import { demoFirst } from '../../common/content-label';
import { rankBySignals, type RankWeights } from './ranking';
import { floorSince, type EngagementFloor } from './discovery-signals';

/** The public event card shape returned by PublicEventsService.list. */
export type EventCard = Awaited<ReturnType<PublicEventsService['list']>>['data'][number];

/** How many candidates to score before taking the top slice. */
const CANDIDATE_POOL = 24;

/**
 * Fetch published events (reusing PublicEventsService.list — no new query),
 * attach confirmed-booking counts, rank with the given weights, and return the
 * top `limit`. Shared by Trending/Popular/Recommended.
 */
export async function rankedEventCards(
  prisma: PrismaService,
  publicEvents: PublicEventsService,
  ctx: { city?: string; country?: string; now: Date },
  weights: RankWeights,
  limit: number,
  /**
   * When given, only events that meet it are returned: a section that names a signal
   * ("Trending", "Most popular") must not fill itself with events that have none.
   * Absent, every candidate is ranked, as the event page's suggestions want.
   */
  floor?: EngagementFloor,
): Promise<EventCard[]> {
  const { data } = await publicEvents.list({
    page: 1,
    pageSize: CANDIDATE_POOL,
    // `country` is ignored by `list` when a city is given, which is the rule everywhere: city
    // wins. The city's own country and state are what tell two same-named cities apart.
    ...placeOf(ctx),
  });
  const counts = await confirmedBookingCounts(
    prisma,
    data.map((e) => e.id),
    floor ? floorSince(floor, ctx.now) : undefined,
  );
  const eligible = floor ? data.filter((e) => (counts.get(e.id) ?? 0) >= floor.minBookings) : data;
  const ranked = rankBySignals(
    eligible,
    (e) => ({ bookings: counts.get(e.id) ?? 0, nextSessionAt: e.nextSessionAt }),
    ctx.now,
    weights,
  );
  // Demo before test (outside production) BEFORE the cut, or the limit could drop every demo item.
  return demoFirst(ranked).slice(0, limit);
}
