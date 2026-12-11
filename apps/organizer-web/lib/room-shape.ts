import {
  SEAT_KIND_CODE,
  type LayoutDocument,
  type LayoutDocumentCategory,
} from '@eticketsgo/shared-types';
import type { LayoutTemplateOutline, VenuePoint, VenueTemplateKey } from '@eticketsgo/web-kit';

/**
 * The shape of the room, chosen first when seats are set up in the event wizard or on a space.
 *
 * -- WHY ------------------------------------------------------------------------------------
 * The quick box only ever drew rows facing a stage, so an organizer setting up a stadium was
 * shown a theatre and given no way to change it or to pick which areas to sell (owner,
 * 2026-12-10). The API already builds every common venue shape (`/seat-layout-templates`); this
 * puts those shapes in the same box, drawn at the organizer's seat count, next to the rows
 * builder.
 *
 * 'ROWS' is the rows builder (`quick-seating.ts`); every other value is an API template key.
 */
export type RoomShape = 'ROWS' | VenueTemplateKey;

/**
 * The shapes offered for an event venue, in the order they are shown. The two cinema grids are
 * left out: "Rows facing a stage" already is a block of rows, and a cinema screen sets up its
 * seats on the cinema side.
 */
export const EVENT_ROOM_SHAPES: readonly VenueTemplateKey[] = [
  'PROSCENIUM',
  'AUDITORIUM',
  'FLAT_HALL',
  'AMPHITHEATRE',
  'ARENA',
  'STADIUM',
  'IN_THE_ROUND',
  'BASKETBALL',
];

/** What "Rows facing a stage" says about itself, beside the API's own template descriptions. */
export const ROWS_SHAPE = {
  label: 'Rows facing a stage',
  sentence: 'One block of rows. You choose rows, aisles, price levels and a balcony.',
} as const;

/**
 * The shape a venue's name suggests, so a stadium opens as a stadium. Only a first guess, shown
 * selected; every shape stays one click away.
 */
export function guessRoomShape(venueName: string): RoomShape {
  const n = venueName.toLowerCase();
  if (/stadium|ground|field|cricket|football/.test(n)) return 'STADIUM';
  if (/arena|dome|coliseum|colosseum/.test(n)) return 'ARENA';
  if (/basketball|court\b|gym/.test(n)) return 'BASKETBALL';
  if (/amphi|bowl\b/.test(n)) return 'AMPHITHEATRE';
  if (/in the round|circus/.test(n)) return 'IN_THE_ROUND';
  if (/auditorium/.test(n)) return 'AUDITORIUM';
  if (/theat(re|er)|opera|playhouse/.test(n)) return 'PROSCENIUM';
  return 'ROWS';
}

/** Categories of a template in the order a buyer meets them: dearest (heaviest) first. */
export function templateCategories(outline: LayoutTemplateOutline) {
  return [...outline.categories].sort((a, b) => b.priceWeight - a.priceWeight);
}

/**
 * The template's document with the organizer's prices written in, by category name. A category
 * the organizer did not price keeps the template's worked-out price and stays marked suggested.
 */
export function withCategoryPrices(
  document: LayoutDocument,
  prices: { category: string; priceMinor: number }[],
): LayoutDocument {
  const byName = new Map(prices.map((p) => [p.category.trim().toLowerCase(), p.priceMinor]));
  return {
    ...document,
    categories: document.categories.map((c) => {
      const price = byName.get(c.name.trim().toLowerCase());
      return price === undefined ? c : { ...c, priceMinor: price, priceSuggested: false };
    }),
  };
}

/**
 * One area sold at its own price instead of its kind's: the whole area, or only its first rows
 * from the front (row A is the front in every shape the API builds).
 */
export interface AreaPrice {
  area: string;
  priceMinor: number;
  /** Only this many rows from the front; absent for the whole area. */
  frontRows?: number;
}

/**
 * What the box has done to a draft's price levels, kept between presses so the next press can
 * tell its own work from the organizer's.
 */
export interface AreaPriceState {
  /** Per area, the names of the levels the box made for it. */
  owned: Record<string, { whole?: string; front?: string }>;
  /** Kinds of area left with no seats by the box, taken out of the list and kept to put back. */
  parked: LayoutDocumentCategory[];
}

export const NO_AREA_PRICES: AreaPriceState = { owned: {}, parked: [] };

/**
 * The name of a price level made for an area: the name given, unless a kind of area is already
 * called that ("Balcony" the block, "Balcony" the kind).
 */
export function areaCategoryName(name: string, kindNames: readonly string[]): string {
  const taken = new Set(kindNames.map((n) => n.trim().toLowerCase()));
  return taken.has(name.trim().toLowerCase()) ? `${name} area` : name;
}

/** What the price level for an area's front rows is called. */
export const frontRowsName = (area: string) => `${area} front rows`;

