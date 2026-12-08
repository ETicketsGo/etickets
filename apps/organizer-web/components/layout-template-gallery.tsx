'use client';

import { useQuery } from '@tanstack/react-query';
import { api, Skeleton, type LayoutTemplateOutline } from '@eticketsgo/web-kit';
import {
  LAYOUT_GALLERY,
  VENUE_TEMPLATES,
  type LayoutGalleryOption,
  type VenueTemplateKey,
} from '@eticketsgo/shared-types';
import { templateSizeNote } from '@/lib/layout-gallery';
import { LayoutThumbnail } from './layout-thumbnail';

/**
 * The layout gallery: pick a starting point by what the room looks like.
 *
 * Each card states three things, because those are what somebody choosing actually weighs: a
 * picture of the room, how many it sells, and when to use it. The picture and the number are
 * both derived from the template's own geometry (`/seat-layout-templates`), never typed, so a
 * card cannot promise a room the template does not build.
 *
 * The seven owner-chosen cards come first. Templates that existed before the gallery (theatre,
 * amphitheatre, stadium, in the round) stay reachable under "More venue shapes", so nothing an
 * organizer could build before has disappeared.
 */

const STYLE_TAG: Record<LayoutGalleryOption['style'], string> = {
  GRID: 'Rows of seats',
  SECTIONED: 'Blocks on a venue map',
  GA: 'No seat map',
};

/** The templates the gallery does not feature, offered as plainer cards. */
const MORE: LayoutGalleryOption[] = VENUE_TEMPLATES.filter(
  (t) => !LAYOUT_GALLERY.some((g) => g.template === t.key),
).map((t) => ({
  id: t.key.toLowerCase(),
  label: t.label,
  sentence: t.description,
  // Every one of these is a sectioned venue; the cinema grid is featured above.
  style: 'SECTIONED',
  template: t.key,
}));

export interface LayoutTemplateGalleryProps {
  selectedId?: string | null;
  onChoose: (option: LayoutGalleryOption, outline: LayoutTemplateOutline | null) => void;
  /**
   * The templates that fit this space's kind (`templatesForSpaceKind`). Null when the kind was
   * never said, which offers every template as before.
   *
   * A cinema screen used to be offered a 7,628-seat basketball arena and an 11,712-seat
   * concert arena beside its own two grids. Only shapes the space can be are shown now, all in
   * one grid, since a filtered list is short enough not to need a "More" fold.
   */
  templates?: readonly VenueTemplateKey[] | null;
  /**
   * The space's planned seats. Each template is then sized to it, and its card says how close
   * it gets. Without it a template is shown at its own size.
   */
  targetSeats?: number | null;
}

/*
  No "General admission" card. It sat in a list of LAYOUTS and its whole message was "this needs
  no layout" - a choice that, once chosen, could only be undone. Standing is now a kind of SPACE,
  said once when the space is created, so a layout picker never has to offer "no layout".
*/
const SEATED = LAYOUT_GALLERY.filter((g) => g.style !== 'GA');

export function LayoutTemplateGallery({
  selectedId,
  onChoose,
  templates,
  targetSeats,
}: LayoutTemplateGalleryProps) {
  const seats = targetSeats && targetSeats > 0 ? targetSeats : undefined;
  const outlinesQ = useQuery({
    queryKey: ['layout-templates', seats ?? null],
    queryFn: () => api.theaterOps.layoutTemplates(seats),
    // The templates are the same for everybody and change only with a deploy.
    staleTime: Infinity,
  });
  const outlineFor = (option: LayoutGalleryOption) =>
    option.template ? (outlinesQ.data?.find((o) => o.key === option.template) ?? null) : null;

  const fits = (option: LayoutGalleryOption) =>
    !templates || (!!option.template && templates.includes(option.template));
  const featured = templates ? [...SEATED, ...MORE].filter(fits) : SEATED;
  const more = templates ? [] : MORE;

  const card = (option: LayoutGalleryOption) => {
    // Grey words on the primary tint are 4.3:1, under AA, so a chosen card uses the primary text colour.
    const outline = outlineFor(option);
    const on = selectedId === option.id;
    const size = outline ? templateSizeNote(outline) : null;
    const capacity =
      option.style === 'GA' ? 'You set how many tickets to sell' : (size?.capacity ?? null);
    return (
      <button
        key={option.id}
        type="button"
        aria-pressed={on}
        data-testid={`template-${option.id}`}
        onClick={() => onChoose(option, outline)}
        className={`flex h-full flex-col gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
          on ? 'border-action-primary bg-tint-primary' : 'border-border hover:bg-background-subtle'
        }`}
      >
        {outlinesQ.isPending && option.style !== 'GA' ? (
          <Skeleton className="h-28 w-full" />
        ) : (
          <LayoutThumbnail
            decorative
            outline={outline}
            label={option.label}
            generalAdmission={option.style === 'GA'}
          />
        )}
        <span className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span className="text-brand-ui font-semibold text-text-primary">{option.label}</span>
          {capacity ? (
            <span
              className={`text-brand-meta tabular-nums ${on ? 'text-text-primary' : 'text-text-secondary'}`}
            >
              {capacity}
            </span>
          ) : null}
        </span>
        <span
          className={`text-brand-meta leading-snug ${on ? 'text-text-primary' : 'text-text-muted'}`}
        >
          {option.sentence}
        </span>
        {size?.warning ? (
          <span className="text-brand-meta font-medium leading-snug text-text-primary">
            {size.warning}
          </span>
        ) : null}
        <span
          className={`mt-auto text-brand-meta font-medium ${on ? 'text-text-primary' : 'text-text-secondary'}`}
        >
          {STYLE_TAG[option.style]}
        </span>
      </button>
    );
  };

  return (
    <div className="space-y-3">
      {outlinesQ.isError ? (
        <p role="alert" className="text-brand-meta text-status-error">
          We could not load the template pictures. You can still choose one.
        </p>
      ) : null}
      <div
        role="group"
        aria-label="Layout templates"
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
        data-testid="layout-gallery"
      >
        {featured.map((option) => card(option))}
      </div>
      {more.length > 0 ? (
        <details className="rounded-lg border border-border">
          <summary className="cursor-pointer select-none px-3 py-2 text-brand-meta font-medium text-text-secondary">
            More venue shapes ({more.length})
          </summary>
          <div className="grid grid-cols-1 gap-3 border-t border-border p-3 sm:grid-cols-2">
            {more.map((option) => card(option))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
