import { api, type LayoutTemplateFitMode, type VenueTemplateKey } from '@eticketsgo/web-kit';
import { withCategoryPrices, withoutAccessibleSpaces } from './room-shape';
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

/** A venue shape chosen in the box: the API template, its size and the organizer's prices. */
export interface TemplateSeatingChoice {
  template: VenueTemplateKey;
  /** What the layout is called: the shape's own name, for example Stadium. */
  name: string;
  targetSeats: number;
  fit: LayoutTemplateFitMode;
  prices: { category: string; priceMinor: number }[];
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
 *   only while it was started from the same choice; otherwise it is deleted and a new one begun.
 */
export async function startQuickDraft(
  spaceId: string,
  input: QuickSeatingSubmit,
  memo: QuickDraftMemo,
): Promise<{ published: true } | { draftId: string }> {
  const layouts = await api.theaterOps.layouts(spaceId);
  if (layouts.some((l) => l.status === 'PUBLISHED')) return { published: true };

  /* Everything the box decided. The same answers reopen the same draft untouched, so the
     organizer's own edits in the designer (blocks, seats, wheelchair marks) are kept. */
  const started = JSON.stringify(
    input.shape === 'ROWS'
      ? { shape: input.shape, plan: input.plan, levels: input.levels }
      : { shape: input.shape, choice: input.choice },
  );
  const mine = memo.current?.spaceId === spaceId ? memo.current : null;
  const stillDraft = mine && layouts.some((l) => l.id === mine.id && l.status === 'DRAFT');
  if (mine && stillDraft && mine.template === started) return { draftId: mine.id };
  if (mine && stillDraft) await api.theaterOps.deleteDraft(mine.id);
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
  memo.current = { spaceId, id: draftId, template: '' };
  const document =
    input.shape === 'ROWS'
      ? quickLayoutDocument(input.plan, input.levels, QUICK_LAYOUT_NAME)
      : withoutAccessibleSpaces(
          withCategoryPrices(
            (await api.theaterOps.layoutDocument(draftId)).document,
            input.choice.prices,
          ),
        );
  await api.theaterOps.saveLayoutDocument(draftId, document);
  memo.current = { spaceId, id: draftId, template: started };
  return { draftId };
}
