import { SEAT_KIND_CODE, type LayoutDocument } from '@eticketsgo/shared-types';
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

/** One area sold at its own price instead of its kind of area's. */
export interface AreaPrice {
  area: string;
  priceMinor: number;
}

/**
 * The name of the category an area with its own price is sold under: the area's name, unless a
 * kind of area is already called that ("Balcony" the block, "Balcony" the kind).
 */
export function areaCategoryName(area: string, kindNames: readonly string[]): string {
  const taken = new Set(kindNames.map((n) => n.trim().toLowerCase()));
  return taken.has(area.trim().toLowerCase()) ? `${area} area` : area;
}

/**
 * Areas sold at their own price (owner, 2026-12-10: "I able to provide the prices only 3
 * places"). A shape has one price per kind of area; an organizer who sells block 101 dearer than
 * block 104 gives that block its own price, and it becomes its own category. An area no longer
 * given its own price goes back to its kind, and the category made for it goes.
 *
 * `kindOf` is the shape's own kind for each area name, from the outline. Areas the organizer
 * renamed or added in the designer are left as they are.
 */
export function withAreaPrices(
  document: LayoutDocument,
  areaPrices: readonly AreaPrice[],
  kindOf: Readonly<Record<string, string>>,
): LayoutDocument {
  const kinds = [...new Set(Object.values(kindOf))];
  const lower = (s: string) => s.trim().toLowerCase();
  const own = new Map(areaPrices.map((p) => [lower(p.area), p.priceMinor]));
  const ownNames = new Set(Object.keys(kindOf).map((a) => lower(areaCategoryName(a, kinds))));
  const categories = [...document.categories];
  const byName = (name: string) => categories.find((c) => lower(c.name) === lower(name));
  let next = 0;
  const freshKey = () => {
    while (categories.some((c) => c.key === `area-${next}`)) next += 1;
    return `area-${next}`;
  };

  const sections = document.sections.map((s) => {
    const kind = kindOf[s.name];
    const base = kind ? byName(kind) : undefined;
    if (!kind || !base) return s;
    const current = categories.find((c) => c.key === s.categoryKey);
    const ownName = areaCategoryName(s.name, kinds);
    const price = own.get(lower(s.name));
    let target: string;
    if (price !== undefined) {
      const existing = byName(ownName);
      if (existing) {
        categories[categories.indexOf(existing)] = {
          ...existing,
          priceMinor: price,
          priceSuggested: false,
        };
        target = existing.key;
      } else {
        target = freshKey();
        categories.push({
          ...base,
          key: target,
          name: ownName,
          priceMinor: price,
          priceSuggested: false,
        });
      }
    } else if (current && lower(current.name) === lower(ownName) && current.key !== base.key) {
      target = base.key;
    } else {
      return s;
    }
    if (target === s.categoryKey) return s;
    const from = s.categoryKey;
    return {
      ...s,
      categoryKey: target,
      rows: s.rows.map((r) => {
        const row = { ...r };
        if (row.categoryKey === from) delete row.categoryKey;
        if (row.categoryKeys)
          row.categoryKeys = row.categoryKeys.map((k) => (k === from ? target : k));
        return row;
      }),
    };
  });

  /* A category made for an area and no longer used by anything goes. */
  const used = new Set<string>();
  for (const s of sections) {
    used.add(s.categoryKey);
    for (const r of s.rows) {
      if (r.categoryKey) used.add(r.categoryKey);
      for (const k of r.categoryKeys ?? []) used.add(k);
    }
  }
  for (const z of document.zones) if (z.categoryKey) used.add(z.categoryKey);
  return {
    ...document,
    categories: categories.filter((c) => used.has(c.key) || !ownNames.has(lower(c.name))),
    sections,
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
