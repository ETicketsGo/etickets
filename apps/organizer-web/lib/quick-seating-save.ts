import { api } from '@eticketsgo/web-kit';
import {
  quickDraftTemplate,
  quickLayoutDocument,
  type QuickLevelInput,
  type QuickSeatingPlan,
} from './quick-seating';

/** What a layout made in the quick box is called. The hall carries the organizer's own name. */
export const QUICK_LAYOUT_NAME = 'Rows of seats';

/**
 * Build and publish a quick layout in a space that has none, through the same three calls the
 * full designer uses: start a draft, save the document into it, publish.
 *
 * Safe to call again after any failure. A space that already has a published layout is left
 * alone (an earlier attempt finished, only its answer was lost); a draft left by an earlier
 * attempt is filled again rather than a second one started.
 */
export async function publishQuickSeating(
  spaceId: string,
  plan: QuickSeatingPlan,
  levels: QuickLevelInput[],
): Promise<void> {
  const layouts = await api.theaterOps.layouts(spaceId);
  if (layouts.some((l) => l.status === 'PUBLISHED')) return;
  const draft =
    layouts.find((l) => l.status === 'DRAFT') ??
    (await api.theaterOps.createLayoutFromTemplate(spaceId, {
      /* Only the draft's kind and stage come from the template; its seats are replaced next. */
      template: quickDraftTemplate(plan),
      basePriceMinor: levels[levels.length - 1].priceMinor,
      name: QUICK_LAYOUT_NAME,
      rows: 1,
      seatsPerRow: 1,
    }));
  await api.theaterOps.saveLayoutDocument(
    draft.id,
    quickLayoutDocument(plan, levels, QUICK_LAYOUT_NAME),
  );
  await api.theaterOps.publishLayout(draft.id);
}
