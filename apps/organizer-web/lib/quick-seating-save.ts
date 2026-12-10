import { api } from '@eticketsgo/web-kit';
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
  current: { spaceId: string; id: string; template: ReturnType<typeof quickDraftTemplate> } | null;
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
