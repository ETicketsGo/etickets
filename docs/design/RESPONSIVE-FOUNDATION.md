# ETicketsGo responsive design foundation

The rules, tokens and checks that keep every ETicketsGo screen consistent at any width, density,
orientation, zoom level and text size. It extends [DESIGN-SYSTEM.md](DESIGN-SYSTEM.md); it does
not replace it, and it does not change the brand.

- **Status:** phase 0 implemented (foundation, no visible change). Phases 1-6 need the owner's
  approval one at a time.
- **Owner decisions (2026-12-07):** keep Bricolage Grotesque for headings and Inter for body
  text, interface text and every financial figure. Do not introduce Outfit, Manrope or DM Sans.
  Keep the ivory background, gold accents, palette, wordmark, imagery, layouts and spacing.

## 1. Principles

1. **One source of truth.** `packages/design-tokens/src/tokens.ts` defines every typography,
   spacing, width and container value. `tokens.css` carries the CSS copies (CSS cannot import
   TypeScript) and a test fails if a copy drifts. The Tailwind preset exposes them as classes.
   There is no second system.
2. **Fluid where it helps, fixed where it is read.** Headings, display figures, gutters and
   section spacing scale with the viewport between 390px and 1280px and stop there. Reading text
   and controls stay fixed in rem, so they follow the reader's own font-size setting and browser
   zoom, and a 4K monitor does not get 24px body text.
3. **Components answer to the space they are given.** A card in a sidebar, a dashboard panel or
   a dialog uses container queries (`@container`, `@md:`), not the window's width.
4. **No device logic.** No code branches on a device model or a screen resolution, and nothing
   scales the page from JavaScript. CSS viewport width, container width and the reader's
   settings decide everything.
5. **Nothing new off the scale.** A size written by hand, text under 12px or a use of the
   deprecated scale fails CI (section 5). Existing debt is recorded and can only shrink.
6. **Money is tabular.** Every price, total and count uses Inter with `tabular-nums`, so digits
   line up in columns and do not shift as values change.

## 2. Architecture today (audit of 2026-12-07)

Measured, not estimated: the code was scanned, and 23 representative routes of the three web
apps were loaded 598 times on main (09ae646b) against a seeded local stack, at 15 widths from
320px to 3840px, in Chromium, Firefox and WebKit, at DPR 1-3, in portrait and landscape, and in
Firefox with a 200% default text size.

**What is already sound**

- One token package (`@eticketsgo/design-tokens`) feeds all three apps through one Tailwind
  preset; colours, radii and contrast are already single-sourced and tested.