/**
 * Kinds of area the box set aside, put back before prices are written again: an area whose own
 * price was cleared goes back to its kind, which has to be there.
 */
export function restoreParkedKinds(
  document: LayoutDocument,
  state: AreaPriceState,
): LayoutDocument {
  const lower = (s: string) => s.trim().toLowerCase();
  const missing = state.parked.filter(
    (p) => !document.categories.some((c) => lower(c.name) === lower(p.name)),
  );
  if (missing.length === 0) return document;
  const keys = new Set(document.categories.map((c) => c.key));
  return {
    ...document,
    categories: [
      ...document.categories,
      ...missing.map((p) => {
        let key = p.key;
        for (let n = 1; keys.has(key); n += 1) key = `${p.key}-${n}`;
        keys.add(key);
        return { ...p, key };
      }),
    ],
  };
}

/**
 * Areas sold at their own price (owner, 2026-12-10: "I able to provide the prices only 3
 * places"). A shape has one price per kind of area; an organizer who sells block 101 dearer than
 * block 104, or the first five rows of the stalls dearer than the rest, gives that area (or
 * those rows) its own price, which becomes its own price level.
 *
 * Applied again on every price change, so it first undoes what it did before, by the names in
 * `state` (what the box made), never by a name match alone:
 * - a level the organizer made in the designer is never repriced or removed, even when it has
 *   the name the box would use; the box then picks another name;
 * - only seats still at their kind's price are moved. A block or rows the organizer put on
 *   another level in the designer stay there, and the area is returned in `kept` so the page
 *   can say so;
 * - a kind left with no seats is taken out of the list (`parked`), and put back by
 *   `restoreParkedKinds` when an area returns to it.
 *
 * `kindOf` is the shape's own kind for each area name, from the outline. Areas the organizer
 * renamed or added in the designer are left as they are.
 */
