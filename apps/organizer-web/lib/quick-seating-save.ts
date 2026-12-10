import { api, type LayoutTemplateFitMode, type VenueTemplateKey } from '@eticketsgo/web-kit';
import { withCategoryPrices } from './room-shape';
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
  /** `template` names what the draft was started from, so a changed choice starts afresh. */
  current: { spaceId: string; id: string; template: string } | null;
}

/**
 * Build and publish a quick layout in a space, through the same three calls the full designer
 * uses: start a draft, save the document into it, publish. Returns false when the space turned
 * out to have a published layout already, so nothing was made.
 *
 * Safe to call again after any failure:
 * - a space that already has a published layout is left alone (an earlier attempt finished,
 *   only its answer was lost);
 * - only the draft THIS box started is reused, never one the organizer is drawing in the
 *   designer; and only while it is still the right kind - a room that grew past the size one
 *   plan can hold needs a draft read in blocks, so the old draft is deleted and a new one begun.
 */
export async function publishQuickSeating(
  spaceId: string,
  plan: QuickSeatingPlan,
  levels: QuickLevelInput[],
  memo: QuickDraftMemo,
): Promise<boolean> {
  const layouts = await api.theaterOps.layouts(spaceId);
  if (layouts.some((l) => l.status === 'PUBLISHED')) return false;

  const template = quickDraftTemplate(plan);
  const mine = memo.current?.spaceId === spaceId ? memo.current : null;
  const stillDraft = mine && layouts.some((l) => l.id === mine.id && l.status === 'DRAFT');
  let draftId: string;
  if (mine && stillDraft && mine.template === template) {
    draftId = mine.id;
  } else {
    if (mine && stillDraft) await api.theaterOps.deleteDraft(mine.id);
    const created = await api.theaterOps.createLayoutFromTemplate(spaceId, {
      /* Only the draft's kind and stage come from the template; its seats are replaced next. */
      template,
      basePriceMinor: levels[levels.length - 1].priceMinor,
      name: QUICK_LAYOUT_NAME,
      rows: 1,
      seatsPerRow: 1,
    });
    draftId = created.id;
    memo.current = { spaceId, id: draftId, template };
  }
  await api.theaterOps.saveLayoutDocument(
    draftId,
    quickLayoutDocument(plan, levels, QUICK_LAYOUT_NAME),
  );
  await api.theaterOps.publishLayout(draftId);
  memo.current = null;
  return true;
}

/** A venue shape chosen in the box: the API template, its size and the organizer's prices. */
export interface TemplateSeatingChoice {
  template: VenueTemplateKey;
  /** What the layout is called: the shape's own name, for example Stadium. */
  name: string;
  targetSeats: number;
  fit: LayoutTemplateFitMode;
  prices: { category: string; priceMinor: number }[];
}

/**
 * Build and publish a venue shape in a space: start a draft from the template at the chosen
 * size, write the organizer's prices into its categories, publish. Same retry rules as
 * `publishQuickSeating`: a published layout is left alone, and only this box's own draft is
 * reused, and only while it was started from the same shape and size.
 */
export async function publishTemplateSeating(
  spaceId: string,
  choice: TemplateSeatingChoice,
  memo: QuickDraftMemo,
): Promise<boolean> {
  const layouts = await api.theaterOps.layouts(spaceId);
  if (layouts.some((l) => l.status === 'PUBLISHED')) return false;

  const started = `${choice.template}:${choice.targetSeats}:${choice.fit}`;
  const mine = memo.current?.spaceId === spaceId ? memo.current : null;
  const stillDraft = mine && layouts.some((l) => l.id === mine.id && l.status === 'DRAFT');
  let draftId: string;
  if (mine && stillDraft && mine.template === started) {
    draftId = mine.id;
  } else {
    if (mine && stillDraft) await api.theaterOps.deleteDraft(mine.id);
    const created = await api.theaterOps.createLayoutFromTemplate(spaceId, {
      template: choice.template,
      basePriceMinor: Math.min(...choice.prices.map((p) => p.priceMinor)),
      name: choice.name,
      targetSeats: choice.targetSeats,
      fit: choice.fit,
    });
    draftId = created.id;
    memo.current = { spaceId, id: draftId, template: started };
  }
  const { document } = await api.theaterOps.layoutDocument(draftId);
  await api.theaterOps.saveLayoutDocument(draftId, withCategoryPrices(document, choice.prices));
  await api.theaterOps.publishLayout(draftId);
  memo.current = null;
  return true;
}
