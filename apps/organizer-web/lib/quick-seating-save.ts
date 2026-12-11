import type { LayoutDocument } from '@eticketsgo/shared-types';
import { api, type LayoutTemplateFitMode, type VenueTemplateKey } from '@eticketsgo/web-kit';
import {
  NO_AREA_PRICES,
  restoreParkedKinds,
  withAreaPrices,
  withCategoryPrices,
  withoutAccessibleSpaces,
  type AreaPrice,
  type AreaPriceState,
} from './room-shape';
import {
  quickDraftTemplate,
  quickLayoutDocument,
  type QuickLevelInput,
  type QuickSeatingPlan,
} from './quick-seating';

/** What a layout made in the quick box is called. The hall carries the organizer's own name. */
export const QUICK_LAYOUT_NAME = 'Rows of seats';

/** The draft an earlier press of the button started, kept by the caller between presses. */
export interface QuickDraftMemo {
  current: {
    spaceId: string;
    id: string;
    /** The box's answers that shape the room; '' until its seats are saved, so it never matches. */
    structure: string;
    /** The box's prices (and level names' prices) last written to the draft. */
    prices: string;
    /** The draft's document as read back after the box last wrote it: anything else is an edit. */
    saved: string;
    /** The organizer changed the draft at some point; stays true once seen, prices or not. */
    edited: boolean;
    /** The price levels the box made in this draft, so it never takes over the organizer's. */
    areas?: AreaPriceState;
  } | null;
}

/** A venue shape chosen in the box: the API template, its size and the organizer's prices. */
export interface TemplateSeatingChoice {
  template: VenueTemplateKey;
  /** What the layout is called: the shape's own name, for example Stadium. */
  name: string;
  targetSeats: number;
  fit: LayoutTemplateFitMode;
  prices: { category: string; priceMinor: number }[];
  /** Areas sold at their own price, and each area's own kind, to put the rest back. */
  areaPrices: AreaPrice[];
  kindOf: Record<string, string>;
}

/** The box's prices written into a template draft: by kind, then areas with their own. */
function withTemplatePrices(
  document: LayoutDocument,
  choice: TemplateSeatingChoice,
  state: AreaPriceState = NO_AREA_PRICES,
) {
  return withAreaPrices(
    withCategoryPrices(restoreParkedKinds(document, state), choice.prices),
    choice.areaPrices,
    choice.kindOf,
    state,
  );
}

/** What the box hands over: rows facing a stage, or a venue shape the API builds. */
export type QuickSeatingSubmit =
  | { shape: 'ROWS'; hallName: string; plan: QuickSeatingPlan; levels: QuickLevelInput[] }
  | {
      shape: 'TEMPLATE';
      hallName: string;
      choice: TemplateSeatingChoice;
      /** Seats the chosen size builds. */
      seats: number;
      /** Area names to close for this event once its dates exist. */
      closedAreas: string[];
    };

/** A rows draft's prices from the box: each level's category, matched by its key. */
export type QuickDraftResult =
  | { published: true }
  /** `kept`: areas whose own price was not applied, because their seats are on a level the
      organizer chose in the designer. */
  | { draftId: string; kept?: string[] }
  | { cancelled: true };

function withLevelPrices(document: LayoutDocument, levels: QuickLevelInput[]): LayoutDocument {
  return {
    ...document,
    categories: document.categories.map((c) => {
      const i = levels.findIndex((_, n) => c.key === `level-${n + 1}`);
      return i < 0 ? c : { ...c, priceMinor: levels[i].priceMinor, priceSuggested: false };
    }),
  };
}

/**
 * Start the seats the box describes as a DRAFT in a space, ready for the designer: the organizer
 * then adds or deletes blocks and seats and marks wheelchair spaces there, and publishes.
 *
 * Nothing is marked wheelchair or companion by the system (owner, 2026-12-10: "wheelchair seats
 * selected by system randomly instead of me selecting"). A template's own accessible bays become
 * ordinary seats, and the rows builder is asked for none; the organizer marks them in the designer.
 *
 * Safe to call again after any failure:
 * - a space that already has a published layout is left alone (an earlier attempt finished, only
 *   its answer was lost), and the caller is told so;
 * - only the draft THIS box started is reused, never one the organizer is drawing elsewhere, and
 *   only while it was started from the same room; a new room deletes it (asking first if edited).
 */