export function withAreaPrices(
  document: LayoutDocument,
  areaPrices: readonly AreaPrice[],
  kindOf: Readonly<Record<string, string>>,
  state: AreaPriceState = NO_AREA_PRICES,
): { document: LayoutDocument; state: AreaPriceState; kept: string[] } {
  const kinds = [...new Set(Object.values(kindOf))];
  const lower = (s: string) => s.trim().toLowerCase();
  const wanted = new Map(areaPrices.map((p) => [lower(p.area), p]));
  const categories = [...document.categories];
  const byName = (name: string) => categories.find((c) => lower(c.name) === lower(name));
  const keyOf = (name: string | undefined) => (name ? byName(name)?.key : undefined);
  const previouslyOwned = new Set(
    Object.values(state.owned).flatMap((o) => [o.whole, o.front].filter(Boolean) as string[]),
  );
  const owned: AreaPriceState['owned'] = {};
  const kept: string[] = [];
  let next = 0;
  /* A level the box made for this area, repriced, or a new one under a name nobody else has. */
  const level = (
    area: string,
    which: 'whole' | 'front',
    base: (typeof categories)[number],
    priceMinor: number,
  ) => {
    const before = state.owned[area]?.[which];
    const mine = before ? byName(before) : undefined;
    if (mine) {
      categories[categories.indexOf(mine)] = { ...mine, priceMinor, priceSuggested: false };
      owned[area] = { ...owned[area], [which]: mine.name };
      return mine.key;
    }
    const wantedName = areaCategoryName(which === 'whole' ? area : frontRowsName(area), kinds);
    let name = wantedName;
    for (let n = 2; byName(name); n += 1) name = `${wantedName} ${n}`;
    while (categories.some((c) => c.key === `area-${next}`)) next += 1;
    const key = `area-${next}`;
    categories.push({ ...base, key, name, priceMinor, priceSuggested: false });
    owned[area] = { ...owned[area], [which]: name };
    return key;
  };

  const used = (sections: LayoutDocument['sections']) => {
    const keys = new Set<string>();
    for (const s of sections) {
      for (const r of s.rows) {
        if (r.categoryKeys) r.categoryKeys.forEach((k) => keys.add(k));
        else keys.add(r.categoryKey ?? s.categoryKey);
      }
      /* Always counted: a block's own level is what any row without one is sold at. */
      keys.add(s.categoryKey);
    }
    for (const z of document.zones) if (z.categoryKey) keys.add(z.categoryKey);
    return keys;
  };

  /* First, undo last time: whatever sits on a level the box made goes back to its kind. */
  const undone = document.sections.map((s) => {
    const kind = kindOf[s.name];
    const base = kind ? byName(kind) : undefined;
    const o = state.owned[s.name];
    if (!base || !o) return s;
    const mineKeys = new Set([keyOf(o.whole), keyOf(o.front)].filter(Boolean) as string[]);
    if (mineKeys.size === 0) return s;
    return {
      ...s,
      categoryKey: mineKeys.has(s.categoryKey) ? base.key : s.categoryKey,
      rows: s.rows.map((r) => {
        const row = { ...r };
        if (row.categoryKey && mineKeys.has(row.categoryKey)) delete row.categoryKey;
        if (row.categoryKeys)
          row.categoryKeys = row.categoryKeys.map((k) => (mineKeys.has(k) ? base.key : k));
        return row;
      }),
    };
  });
  const usedAfterUndo = used(undone);

  /* Then this time's prices, on seats still at their kind's price only. */
  /* An area the box cannot price as asked is returned exactly as it was, box levels included:
     the seats the organizer moved stay moved, and the rest keep the price they had. */
  const keep = (i: number) => {
    const area = document.sections[i].name;
    kept.push(area);
    if (state.owned[area]) owned[area] = state.owned[area];
    return document.sections[i];
  };
  const sections = undone.map((s, i) => {
    const kind = kindOf[s.name];
    const base = kind ? byName(kind) : undefined;
    const p = wanted.get(lower(s.name));
    if (!base || !p) return s;
    const atKind = (r: (typeof s.rows)[number]) =>
      !r.categoryKeys && (r.categoryKey ?? s.categoryKey) === base.key;
    if (p.frontRows !== undefined && p.frontRows < s.rows.length) {
      const front = s.rows.slice(0, p.frontRows);
      if (!front.every(atKind)) return keep(i);
      const key = level(s.name, 'front', base, p.priceMinor);
      return {
        ...s,
        rows: s.rows.map((r, i) => (i < (p.frontRows ?? 0) ? { ...r, categoryKey: key } : r)),
      };
    }
    if (s.categoryKey !== base.key || !s.rows.every(atKind)) return keep(i);
    const key = level(s.name, 'whole', base, p.priceMinor);
    return {
      ...s,
      categoryKey: key,
      rows: s.rows.map((r) => {
        const row = { ...r };
        delete row.categoryKey;
        return row;
      }),
    };
  });

  const usedNow = used(sections);
  const ownedNow = new Set(
    Object.values(owned).flatMap((o) => [o.whole, o.front].filter(Boolean) as string[]),
  );
  const wasParked = new Set(state.parked.map((p) => lower(p.name)));
  const kindNames = new Set(kinds.map(lower));
  const parked: LayoutDocumentCategory[] = state.parked.filter(
    (p) => !categories.some((c) => lower(c.name) === lower(p.name)),
  );
  const remaining = categories.filter((c) => {
    if (usedNow.has(c.key)) return true;
    /* A level the box made before, not reused this time and with no seats: it goes. */
    if (previouslyOwned.has(c.name) && !ownedNow.has(c.name)) return false;
    /* A kind the box emptied (or emptied before): set aside, to come back with its areas. */
    if (
      kindNames.has(lower(c.name)) &&
      (usedAfterUndo.has(c.key) || wasParked.has(lower(c.name)))
    ) {
      parked.push(c);
      return false;
    }
    return true;
  });
  return {
    document: { ...document, categories: remaining, sections },
    state: { owned, parked },
    kept,
  };
}

/**
 * A size at which an area's name fits inside its block, or null when even small text would spill
 * into the next block (a stadium's narrow stands): the name is then in the tooltip and the list.
 */
export function fitLabel(name: string, shape: VenuePoint[]): { text: string; size: number } | null {
  const xs = shape.map((p) => p[0]);
  const ys = shape.map((p) => p[1]);
  const width = Math.max(...xs) - Math.min(...xs);
  const height = Math.max(...ys) - Math.min(...ys);
  // Bold digits and capitals run about 0.6 of the font size wide; keep a margin either side.
  const sizeFor = (text: string) =>
    Math.min(22, (width * 0.85) / (text.length * 0.6), height * 0.6);
  // "North 1" -> "N1", "NW corner" -> "NWc": the list and the tooltip still give the full name.
  const short = name
    .split(/\s+/)
    .map((w) => (/^\d+$/.test(w) ? w : w.length <= 2 ? w : w[0]))
    .join('');
  for (const text of [name, short]) {
    const size = sizeFor(text);
    if (size >= 11) return { text, size };
  }
  return null;
}

/**
 * Every wheelchair space and companion seat made an ordinary seat: which places are accessible is
 * the organizer's choice, made in the designer, never the template's.
 */
export function withoutAccessibleSpaces(document: LayoutDocument): LayoutDocument {
  const { SEAT, WHEELCHAIR, COMPANION } = SEAT_KIND_CODE;
  return {
    ...document,
    sections: document.sections.map((section) => ({
      ...section,
      rows: section.rows.map((row) => ({
        ...row,
        kinds: row.kinds.split(WHEELCHAIR).join(SEAT).split(COMPANION).join(SEAT),
      })),
    })),
  };
}
