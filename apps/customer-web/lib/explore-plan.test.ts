import { describe, expect, it } from 'vitest';
import {
  EXPLORE_CONFIG,
  exploreTier,
  featuredOrder,
  planExplore,
  soonestFirst,
  type ExplorePlan,
} from './explore-plan';

type Ev = { id: string; slug: string; nextSessionAt: string | null; photo?: boolean };

const make = (n: number, prefix = 'e'): Ev[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i + 1}`,
    slug: `${prefix}${i + 1}`,
    nextSessionAt: new Date(Date.UTC(2026, 11, 10 + i)).toISOString(),
    photo: true,
  }));

const slots = (plan: ExplorePlan<Ev>) => plan.sections.map((s) => s.slot);
const ids = (plan: ExplorePlan<Ev>) => plan.sections.flatMap((s) => s.items.map((e) => e.id));

/** Every event the page shows appears exactly once. */
function expectNoRepeats(plan: ExplorePlan<Ev>) {
  const all = ids(plan);
  expect(new Set(all).size).toBe(all.length);
}

/**
 * The PROD case that started this: three Hyderabad events, offered by every ranked section at
 * once (the same three were "trending", "popular", "recommended" and "this weekend").
 */
function everySectionOffers(events: Ev[]) {
  return { trending: events, weekend: events, popular: events, recommended: events };
}

describe('the tier for an inventory size', () => {
  it.each([
    [0, -1],
    [1, 0],
    [5, 0],
    [6, 1],
    [15, 1],
    [16, 2],
    [30, 2],
    [31, 3],
    [500, 3],
  ])('%i events -> tier %i', (total, tier) => {
    expect(exploreTier(total)).toBe(tier);
  });
});

describe('planning Explore', () => {
  it('draws no event section with nothing on sale', () => {
    const plan = planExplore({ events: [], total: 0 });
    expect(plan.sections).toEqual([]);
  });

  it('one event: one list of one', () => {
    const events = make(1);
    const plan = planExplore({ events, total: 1, candidates: everySectionOffers(events) });
    expect(slots(plan)).toEqual(['upcoming']);
    expect(ids(plan)).toEqual(['e1']);
  });

  it('three events offered by every section: one list of three, nothing repeated', () => {
    const events = make(3);
    const plan = planExplore({ events, total: 3, candidates: everySectionOffers(events) });
    expect(slots(plan)).toEqual(['upcoming']);
    expect(ids(plan)).toEqual(['e1', 'e2', 'e3']);
  });

  it('five events: still one list, every event in it', () => {
    const events = make(5);
    const plan = planExplore({ events, total: 5, candidates: everySectionOffers(events) });
    expect(slots(plan)).toEqual(['upcoming']);
    expect(ids(plan)).toHaveLength(5);
  });

  it('ten events: a featured lead of four, the other six upcoming', () => {
    const events = make(10);
    const plan = planExplore({ events, total: 10, candidates: everySectionOffers(events) });
    expect(slots(plan)).toEqual(['featured', 'upcoming']);
    expect(plan.sections[0].items).toHaveLength(4);
    expect(plan.sections[1].items).toHaveLength(6);
    expectNoRepeats(plan);
    expect(new Set(ids(plan)).size).toBe(10);
  });

  it('twenty events: trending and this weekend join, each with only what is left', () => {
    const events = make(20);
    const plan = planExplore({
      events,
      total: 20,
      // Overlapping eligibility: the first eight are both "trending" and "this weekend".
      candidates: { trending: events.slice(0, 8), weekend: events.slice(0, 12) },
    });
    expect(slots(plan)).toEqual(['featured', 'trending', 'weekend', 'upcoming']);
    const [featured, trending, weekend, upcoming] = plan.sections;
    expect(featured.items.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(trending.items.map((e) => e.id)).toEqual(['e5', 'e6', 'e7', 'e8']);
    expect(weekend.items.map((e) => e.id)).toEqual(['e9', 'e10', 'e11', 'e12']);
    expect(upcoming.items).toHaveLength(8);
    expectNoRepeats(plan);
    // Every one of the twenty is on the page.
    expect(new Set(ids(plan)).size).toBe(20);
  });

  it('fifty events: the whole page, nothing repeated, the list capped with the rest behind See all', () => {
    const events = make(60);
    const plan = planExplore({
      events: events.slice(0, 24),
      total: 60,
      candidates: {
        trending: events.slice(4, 12),
        weekend: events.slice(10, 18),
        popular: events.slice(30, 38),
        recommended: events.slice(20, 28),
      },
    });
    expect(slots(plan)).toEqual([
      'featured',
      'trending',
      'weekend',
      'popular',
      'recommended',
      'upcoming',
    ]);
    expectNoRepeats(plan);
    for (const s of plan.sections) {
      expect(s.items.length).toBeLessThanOrEqual(EXPLORE_CONFIG.maxItems[s.slot]);
      expect(s.items.length).toBeGreaterThanOrEqual(EXPLORE_CONFIG.minItems[s.slot]);
    }
  });

  it('hides a ranked section left with fewer than three new events, and passes them on', () => {
    const events = make(40);
    const plan = planExplore({
      // The page read the first fourteen of forty.
      events: events.slice(0, 14),
      total: 40,
      // Popular offers mostly what featured already took: two new events are not a section.
      candidates: { popular: [...events.slice(0, 4), events[12], events[13]] },
    });
    expect(slots(plan)).toEqual(['featured', 'upcoming']);
    // The two it could not show are still on the page, in the list.
    expect(ids(plan)).toEqual(expect.arrayContaining(['e13', 'e14']));
  });

  it('draws no section the API did not send (no booking signal, nothing personal)', () => {
    const events = make(40);
    const plan = planExplore({ events, total: 40, candidates: {} });
    expect(slots(plan)).toEqual(['featured', 'upcoming']);
  });

  it('never repeats an event inside one section either', () => {
    const events = make(20);
    const plan = planExplore({
      events,
      total: 20,
      candidates: { trending: [events[10], events[10], events[11], events[12], events[13]] },
    });
    expect(plan.sections.find((s) => s.slot === 'trending')!.items.map((e) => e.id)).toEqual([
      'e11',
      'e12',
      'e13',
      'e14',
    ]);
  });
});

describe('recently viewed', () => {
  it('leads the page and claims what it shows, at every size', () => {
    const events = make(3);
    const plan = planExplore({
      events,
      total: 3,
      recent: [events[1]],
      candidates: everySectionOffers(events),
    });
    expect(slots(plan)).toEqual(['recent', 'upcoming']);
    expect(plan.sections[0].items.map((e) => e.id)).toEqual(['e2']);
    expect(plan.sections[1].items.map((e) => e.id)).toEqual(['e1', 'e3']);
  });

  it('with all three seen, is the only section: nothing is shown twice to fill the page', () => {
    const events = make(3);
    const plan = planExplore({ events, total: 3, recent: events });
    expect(slots(plan)).toEqual(['recent']);
    expectNoRepeats(plan);
  });

  it('a guest with no history gets the same page minus that section', () => {
    const events = make(10);
    const guest = planExplore({ events, total: 10 });
    const member = planExplore({ events, total: 10, recent: [] });
    expect(slots(guest)).toEqual(slots(member));
  });

  it('still shows when the place has nothing on sale (it was already filtered to the place)', () => {
    // An empty listing total but a current event in history cannot happen in practice; the
    // section is kept either way, and the tier sections are not drawn.
    const plan = planExplore({ events: [], total: 0, recent: make(1, 'r') });
    expect(slots(plan)).toEqual(['recent']);
  });
});

describe('ordering helpers', () => {
  it('leads with buyable events that have a picture; sold out and closed go last', () => {
    const [a, b, c, d] = make(4);
    const states: Record<string, string> = { e1: 'SOLD_OUT', e3: 'CLOSED' };
    const order = featuredOrder(
      [a, b, c, { ...d, photo: false }],
      (e) => e.photo !== false,
      (slug) => states[slug],
    );
    expect(order.map((e) => e.id)).toEqual(['e2', 'e4', 'e1', 'e3']);
  });

  it('sorts soonest first and puts an unknown date last', () => {
    const [a, b] = make(2);
    const none = { ...make(1, 'x')[0], nextSessionAt: null };
    expect(soonestFirst([none, b, a]).map((e) => e.id)).toEqual(['e1', 'e2', 'x1']);
  });
});