export async function startQuickDraft(
  spaceId: string,
  input: QuickSeatingSubmit,
  memo: QuickDraftMemo,
  /** Asked before a draft the organizer has edited is thrown away; false keeps it. */
  confirmDiscard?: () => Promise<boolean>,
): Promise<QuickDraftResult> {
  const layouts = await api.theaterOps.layouts(spaceId);
  if (layouts.some((l) => l.status === 'PUBLISHED')) return { published: true };

  /*
    What shapes the room, and what only prices it. A price change is written into the draft the
    organizer has been editing, so their blocks, seats and wheelchair marks stay. A change to the
    room itself needs a new draft, and an edited one is only thrown away once they agree.
  */
  const structure = JSON.stringify(
    input.shape === 'ROWS'
      ? { shape: input.shape, plan: input.plan, names: input.levels.map((l) => l.name.trim()) }
      : {
          shape: input.shape,
          template: input.choice.template,
          targetSeats: input.choice.targetSeats,
          fit: input.choice.fit,
        },
  );
  const prices = JSON.stringify(
    input.shape === 'ROWS'
      ? input.levels.map((l) => l.priceMinor)
      : { kinds: input.choice.prices, areas: input.choice.areaPrices },
  );
  const readBack = async (id: string) =>
    JSON.stringify((await api.theaterOps.layoutDocument(id)).document);

  const mine = memo.current?.spaceId === spaceId ? memo.current : null;
  const stillDraft = mine && layouts.some((l) => l.id === mine.id && l.status === 'DRAFT');
  if (mine && stillDraft) {
    if (mine.structure === structure) {
      if (mine.prices === prices) return { draftId: mine.id };
      const { document } = await api.theaterOps.layoutDocument(mine.id);
      const edited = mine.edited || JSON.stringify(document) !== mine.saved;
      if (input.shape === 'ROWS') {
        await api.theaterOps.saveLayoutDocument(mine.id, withLevelPrices(document, input.levels));
        memo.current = { ...mine, prices, saved: await readBack(mine.id), edited };
        return { draftId: mine.id };
      }
      const priced = withTemplatePrices(document, input.choice, mine.areas);
      await api.theaterOps.saveLayoutDocument(mine.id, priced.document);
      /* Saved: from now on these are the box's levels, even if reading the draft back fails. */
      memo.current = { ...mine, edited, areas: priced.state };
      memo.current = { ...memo.current, prices, saved: await readBack(mine.id) };
      return { draftId: mine.id, kept: priced.kept };
    }
    const edited = mine.saved !== '' && (mine.edited || (await readBack(mine.id)) !== mine.saved);
    if (edited && confirmDiscard && !(await confirmDiscard())) return { cancelled: true };
    await api.theaterOps.deleteDraft(mine.id);
  }
  const created = await api.theaterOps.createLayoutFromTemplate(
    spaceId,
    input.shape === 'ROWS'
      ? {
          /* Only the draft's kind and stage come from the template; its seats are replaced next. */
          template: quickDraftTemplate(input.plan),
          basePriceMinor: input.levels[input.levels.length - 1].priceMinor,
          name: QUICK_LAYOUT_NAME,
          rows: 1,
          seatsPerRow: 1,
        }
      : {
          template: input.choice.template,
          basePriceMinor: Math.min(...input.choice.prices.map((p) => p.priceMinor)),
          name: input.choice.name,
          targetSeats: input.choice.targetSeats,
          fit: input.choice.fit,
        },
  );
  const draftId = created.id;
  /* Until the box's seats are saved this draft does not match any answers, so a retry
     after a failed save deletes it and starts again rather than leaving two drafts. */
  memo.current = { spaceId, id: draftId, structure: '', prices: '', saved: '', edited: false };
  const priced =
    input.shape === 'ROWS'
      ? null
      : withTemplatePrices((await api.theaterOps.layoutDocument(draftId)).document, input.choice);
  const document =
    input.shape === 'ROWS'
      ? quickLayoutDocument(input.plan, input.levels, QUICK_LAYOUT_NAME)
      : withoutAccessibleSpaces(priced!.document);
  await api.theaterOps.saveLayoutDocument(draftId, document);
  memo.current = {
    spaceId,
    id: draftId,
    structure,
    prices,
    saved: await readBack(draftId),
    edited: false,
    ...(priced ? { areas: priced.state } : {}),
  };
  return { draftId };
}