- Fonts are self-hosted with metric-matched fallbacks, one preloaded latin file per family.
- At normal text size, only 1 of 552 page loads scrolled sideways (admin events at 320px, by
  9px: the filter form's `min-w-[18rem]`). Nothing overflowed at any width from 360px to 3840px,
  at DPR 2 or 3, or in landscape. Firefox and WebKit matched Chromium.
- No text was clipped without an ellipsis.
- Headings stop growing at 1280px as designed: an event title is 32px at 320-390px and 80px from
  1280px to 3840px.

**What is not**

1. **Two type scales.** The brand scale (`text-brand-*`, fluid 390-1280px) on the storefront and
   the deprecated console scale (`text-display`, `text-h2` ..., fluid 360-640px) in the consoles:
   1,411 uses of the deprecated scale across 258 files.
2. **Three page-title treatments in two consoles.** Organizer dashboard 28px Bricolage 650,
   other organizer pages 30px Bricolage 700, admin 30px Plus Jakarta Sans 700.
3. **278 hand-written sizes**: organizer 152, admin 41, customer 18, and 67 in the shared web-kit
   components that the first audit did not count. Plus 39 hand-written line heights, letter
   spacings or weights.
4. **33 sizes under 12px in code**, visible on screen as 11px content-rating badges ("UA",
   "Test event") on home, events, event and film pages; 11px date lines on tickets; 11px status
   pills, the "Ctrl K" hint and the workspace-type label in both consoles; and seat-map labels
   on the seat page (80 labels under 12px at 390px).
5. **Text resize fails in the headers.** With a 200% default text size, 33 of 46 page loads
   scrolled sideways. The headers of all three apps keep their desktop arrangement at a fixed
   height while their text doubles, so navigation overlaps and actions are pushed off-screen
   (storefront +135px, console top bar up to +743px at 1280px). This is WCAG 1.4.4, and the
   first fix in phase 1.
6. **The body font stack was written four times** (three `globals.css` files and the root 404)
   and differed from the Tailwind `font-sans` stack.
7. **The organizer console preloaded Plus Jakarta Sans on every page and rendered it on none**
   (`console-bridge.css` maps its display face to Bricolage).
8. **No container queries.** Panels and cards respond only to the window's width.
9. **iOS uses the system font**; Android already bundles Bricolage and Inter, one file per
   weight, mapped correctly.

## 3. Token architecture

Three layers, each generated from the one before it:

| Layer                 | File                                            | What it holds                                             |
| --------------------- | ----------------------------------------------- | --------------------------------------------------------- |
| Source                | `packages/design-tokens/src/tokens.ts`          | every value, with the reason for it                       |
| CSS custom properties | `tokens.css`, `brand.css`, `console-bridge.css` | values that change by context (storefront, console, dark) |
| Classes               | `tailwind-preset.ts`                            | `text-brand-*`, `px-gutter`, `@md:` and the rest          |

### Font families

| Token                   | Value                                                                                                             | Use                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `font-brand-display`    | Bricolage Grotesque, metric-matched fallback, system sans                                                         | headings and titles only                             |
| `font-brand-text`, body | `--font-stack-text`: Inter, then system-ui, Segoe UI, Roboto, Helvetica Neue, Arial                               | everything read, every number                        |
| `indicFontFallback`     | Noto Sans Devanagari / Telugu / Tamil / Kannada / Malayalam / Bengali / Gujarati, Nirmala UI, Kohinoor, Sangam MN | in every text stack, before the generic `sans-serif` |
| `font-display`          | removed 2026-12-08 with Plus Jakarta Sans                                                                         | use `font-brand-display`                             |

`--font-stack-text` is `var(--font-inter, Inter), ...`: the fallback inside the variable keeps a
page that renders outside its layout (the root 404) in Inter rather than in the browser's serif.

### Type scale

The brand scale is the only scale. Since 2026-12-08 it is `theme.fontSize` itself, so Tailwind's own sizes (`text-sm`, `text-lg` ...) and the old console scale are not generated at all: a class outside this table produces no CSS and the ratchet fails it. Weight, line height and letter spacing are part
of each size, so a heading cannot drift into the wrong weight.

| Class                  | Size       | Weight / tracking | Use                                      |
| ---------------------- | ---------- | ----------------- | ---------------------------------------- |
| `text-brand-hero`      | 40 -> 80px | 800, -0.03em      | one hero line per page                   |
| `text-brand-d1`        | 32 -> 56px | 700, -0.025em     | event or film title on its own page      |
| `text-brand-d2`        | 24 -> 36px | 700, -0.02em      | section heading                          |
| `text-brand-d3`        | 20 -> 24px | 700, -0.01em      | featured card or dialog title            |
| `text-brand-page`      | 24 -> 28px | 650, -0.015em     | console page title                       |
| `text-brand-card`      | 17px       | 650               | card title                               |
| `text-brand-title`     | 17 -> 20px | 600, -0.005em     | panel and dialog title                   |
| `text-brand-lead`      | 18px       | 400               | intro paragraph                          |
| `text-brand-body`      | 16px       | 400               | reading text                             |
| `text-brand-control`   | 15px       | 400-600           | page description, field text (new)       |
| `text-brand-price`     | 15px       | 600, tabular      | price on a card or ticket row (new)      |
| `text-brand-ui`        | 14px       | 400-600           | buttons, navigation, table cells         |
| `text-brand-meta`      | 13px       | 400               | dates, venues, captions                  |
| `text-brand-badge`     | 12px       | 600, +0.02em      | a badge word or a count; the floor (new) |
| `text-brand-label`     | 12px       | 400, 1.35         | a field hint or a short secondary label  |
| `text-brand-eyebrow`   | 12px caps  | 600, +0.08em      | section labels, table headers            |
| `text-brand-figure`    | 28 -> 36px | 600, tabular      | the number that is the content           |
| `text-brand-figure-sm` | 20px       | 600, tabular      | totals, summaries                        |

12px is the lower bound for a secondary label of a word or two. It is never the size of a
sentence, and never the default for reading text.

**Display sizes fit their container.** A display size is fluid against the window, but a long
word is not: "d'improvisation" in a 56px title on a 390px phone at 200% text is wider than the
phone, and `overflow-wrap` then splits it mid-word. So the display sizes (`hero`, `d1`, `d2`,
`page`, `figure`) are capped at `11cqi`, 11% of the nearest container's width, inside
`@supports (font-size: 1cqi)` (`displayFit` in tokens.ts, the `displayFit` plugin in the
preset). 11% fits a 15-letter word at 200% text; at the usual text size it only touches the hero
below a 364px window (40px becomes 35px at 320px). Without a sized container `cqi` falls back to
the small viewport, so the cap is never larger than the page. The cap never wins over the
reader: it is floored at the lead size, `min(size, max(11cqi, 1.125rem))` (`displayFitFloor`).
Up to 200% text on a 390px phone the floor sits below the cap and changes nothing; from about
250% the reader's setting takes over, so a title is never smaller than the text around it
(WCAG 1.4.4). Reading sizes (`d3` and below) are
never capped: they follow the reader's text size exactly. The body sets
`overflow-wrap: break-word` in all three apps, so an email address or a URL wraps instead of
pushing the page sideways; it only breaks a word that cannot fit on a line of its own.

**Print has its own scale, in points.** A printed ticket is not a screen: it has a fixed page,
no viewport and no text-size setting, so the fluid scale is wrong for it. `printTypeScale` adds
four sizes used only behind `print:` (`print:text-print-title` 15pt, `print-value` 13.5pt,
`print-body` 10.5pt, `print-label` 8pt caps), which keep the printed ticket at the sizes it had
before the reset (20 / 18 / 14 / 10.7px). On screen the same component uses the brand scale.
`token-foundation.test.ts` holds every print size in `pt` and checks that it compiles only
inside `@media print`.

### The fluid range: 390px to 1280px, kept

Reviewed for this foundation and kept, for these reasons:

- **Below 390px** (320-389px phones, and any window zoomed to that width) the sizes stay at their
  minimum. Shrinking a heading further would make it smaller than body text's visual weight; the
  fix for a narrow screen is wrapping and clamping, which phase 1 checks at 320px.
- **Above 1280px** the sizes stay at their maximum. Larger windows get more margin, not larger
  type: the content shell stops at 1440px (`max-w-shell`), prose at 42rem and forms at 45rem.
  An 80px hero on a 3840px display is the same 80px it is on a laptop, which is what a reader at
  normal viewing distance needs.
- **High-density screens** need nothing from the tokens: CSS pixels are already resolution
  independent, and a 4K panel at 200% scaling is a 1920px viewport.

New fluid values are written with `fluidSize(minPx, maxPx)` so they share the range.
`token-foundation.test.ts` checks every fluid brand size reaches its bounds at 390px and 1280px.

### Spacing, gutters and widths

| Token                            | Value                                     | Notes                                                      |
| -------------------------------- | ----------------------------------------- | ---------------------------------------------------------- |
| 4px scale (`p-2`, `gap-6`)       | 4, 8, 12, 16, 24, 32, 48, 64              | spacing inside components, unchanged                       |
| `px-gutter` (`--space-gutter`)   | storefront 16 -> 40px, console 16 -> 32px | the page's side padding, fluid; `data-console` switches it |
| `py-section` (`--space-section`) | 32 -> 64px                                | between storefront sections                                |
| `max-w-shell`                    | 1440px                                    | header, content and footer edge                            |
| `max-w-brand-console`            | 1280px                                    | console content beside the sidebar                         |
| `max-w-prose`                    | 42rem                                     | reading measure                                            |
| `max-w-form`                     | 45rem                                     | a console form's column                                    |

### Container queries

The preset adds container queries with the class names Tailwind 4 builds in, so nothing is
renamed later: `@container` on a parent (`@container/name` to name it), then `@xs:` to `@7xl:`
(20rem to 80rem) on its children. Use them for anything that can be placed in more than one
width of column: stat cards, event cards, filters, tables in a panel, dialogs. Keep viewport
breakpoints (`sm:` to `2xl:`) for the page frame itself: the header, the sidebar, the shell.

## 4. Mobile applications

The apps follow the same scale in native units. No mobile code changes and no builds in this
phase; Android build 15 stays as released.

- **Units.** Android dp/sp, iOS points: both are already density-independent, so a value is
  written once, never per resolution or per device.
- **Text scales with the system setting.** Android text uses sp and caps growth per text style
  (`maxFontSizeMultiplier`, already in `src/ui/text.tsx`) so a 200% system font enlarges reading
  text fully and display text less. iOS uses Dynamic Type text styles (`ETGFont`, already built
  on them); layouts must survive the accessibility sizes, not just Large.
- **Same scale, same names.** Android `tailwind.config.js` mirrors the brand scale at its phone
  end (`hero`, `d1` ... `figure`); phase 6 adds `control`, `price` and `badge`. iOS gains
  Bricolage for display sizes only in phase 6; text stays San Francisco, which has tabular
  figures and Dynamic Type built in.
- **Space, not screens.** Layouts respond to the width they are given (size classes on iOS,
  window size classes on Android), support landscape and split-screen, and keep 44pt / 48dp
  touch targets. Nothing reads the device model.
- **Weights on Android** come from one font file per weight (Android does not synthesise bold
  for a custom font); the Text component already maps `font-semibold` to the right file.

## 5. Guardrails

### Engineering standards (every new screen)

These hold for every screen in the three web apps and in `web-kit`. CI fails the first four.

1. **Type comes from the scale.** `text-brand-*` on screen, `print:text-print-*` for paper. No
   `text-sm` / `text-lg` (they generate nothing), no `text-[13px]`, no inline font sizes.
2. **Breakpoints are em.** `sm:` to `2xl:`, or an arbitrary breakpoint in em
   (`min-[26.25em]:`). Never `min-[700px]:`. Script that needs a width uses `layoutWidth()`.
3. **A responsive grid starts from one column.** `grid grid-cols-1 sm:grid-cols-2`, never
   `grid sm:grid-cols-2`. Tracks that must sit side by side on a phone use
   `minmax(0,1fr)` or `min(<size>,<share>)`, so a long word cannot widen them.
   A hand-written template writes every flexible track as `minmax(0,1fr)`, never a bare `1fr`,
   which cannot shrink below its longest word. A `<fieldset>` sizes like a block (the base
   style resets its `min-content` minimum), so a list of choices can narrow.
4. **Colours and sizes are tokens.** Anything Tailwind cannot resolve fails
   `check-design-tokens.mjs`.
5. **Rows that hold text wrap.** A row of label + value + action is `flex-wrap` with a gap, and
   any fixed width is written `min-w-[min(12rem,100%)]` so it gives way on a phone.
6. **Components size against their space.** If it can sit in a sidebar, a panel or a dialog,
   it uses `@container` and `@md:` instead of the window.
7. **Prices, dates and counts never truncate.** Titles may clamp (`line-clamp-2`); numbers use
   the tabular sizes (`brand-price`, `brand-figure`). A price never splits (`whitespace-nowrap` on the
   amount) but is allowed to move to its own line: its row is `flex-wrap` and the name beside
   it has a basis (`flex-[1_1_min(10rem,100%)]`), so nothing changes until the room runs out. A money or count
   column in a `DataTable` sets `numeric: true`: right-aligned, tabular, lined up by the decimal
   point. The money sizes (`brand-figure`, `brand-figure-sm`, `brand-price`) are tabular already.
8. **Check it the way a reader sees it.** 320, 390, 768, 1280 and 1920px, and 390 and 1280px
   with the browser text at 200%, before asking for review. `responsive-reflow.spec.ts` covers
   the key routes in CI; a new route with a new layout is added to it.

| Check               | Where                                        | What fails it                                                                                                                                                                                                    |
| ------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typography ratchet  | `design-tokens/src/typography-guard.test.ts` | a new hand-written size, line height, tracking or weight; new text under 12px; a new use of the deprecated scale; an inline font style; or a file that improved without lowering its baseline                    |
| Token foundation    | `design-tokens/src/token-foundation.test.ts` | a CSS copy that differs from tokens.ts; a fluid size outside 390-1280px; a size under 12px; container queries that do not compile                                                                                |
| Colour contrast     | `design-tokens/src/token-contrast.test.ts`   | any declared text or control pair under WCAG AA                                                                                                                                                                  |
| Accessibility sweep | `apps/e2e/tests/accessibility-sweep.spec.ts` | an axe WCAG 2.1 AA violation on any of 72 routes                                                                                                                                                                 |
| Responsive matrix   | `apps/e2e/tests/responsive-reflow.spec.ts`   | the page scrolling sideways at 320, 768 or 1280px, or at 390, 768 or 1280px with 200% text; visible text under 12px; text squeezed to a letter or two per line (the install banner is offered on the storefront) |
| Responsive rules    | `scripts/check-responsive.mjs` (CI)          | a responsive grid with no base column; a bare `1fr` track in a hand-written template; an arbitrary font size outside the SVG drawings and the wordmark; a px breakpoint                                          |
| Token names         | `scripts/check-design-tokens.mjs` (CI)       | a colour or type class that resolves to nothing, including Tailwind's retired `text-sm`, `text-lg` ...                                                                                                           |
| Display fit + print | `design-tokens/src/token-foundation.test.ts` | a display size without its container cap or its rem floor; a print size not in points or emitted outside `@media print`                                                                                          |

**Updating the baseline.** When a change removes debt, run
`UPDATE_TYPOGRAPHY_BASELINE=1 npm test -w @eticketsgo/design-tokens` and commit the smaller
`typography-baseline.json`. Never raise a number by hand.

**Exceptions.** A value outside the scale that is genuinely required is listed in `EXCEPTIONS`
in `typography-guard.test.ts` with its reason. Today there are three: the wordmark (its face and
letter spacing are part of the mark), the root 404 (it renders outside the stylesheet and names
the shared stack inline) and the social share image (next/og accepts inline styles only). Since
phase 5 the list also names the two seat maps and the layout thumbnail, which draw in SVG
units or size seat numbers from the seat (the numbers hide below 12px; the accessible name and
the seat list carry them), and the organizer desk's one container-relative figure.

## 6. Validation matrix

Every phase is validated on the same matrix before it is proposed for QA.

**Breakpoints are in `em`.** `sm` 40em, `md` 48em, `lg` 64em, `xl` 80em, `2xl` 96em. A media
query's em is the reader's default text size, so with a 32px default the phone layout holds up
to a 1280px window: that is what makes 200% text reflow instead of overflowing. Widths read in
script go through `layoutWidth()` from web-kit for the same reason.

| Dimension          | Values                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| CSS viewport width | 320, 360, 390, 414, 600, 768, 820, 1024, 1280, 1366, 1440, 1680, 1920, 2560, 3840                                   |
| Engines            | Chromium (all widths), Firefox and WebKit (390 and 1280)                                                            |
| Device pixel ratio | 1, 2 and 3                                                                                                          |
| Orientation        | phone 390x844 and 844x390; tablet 768x1024 and 1024x768                                                             |
| Browser zoom       | 200% and 400% of a 1280px window are 640px and 320px of CSS width (WCAG 1.4.10 reflow), covered by the widths above |
| Text size          | Firefox with a 32px default font (200%, WCAG 1.4.4)                                                                 |
| Accessibility      | the 72-route axe sweep                                                                                              |
| Measured per page  | sideways overflow, visible text under 12px, text clipped without an ellipsis, the h1 size and face                  |

**CSS width is not screen resolution.** A 3840x2160 monitor at 150% scaling is a 2560px CSS
viewport; a phone with a 1170px-wide panel at DPR 3 is a 390px viewport. The matrix is in CSS
pixels; DPR is tested separately and changes sharpness, never layout.

**Automated engines are not real devices.** Playwright's Chromium, Firefox and WebKit builds
emulate the viewport, DPR and settings. They do not reproduce a real phone's browser chrome,
on-screen keyboard, OS text-size setting or touch behaviour, or Safari on iOS exactly. Each
visible phase is also checked on at least one real Android phone and one real iPhone or iPad
before release, and that check is recorded separately from the automated run.

## 7. Phases

Each phase is one reviewed PR, validated on the matrix, certified on QA and released only with
the owner's approval. No migrations, API, payment or business-logic changes in any of them.

| Phase | Scope                                                                                                                                                                                                                                                                                                   | Visible change                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 0     | Tokens (font stack, three sizes, fluid gutter and section spacing, container queries), the typography ratchet, the foundation test, organizer stops loading the unused Plus Jakarta Sans, these docs                                                                                                    | none (pixel-compared)                 |
| 1     | Reflow and consistency: the three headers adapt to a 200% text size (WCAG 1.4.4; finding 5) and the admin events filter fits 320px; admin page titles move to Bricolage and Plus Jakarta Sans is removed from the repo after a final reference check; the responsive matrix joins CI for the key routes | admin titles; any overflow fixed      |
| 2     | Shared components onto the brand scale: web-kit page header, stat cards and dashboard figures (Inter, tabular), tables, forms, dialogs, navigation, calendar; their hand-written sizes and sub-12px labels                                                                                              | consoles: figures, titles 2px smaller |
| 3     | Storefront: badges, wallet card and header count to the 12px floor; ticket prices to `text-brand-price`; the Indian-script fallback applied; long titles, venue names and French checked at every width                                                                                                 | small, storefront                     |
| 4     | Console pages move off the deprecated scale area by area; container queries for dashboard panels and side rails; the deprecated scale and `font-display` deleted when nothing uses them                                                                                                                 | consoles, gradual                     |
| 5     | Seat maps and printable tickets: labels sized from the seat geometry with an accessible zoom, the seat list as an equal alternative, print sizes in points                                                                                                                                              | seat maps, print                      |
| 6     | Mobile apps (needs approval for builds): Android tokens mirrored; iOS Bricolage for display sizes; Dynamic Type and large-text audit                                                                                                                                                                    | apps                                  |

## 8. Phase 0 record

Approved by the owner 2026-12-07 as "foundation only, no unintended visible change".

**Changed**

- `tokens.ts`: `fontStackText`, `indicFontFallback` (defined, not applied), `fluidSize()` and
  the 390/1280 range constants, `layoutSpace` (gutter, console gutter, section),
  `containerSizes`, and three sizes: `brand-control`, `brand-price`, `brand-badge`. The legacy
  `typeScale` is marked deprecated; nothing is removed.
- `tokens.css`: `--font-stack-text`, `--space-gutter` (and its console value), `--space-section`.
- `tailwind-preset.ts`: `px-gutter` / `py-section` spacing and container queries
  (`@container`, `@xs:` ... `@7xl:`), written as a small plugin with no new dependency.
- The three `globals.css` and the root 404 read the one font stack.
- organizer-web no longer loads Plus Jakarta Sans.
- New tests: `typography-guard.test.ts` with `typography-baseline.json`, and
  `token-foundation.test.ts`.
- Docs: this file, DESIGN-SYSTEM.md sections 2, 3 and 7, the fonts README, and the organizer
  design-system page's note about its display face.

**Shown to change nothing visible**

- Compiled CSS of all three apps compared rule by rule with main: the only differences are the
  new custom properties, the body rule reading `var(--font-stack-text)`, and, in organizer only,
  the removed Plus Jakarta Sans faces. No utility class changed; the container-query plugin
  emits nothing until a page uses it.
- 230 screenshot pairs (23 routes; Chromium at 320, 390, 768, 1280, 1920 and 3840px; Firefox
  and WebKit at 390 and 1280px) compared pixel by pixel with main: 202 identical; 3 organizer
  shots differ below the anti-aliasing threshold; 25 differ only where the test data changed
  between the runs (booking lists and the admin dashboard gained the screenshot run's own
  checkout hold). The checkout route in that run was a 404 page on both sides, so it proved
  nothing about checkout.
- Checkout payment (`/booking/<id>/payment`) and digital tickets re-shot separately, 20 pairs
  (Chromium at all six widths, Firefox and WebKit at 390 and 1280px): 6 identical; 14 differ
  only in the hold countdown (one second apart) and the ticket QR code, which is generated
  fresh on every load. Text, layout and fonts are unchanged.
- The organizer login page no longer references a Plus Jakarta Sans file.

## 9. Phases 1-5 record

Approved by the owner 2026-12-08 to run phases 1-5 without a stop between phases, as one PR
kept open for a consolidated review before merge or deploy. Phase 6 (the mobile apps) is not
started: no Android or iOS code or build changed.

**Phase 1: reflow.** Breakpoints moved from px to em (the values in section 6), so a reader's
200% text gets the layout meant for a window half as wide instead of an overflowing desktop
one. Script that reads the window width does the same through `layoutWidth()`. Admin page
titles moved to Bricolage, and Plus Jakarta Sans and `font-display` were deleted. The
wordmark is sized in px (a logotype is not body text); its product label still scales.
`responsive-reflow.spec.ts` joined e2e.

**Phase 2: shared components.** Buttons take a minimum height and wrap instead of a fixed
height that clipped a long or enlarged label. Card and page headers wrap their actions under
the title. Stat figures are Inter with tabular numbers (`text-brand-figure`). The phone layout
of every web-kit table (one card per row) is container-aware: label beside value when the
card has room, label above value when it does not. Count badges are 12px on a 20px disc.

**Phase 3: storefront.** The Indian-script fallback is in every text stack. Badges, the
header count and the wallet card reach the 12px floor. The bottom navigation is
container-aware: a tab shows its word when it has room and keeps the word as its accessible
name when it does not. Page rails and the header use the fluid gutter. The movie poster column
is capped at a share of the width, since a picture should not grow with the text size.

**Phase 4: consoles, and the old scales retired.** Every hand-written size in the three apps
and web-kit moved to the brand scale (278 sites, 33 of them under 12px), then the scale became
Tailwind's whole `fontSize`, so `text-sm`, `text-lg` and the old console names generate
nothing. Uppercase labels are `text-brand-eyebrow`; tracking is `tracking-caps` /
`tracking-caps-wide`. The ratchet baseline is now empty, and a new `defaultScale` metric keeps
Tailwind's default names out. Single-column grids that change column count at a breakpoint
start from `grid-cols-1` (a shrinkable column) so one long word cannot widen the page, and the
body breaks a word only when it cannot fit any line (`overflow-wrap: break-word`).

**Phase 5: seat maps.** Stage seats are at least 28px. A seat number shows only when it would
render at 12px or more; otherwise the seat's accessible name and the seat list carry it.
Organizer seat-map labels use `text-brand-label`, and the legend glyph is 24px.

**Validation (local, 2026-12-08).** Both sides were shot from the same restored database
(long, Hindi, Telugu and French titles; real posters): main and this branch, 31 screens across
the three apps, Chromium at 320, 390, 768, 1280, 1920 and 3840px, Firefox and WebKit at 390 and
1280px, and Firefox at 390 and 1280px with a 32px default font (496 loads each).

| Measure                                      | main      | this branch |
| -------------------------------------------- | --------- | ----------- |
| Screen views where the page scrolls sideways | 51 of 372 | 0           |
| Visible text under 12px (instances)          | 2,222     | 0           |
| Text clipped without an ellipsis             | 0         | 0           |

Normal-size screenshots of the storefront differ from main by under 0.5% of pixels at 320, 390,
1280 and 3840px (the 12px badge floor and the fluid gutter); 768px differs by 3-5% for the same
two reasons. The consoles change visibly (5-15%): that is the type-scale migration.
`responsive-reflow.spec.ts`, `shell-header-overlap.spec.ts` and the 72-route accessibility
sweep pass against this build; unit tests pass in all five packages.

**Merged and on QA.** #741 merged as 927e9826 on 2026-12-08 after green CI; the follow-ups
#742 (7913c945) and #743 came out of the QA checks below. Only customer-web, organizer-web and
admin-web were deployed, to QA only; the api and worker had no change. (Released to production
later the same day with #744-#745: section 11.)

## 10. QA validation record (2026-12-08)

Measured on the deployed QA build (customer-web-qa, organizer-web-qa, admin-web-qa), signed in
as the QA customer, organizer owner and admin (with MFA), with QA's real data: multi-session
events, French and Indian content, live payouts and 1,200 bookings.

**Viewport sweep.** 26 routes across the three apps; Chromium at 360, 390, 768, 1024, 1280,
1440, 1920, 2560 and 3840px; Firefox and WebKit at 390 and 1280px; Firefox at 390 and 1280px
with text at 200% (390 page loads per run).

| Measure                             | QA before #741 | #741 (927e9826) | #742 (7913c945) |
| ----------------------------------- | -------------- | --------------- | --------------- |
| Page loads that scroll sideways     | 42 of 390      | 6 of 390        | 0 of 390        |
| Visible text under 12px (instances) | 3,482          | 0               | 0               |
| Text clipped without an ellipsis    | 0              | 0               | 0               |
| Page loads that failed or bounced   | 0              | 0               | 0               |

The 6 left after #741 were all at 390px with 200% text, on content the local data did not have:
a `<fieldset>` keeping its min-content width, prices held beside long names, an admin action
row and the shared pagination, and bare `1fr` tracks. #742 fixed them at the root and added the
`1fr` rule to `check-responsive.mjs`.

**Real phone.** A moto g31 (Android, Chrome 158, 411px wide), driven over USB with Chrome's
remote debugging, 17 screens across the three apps:

| Measure                                   | before #741 | after #742 |
| ----------------------------------------- | ----------- | ---------- |
| Screens that scroll sideways, normal text | 0 of 17     | 0 of 17    |
| Screens that scroll sideways, 200% text   | 11 of 17    | 0 of 17    |
| Visible text under 12px                   | 234         | 0          |

Android's system font size does not change page text in Chrome (Chrome has its own Text scaling
setting), so 200% was set through Chrome's default font size, the same setting desktop
browsers use. The phone's screenshots showed one defect the measurements could not: the
install banner set its words one letter per line at 200% text (nothing overflowed). #743 fixes
it and adds a squeezed-text check and 390px at 200% to `responsive-reflow.spec.ts`; a detector
run over 23 routes found no other case.

**Print.** The printed ticket (`PrintableTickets`, shared by the customer and organizer print
pages) was rendered from the customer print page to A4 PDF for a seated and a general-admission booking, before and after: the
same two pages, the same layout and QR codes, and the same sizes (title 20px, values 18 / 14px,
labels 10.7px, now set in points). The one deliberate change is the title in Bricolage.

**Fonts, scripts and money.** Inter and Bricolage load as web fonts in all three apps. Hindi,
Telugu and Tamil fall back to Noto Sans Devanagari / Telugu / Tamil on Android and Nirmala UI
on Windows (checked through Chrome's platform-font report). The rupee sign renders in Inter.
Money sizes are tabular by construction (`brand-figure`, `brand-figure-sm`, `brand-price`),
and money columns in tables right-align (`Column.numeric`, 41 columns), so amounts line up.

**Accessibility.** axe (WCAG 2.1 A and AA) on 17 QA screens at 390 and 1280px: 0 violations.

**Regression.** The QA smoke test passes (14 passed, 0 failed, 4 skipped that need tokens it
does not hold). The QA journey specs (`QA_VALIDATE=1`, 32 tests) gave 16 passed, 11 failed and
5 skipped; every failure is outside this work: QA data that moved (a city that now has an
event, a ticket capped at 2 per order, no paid session with an advertised offer), a selector
that names the mobile app's city dialog, admin specs that cannot pass QA's admin MFA, and API
responses (the api was not redeployed and has no change). They are recorded for the QA spec
owner; none touches layout.

**Release readiness (2026-12-08, #745).** New evidence only; the audits above were not
repeated.

- _Journey specs._ The 11 failures were all test-side. Three were the "API failures": the specs
  signed in with the local seed password, QA's was rotated, so the booking request had no
  session (no currency, `Unauthorized`). Four could not pass the admin's MFA; a helper now
  answers it with a TOTP code from `QA_ADMIN_TOTP_SECRET` (`qa-auth.ts`), nothing bypassed.
  Three followed QA data that moved (an Indian online event now lists in every Indian city,
  by design since 2026-11-05; a ticket capped at 2 per order; the advertised offer gone; the
  spec now publishes and retires its own). The rest named UI that changed on purpose (the city
  picker became a search; staff removal confirms; the Manage staff warning reworded with the
  self-grant block). Unpaid bookings left by earlier runs had also filled the customer's
  allowance of 3, so the specs now cancel what they open. Result: 27 passed, 0 failed, 5
  skipped (venue-map specs: QA's arena show no longer exists, tracker QA-DATA-1). The API was
  not changed.
- _Layout, on QA with #745 deployed_ (27 routes incl. the seat page, signed in):

  | Run                                     | Sideways scroll | Text < 12px | Squeezed text |
  | --------------------------------------- | --------------- | ----------- | ------------- |
  | Chromium 320px (= 1280px at 400% zoom)  | 0 of 27         | 0           | 0             |
  | WebKit iPad portrait 768px, Pro 1024px  | 0 of 54         | 0           | 0             |
  | WebKit iPad landscape 1180px            | 0 of 27         | 0           | 0             |
  | Chromium tablet 820px                   | 0 of 27         | 0           | 0             |
  | Firefox tablet 768px at 200% text       | 0 of 27         | 0           | 0             |
  | Firefox phone 390px at 300% / 400% text | 25 / 26 of 27   | 0           | 234 / 552     |

  At 300% and 400% text every display title measured stayed at or above 1.125 x the reader's
  text (the floor works). The phone overflow there is the page header, whose logo and
  controls cannot fit 8em of width; it is beyond WCAG AA and not a regression (tracker
  UI-RESP-2).

- _Guardrails._ A planted file with a gridless base, `text-sm`, `text-[13px]`, `min-[700px]:`
  and `grid-cols-[1fr_auto]` failed both `check-responsive.mjs` (4 rules) and
  `check-design-tokens.mjs`; no CSS file sets a px font size or a px media query. Both run in
  CI on every PR, but GitHub does not enforce required checks on this private repo's plan
  (tracker GOV-1).

**Not done, and known limits.**

- iPhone / iOS Safari and an iPad have not been used on real hardware (WebKit emulation
  only), and Chrome's own Text scaling slider on Android has not been tried by hand; launch
  tracker item UI-RESP-1 holds the checklist.
- A display word wider than its column at 200% text is first shrunk to the column (`11cqi`);
  only a word longer than about 15 letters would still break inside itself. Above about 250%
  text the reader's size wins over the fit, and a long word wraps.
- On a phone at 300% text and above the header does not fit (UI-RESP-2).
- Phase 6 (Android and iOS apps) is not started; no mobile code or build changed.

## 11. Production release (2026-12-08)

Owner approved after the real-device check (UI-RESP-1) passed. Release commit `0dc5946c` (#740
to #745), identical to the PR head CI verified. Only the three web apps were deployed; the api
and worker stay on `53af86a6` (no change since), and no database, variable or mobile change.

| Service       | PROD deployment | Commit   | Rollback target (deployment, commit) |
| ------------- | --------------- | -------- | ------------------------------------ |
| organizer-web | 033bfd40        | 0dc5946c | 628862d8, 53af86a6                   |
| admin-web     | 207e241d        | 0dc5946c | 26f650a2, 53af86a6                   |
| customer-web  | 0b38bb67        | 0dc5946c | de85d7ee, 632a9c4c                   |

Verified on production, read-only and signed out: `verify-deployed.mjs` behaviour probes pass;
the new CSS (`max(11cqi,1.125rem)`) is served by all three; 108 page loads over 12 public pages
(storefront, French, event pages, pricing, sign-in pages of all three apps) at Chromium 320,
390, 768, 1280 and 1920px, WebKit 390 and 1024px, and Firefox at 200% text: 0 sideways scroll,
0 text under 12px, 0 squeezed text, 0 script errors, 0 failed responses; Inter and Bricolage
Grotesque load on every page; choosing a ticket on a paid event shows the full price breakdown
(no booking created). Deployment logs show no new errors (OPS-3 lines predate this release).

The initiative is closed. Open follow-ups: UI-RESP-2, DISC-1, QA-DATA-1, GOV-1 (launch tracker).
