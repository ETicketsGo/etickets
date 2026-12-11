'use client';

import { useState } from 'react';
import type { LayoutTemplateFitMode, LayoutTemplateOutline, VenuePoint } from '@eticketsgo/web-kit';
import { Button, Input } from '@eticketsgo/web-kit';
import { fitLabel, templateCategories } from '@/lib/room-shape';
import { LayoutSizeChoice } from '../layout-size-choice';

/**
 * A venue shape, set up in the box: the room drawn large, each area clickable on or off sale,
 * one price per kind of area (floor, lower tier, upper tier ...), and the exact size.
 *
 * Areas taken off sale are closed FOR THIS EVENT (the per-event seat availability), not removed
 * from the venue: the next event in the same room can sell them. Where there is no event yet (a
 * space's own page) the area list is not shown, because there is nothing to close it for.
 *
 * The map is for the mouse and the eye; the same choice is a list of checkboxes below it, which
 * is what a keyboard or a screen reader uses.
 */
const toPoints = (shape: VenuePoint[]) => shape.map(([x, y]) => `${x},${y}`).join(' ');

function centre(shape: VenuePoint[]): VenuePoint {
  const n = shape.length || 1;
  return [shape.reduce((s, p) => s + p[0], 0) / n, shape.reduce((s, p) => s + p[1], 0) / n];
}

export function TemplateSeating({
  outline,
  planned,
  sizeMode,
  onSizeMode,
  prices,
  onPrice,
  priceErrors,
  areaPrices,
  onAreaPrice,
  areaPriceErrors,
  areaRowErrors,
  currencySymbol,
  closed,
  onClosed,
  chooseAreas,
}: {
  outline: LayoutTemplateOutline;
  planned: number;
  sizeMode: LayoutTemplateFitMode | null;
  onSizeMode: (mode: LayoutTemplateFitMode) => void;
  /** Price typed per category name, as text. */
  prices: Record<string, string>;
  onPrice: (category: string, value: string) => void;
  priceErrors: Record<string, string | undefined>;
  /** An area's own price and how many front rows it is for, as typed; empty price: its kind's. */
  areaPrices: Record<string, { price: string; rows: string }>;
  onAreaPrice: (area: string, patch: { price?: string; rows?: string }) => void;
  areaPriceErrors: Record<string, string | undefined>;
  areaRowErrors: Record<string, string | undefined>;
  currencySymbol: string;
  /** Area names closed for this event. */
  closed: ReadonlySet<string>;
  onClosed: (next: Set<string>) => void;
  /** False where there is no event to close areas for. */
  chooseAreas: boolean;
}) {
  const categories = templateCategories(outline);
  const ownPriced = outline.sections.filter(
    (s) => (areaPrices[s.name]?.price ?? '').trim() !== '',
  ).length;
  const ownPriceError = outline.sections.some(
    (s) => areaPriceErrors[s.name] || areaRowErrors[s.name],
  );
  const [perArea, setPerArea] = useState(false);
  const showPerArea = perArea || ownPriced > 0 || ownPriceError;
  const colourOf = (category: string) =>
    outline.categories.find((c) => c.name === category)?.colorHex ?? '#64748B';
  const toggle = (names: string[], off: boolean) => {
    const next = new Set(closed);
    for (const n of names) {
      if (off) next.add(n);
      else next.delete(n);
    }
    onClosed(next);
  };
  const sectioned = outline.layoutKind === 'SECTIONED';
  const onSale =
    outline.sections.length - outline.sections.filter((s) => closed.has(s.name)).length;

  return (
    <div className="space-y-4" data-testid="template-seating">
      <LayoutSizeChoice
        outline={outline}
        value={sizeMode}
        onChange={onSizeMode}
        planned={planned}
      />

      <figure className="space-y-2 rounded-md bg-background-subtle p-3">
        <svg
          viewBox="0 0 1000 1000"
          className="mx-auto block max-h-[26rem] w-full"
          role="img"
          aria-label={`${outline.label}: ${outline.sections.length} areas, ${onSale} on sale.`}
        >
          {outline.focal.shape.length >= 3 ? (
            <>
              <polygon points={toPoints(outline.focal.shape)} className="fill-text-primary/80" />
              <text
                x={centre(outline.focal.shape)[0]}
                y={centre(outline.focal.shape)[1] + 10}
                textAnchor="middle"
                fontSize={30}
                className="fill-background-surface font-semibold"
              >
                {outline.focal.label}
              </text>
            </>
          ) : null}
          {outline.sections.map((s) => {
            const off = closed.has(s.name);
            const colour = colourOf(s.categoryName);
            const [cx, cy] = centre(s.shape);
            const label = fitLabel(s.name, s.shape);
            return (
              <g
                key={s.name}
                data-testid={`area-${s.name}`}
                data-on-sale={off ? 'false' : 'true'}
                onClick={chooseAreas && sectioned ? () => toggle([s.name], !off) : undefined}
                className={chooseAreas && sectioned ? 'cursor-pointer' : undefined}
              >
                <title>{`${s.name} (${s.categoryName})${off ? ': not on sale' : ': on sale'}`}</title>
                <polygon
                  points={toPoints(s.shape)}
                  style={{
                    fill: off ? '#E5E7EB' : colour,
                    fillOpacity: off ? 1 : 0.6,
                    stroke: off ? '#9CA3AF' : colour,
                  }}
                  strokeWidth={4}
                  strokeDasharray={off ? '14 10' : undefined}
                />
                {label ? (
                  <text
                    x={cx}
                    y={cy + label.size * 0.35}
                    textAnchor="middle"
                    pointerEvents="none"
                    fontSize={label.size}
                    className={`font-semibold ${off ? 'fill-text-muted' : 'fill-text-primary'}`}
                  >
                    {label.text}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
        <figcaption className="text-center text-brand-meta text-text-secondary">
          {chooseAreas && sectioned
            ? 'Click an area to take it off sale for this event, or click it again to sell it. Grey dashed areas are not sold.'
            : `${outline.label}, drawn as it will be built.`}
        </figcaption>
      </figure>

      <fieldset className="space-y-2">
        <legend className="text-brand-ui font-medium text-text-primary">Prices</legend>
        <p className="text-brand-meta text-text-muted">
          One price for each kind of area. Need more prices? Below, give any area, or just its front
          rows, a price of its own. You can change prices for each date later.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {categories.map((c) => (
            <div key={c.name} className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className="mt-9 h-3 w-3 shrink-0 rounded-sm"
                style={{ background: c.colorHex }}
              />
              <Input
                id={`ts-price-${c.name}`}
                label={`${c.name} (${currencySymbol})`}
                type="number"
                min={0}
                step="0.01"
                inputMode="decimal"
                value={prices[c.name] ?? ''}
                onChange={(e) => onPrice(c.name, e.target.value)}
                error={priceErrors[c.name]}
              />
            </div>
          ))}
        </div>
        {outline.sections.length > 0 ? (
          <div className="rounded-md border border-border p-2.5" data-testid="area-prices">
            <button
              type="button"
              aria-expanded={showPerArea}
              onClick={() => setPerArea(!showPerArea)}
              className="text-brand-ui font-medium text-action-primary underline-offset-2 hover:underline"
            >
              {showPerArea ? 'Hide more prices' : 'More prices: front rows or single areas'}
              {ownPriced > 0 ? ` (${ownPriced} set)` : ''}
            </button>
            {showPerArea ? (
              <div className="mt-2 space-y-3">
                <p className="text-brand-meta text-text-muted">
                  Type a price to sell an area at it. Give a number of rows to charge it for only
                  that many rows from the front (row A first); the rest of the area keeps the price
                  above. Each one becomes its own price level. Leave the price empty for no change.
                </p>
                {categories.map((c) => {
                  const areas = outline.sections.filter((s) => s.categoryName === c.name);
                  if (areas.length === 0) return null;
                  const kindPrice = (prices[c.name] ?? '').trim();
                  return (
                    <div key={c.name}>
                      <p className="inline-flex items-center gap-2 text-brand-meta font-medium text-text-primary">
                        <span
                          aria-hidden="true"
                          className="h-3 w-3 rounded-sm"
                          style={{ background: c.colorHex }}
                        />
                        {c.name}
                      </p>
                      <div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {areas.map((s) => (
                          <div
                            key={s.name}
                            className="grid grid-cols-2 gap-2 rounded-md bg-background-subtle p-2"
                            data-testid={`area-price-${s.name}`}
                          >
                            <Input
                              id={`ts-area-price-${s.name}`}
                              label={`${s.name} (${currencySymbol})`}
                              type="number"
                              min={0}
                              step="0.01"
                              inputMode="decimal"
                              placeholder={kindPrice || 'Same'}
                              value={areaPrices[s.name]?.price ?? ''}
                              onChange={(e) => onAreaPrice(s.name, { price: e.target.value })}
                              error={areaPriceErrors[s.name]}
                            />
                            <Input
                              id={`ts-area-rows-${s.name}`}
                              label={`Front rows (of ${s.rowLabels.length})`}
                              type="number"
                              min={1}
                              max={s.rowLabels.length}
                              inputMode="numeric"
                              placeholder="All"
                              value={areaPrices[s.name]?.rows ?? ''}
                              onChange={(e) => onAreaPrice(s.name, { rows: e.target.value })}
                              error={areaRowErrors[s.name]}
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </fieldset>

      {chooseAreas && sectioned ? (
        <fieldset className="space-y-2" data-testid="area-list">
          <legend className="text-brand-ui font-medium text-text-primary">
            Areas on sale for this event ({onSale} of {outline.sections.length})
          </legend>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onClosed(new Set())}
              disabled={closed.size === 0}
            >
              Sell every area
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {categories.map((c) => {
              const areas = outline.sections.filter((s) => s.categoryName === c.name);
              if (areas.length === 0) return null;
              const allOff = areas.every((s) => closed.has(s.name));
              return (
                <div key={c.name} className="rounded-md border border-border p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-brand-ui font-medium text-text-primary">
                      <span
                        aria-hidden="true"
                        className="h-3 w-3 rounded-sm"
                        style={{ background: c.colorHex }}
                      />
                      {c.name}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        toggle(
                          areas.map((s) => s.name),
                          !allOff,
                        )
                      }
                      className="text-brand-meta font-medium text-action-primary underline-offset-2 hover:underline"
                    >
                      {allOff ? `Sell all ${c.name}` : `Close all ${c.name}`}
                    </button>
                  </div>
                  <ul className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
                    {areas.map((s) => (
                      <li key={s.name}>
                        <label className="inline-flex items-center gap-2 text-brand-meta text-text-primary">
                          <input
                            type="checkbox"
                            className="h-4 w-4 accent-action-primary"
                            checked={!closed.has(s.name)}
                            onChange={(e) => toggle([s.name], !e.target.checked)}
                          />
                          {s.name}
                        </label>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </fieldset>
      ) : null}
    </div>
  );
}
