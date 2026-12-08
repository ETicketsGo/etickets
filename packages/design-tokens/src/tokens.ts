/**
 * Semantic design tokens for ETicketsGo.
 *
 * Values are HSL channel triplets ("H S% L%") so they can be composed with
 * Tailwind's alpha syntax, e.g. hsl(var(--background-canvas) / 0.5).
 * Consumers reference the CSS variables (see tokens.css). This file is the
 * canonical definition and is used to generate the Tailwind color map.
 */

export const semanticColors = {
  background: {
    canvas: '--background-canvas',
    surface: '--background-surface',
    subtle: '--background-subtle',
  },
  text: {
    primary: '--text-primary',
    secondary: '--text-secondary',
    muted: '--text-muted',
  },
  border: {
    default: '--border-default',
  },
  action: {
    primary: '--action-primary',
    'primary-foreground': '--action-primary-foreground',
    secondary: '--action-secondary',
    'secondary-foreground': '--action-secondary-foreground',
    danger: '--action-danger',
    'danger-foreground': '--action-danger-foreground',
  },
  status: {
    success: '--status-success',
    warning: '--status-warning',
    error: '--status-error',
    info: '--status-info',
  },
} as const;

export const spacing = {
  base: 4,
  scale: [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32],
} as const;

/**
 * Radius scale, as the CSS variables in tokens.css with the storefront value as fallback.
 *
 * Variables rather than fixed rems so the consoles can be tighter than the storefront without
 * a second preset: the storefront gets buttons 14px, cards 20px, dialogs 24px; a console
 * (`data-console`) gets 10 / 14 / 16, the reference's proportions. The fallback is what the
 * storefront always rendered, so an app that never loads tokens.css is unchanged too.
 */
export const radius = {
  sm: 'var(--radius-sm, 0.5rem)',
  md: 'var(--radius-md, 0.875rem)',
  lg: 'var(--radius-lg, 1.25rem)',
  xl: 'var(--radius-xl, 1.5rem)',
  full: '9999px',
} as const;

/**
 * @deprecated The LEGACY type scale. New code uses `brandTypeScale` (`text-brand-*`), the one
 * scale for every surface (docs/design/RESPONSIVE-FOUNDATION.md). This scale stays defined, and
 * renders exactly as before, until no screen uses it: the consoles still do in about a thousand
 * places, and typography-guard.test.ts stops that number growing while they move across. It is
 * also fluid over a different range (360-640px) from the brand scale (390-1280px), which is part
 * of why a console heading and a storefront heading never quite agree.
 *
 * Type scale — Inter. Large and comfortable on a desktop, and sized for the screen on a phone.
 *
 * ── WHY THE HEADINGS ARE FLUID AND THE READING SIZES ARE NOT ───────────────────────
 * Every size here used to be one fixed number, so a page heading was 32px on a 1280px desktop
 * and 32px on a 411px phone. A heading that takes a third of the width of the screen it is on
 * is not emphasis, it is an obstacle - measured on the installed app, "Browse events" alone
 * pushed the first result most of a screen down.
 *
 * Each display size is now `clamp(min, a·rem + b·vw, max)`, and the middle term is tuned so it
 * reaches `max` at EXACTLY 640px. At and above the `sm` breakpoint the computed value is the
 * same number it has always been, so every desktop and tablet rendering is unchanged to the
 * pixel; below it the heading scales down with the viewport.
 *
 * `body`, `caption` and `button` are deliberately fixed. They are what somebody READS, 16px is
 * already the floor for comfortable reading, and shrinking running text on a small screen is
 * how a phone ends up needing a pinch-zoom. The complaint was never that the text was too big -
 * it was that the headings were.
 *
 * The preferred term keeps a `rem` component rather than being pure `vw`, so the scale still
 * responds to the reader's own font-size setting (WCAG 1.4.4).
 */
type FontSizeValue = [string, { lineHeight?: string; letterSpacing?: string; fontWeight?: string }];
export const typeScale: Record<string, FontSizeValue> = {
  // 30px at 360px wide → 48px from 640px up (was a flat 48px).
  hero: [
    'clamp(1.875rem, 0.4286rem + 6.4286vw, 3rem)',
    { lineHeight: '1.05', letterSpacing: '-0.02em', fontWeight: '700' },
  ],
  // 27px → 40px.
  h1: [
    'clamp(1.6875rem, 0.6429rem + 4.6429vw, 2.5rem)',
    { lineHeight: '1.1', letterSpacing: '-0.02em', fontWeight: '700' },
  ],
  // 23px → 32px. This is the one page headings use, and the one that was reported.
  h2: [
    'clamp(1.4375rem, 0.7143rem + 3.2143vw, 2rem)',
    { lineHeight: '1.15', letterSpacing: '-0.015em', fontWeight: '650' },
  ],
  // 19px → 24px.
  h3: [
    'clamp(1.1875rem, 0.7857rem + 1.7857vw, 1.5rem)',
    { lineHeight: '1.25', letterSpacing: '-0.01em', fontWeight: '600' },
  ],
  // 17px → 20px.
  title: [
    'clamp(1.0625rem, 0.8214rem + 1.0714vw, 1.25rem)',
    { lineHeight: '1.35', letterSpacing: '-0.005em', fontWeight: '600' },
  ],
  body: ['1rem', { lineHeight: '1.6' }],
  caption: ['0.8125rem', { lineHeight: '1.45' }],
  button: ['0.9375rem', { lineHeight: '1', letterSpacing: '0.005em', fontWeight: '600' }],

  /*
    ── THE CONSOLE SCALE: 30 / 24 / 20 / 16 / 14 / 13 / 12 ───────────────────────────
    DESIGN-DIRECTION's scale for the organizer and admin consoles. 20, 16 and 13 are `title`,
    `body` and `caption` above; these are the four it adds. `display` and `headline` are set in
    the display face (`font-display`) by the components that use them: Bricolage Grotesque in the
    organizer console (console-bridge.css), Plus Jakarta Sans in admin until phase 1 moves it.
    A size here does not choose a face, so a page that wants Inter at 24px can still have it.
  */
  // Page titles and the big number in a stat card: 24px on a 360px phone, 30px from 640px.
  display: [
    'clamp(1.5rem, 1.0179rem + 2.1429vw, 1.875rem)',
    { lineHeight: '1.2', letterSpacing: '-0.02em', fontWeight: '700' },
  ],
  // A section or card heading that leads a page region: 20px -> 24px.
  headline: [
    'clamp(1.25rem, 0.9286rem + 1.4286vw, 1.5rem)',
    { lineHeight: '1.3', letterSpacing: '-0.01em', fontWeight: '650' },
  ],
  // Dense interface text: nav items, table cells, menu items, field text.
  ui: ['0.875rem', { lineHeight: '1.45' }],
  // Labels, pills, table headers and the sidebar's group headings.
  micro: ['0.75rem', { lineHeight: '1.35' }],
};

export const breakpoints = {
  sm: '640px',
  md: '768px',
  lg: '1024px',
  xl: '1280px',
  '2xl': '1536px',
} as const;

export const fontFamily = {
  sans: [
    'Inter',
    'system-ui',
    '-apple-system',
    'Segoe UI',
    'Roboto',
    'Helvetica Neue',
    'Arial',
    'sans-serif',
  ],
} as const;

/** A font list as one CSS value: family names with a space are quoted, keywords and var() are not. */
function cssFontList(list: readonly string[]): string {
  return list.map((f) => (/\s/.test(f) && !f.startsWith('var(') ? `'${f}'` : f)).join(', ');
}

/**
 * ── THE TEXT STACK, WRITTEN ONCE ───────────────────────────────────────────────────
 * The body face of all three web apps, as one CSS value. tokens.css declares it as
 * `--font-stack-text` (token-foundation.test.ts holds the two copies together) and each app's
 * globals.css sets `body { font-family: var(--font-stack-text) }`, so there is no second list.
 *
 * `var(--font-inter, Inter)` rather than a bare `var(--font-inter)`: when a page renders outside
 * the layout that sets the variable (a root 404), an unset variable would make the whole
 * declaration invalid and drop the page to the browser's serif. With the fallback it names Inter.
 */
export const fontStackText = cssFontList(['var(--font-inter, Inter)', ...fontFamily.sans]);

/**
 * Fallback faces for Indian scripts, in the order a device is likely to have them: Android and
 * ChromeOS ship Noto, Windows ships Nirmala UI, Apple ships Kohinoor and the Sangam family.
 * None of the brand faces draws Devanagari, Telugu, Tamil, Kannada, Malayalam, Bengali or
 * Gujarati; today a title in one of them falls through to whatever the browser picks.
 *
 * Defined here, NOT yet applied: adding it to `fontStackText` changes how any Indian-script
 * text renders, which is a visible change and belongs to a reviewed phase with screenshots
 * (docs/design/RESPONSIVE-FOUNDATION.md, phase 3).
 */
export const indicFontFallback = [
  'Noto Sans Devanagari',
  'Noto Sans Telugu',
  'Noto Sans Tamil',
  'Noto Sans Kannada',
  'Noto Sans Malayalam',
  'Noto Sans Bengali',
  'Noto Sans Gujarati',
  'Nirmala UI',
  'Kohinoor Devanagari',
  'Devanagari Sangam MN',
  'Telugu Sangam MN',
  'Tamil Sangam MN',
] as const;

/**
 * ── THE FLUID RANGE ────────────────────────────────────────────────────────────────
 * Every fluid brand size is at its minimum at 390px (the common phone width) and at its
 * maximum at 1280px, and is fixed outside that range: narrower than a phone it does not
 * shrink further, wider than a laptop it does not keep growing. The preferred term keeps a
 * rem component so the size still follows the reader's own font-size setting (WCAG 1.4.4).
 *
 * `fluidSize(16, 24)` is the one way to write a new fluid size. The brand sizes below were
 * written by hand before it existed; token-foundation.test.ts holds them to the same range.
 */
export const FLUID_MIN_VIEWPORT_PX = 390;
export const FLUID_MAX_VIEWPORT_PX = 1280;

export function fluidSize(
  minPx: number,
  maxPx: number,
  minViewportPx: number = FLUID_MIN_VIEWPORT_PX,
  maxViewportPx: number = FLUID_MAX_VIEWPORT_PX,
): string {
  const slope = (maxPx - minPx) / (maxViewportPx - minViewportPx);
  const interceptRem = (minPx - slope * minViewportPx) / 16;
  const round = (n: number) => Number(n.toFixed(4));
  return `clamp(${round(minPx / 16)}rem, ${round(interceptRem)}rem + ${round(slope * 100)}vw, ${round(maxPx / 16)}rem)`;
}

/**
 * ── LAYOUT: GUTTERS AND SECTION RHYTHM ─────────────────────────────────────────────
 * The space around and between page regions, fluid over the same range as the headings.
 * tokens.css declares them as `--space-gutter` and `--space-section`; Tailwind exposes them as
 * `px-gutter`, `py-section` and so on. Spacing inside a component stays on the 4px scale.
 *
 * - gutter: a page's side padding. On the storefront 16px on a phone, 40px from 1280px: the
 *   `px-4 sm:px-6 lg:px-10` the shells write today, without the jump at each breakpoint. In a
 *   console (`data-console`) 16px -> 32px, as DESIGN-SYSTEM.md section 3 sets it. tokens.css
 *   switches between the two, the same way it switches the radii.
 * - section: the vertical space between storefront sections. 32px, growing to 64px.
 */
export const layoutSpace = {
  gutter: fluidSize(16, 40),
  gutterConsole: fluidSize(16, 32),
  section: fluidSize(32, 64),
} as const;

/**
 * Container sizes for container queries: `@container` on a parent, then `@md:grid-cols-2` on a
 * child. The same names and values as Tailwind 4's built-in container variants, so a later move
 * to Tailwind 4 keeps every class. A component that can sit in a sidebar, a dashboard panel or a
 * dialog responds to the width it is GIVEN, not to the width of the window.
 */
export const containerSizes = {
  '3xs': '16rem',
  '2xs': '18rem',
  xs: '20rem',
  sm: '24rem',
  md: '28rem',
  lg: '32rem',
  xl: '36rem',
  '2xl': '42rem',
  '3xl': '48rem',
  '4xl': '56rem',
  '5xl': '64rem',
  '6xl': '72rem',
  '7xl': '80rem',
} as const;

/**
 * Accent palettes an organizer can choose for their workspace.
 *
 * The key is written to `[data-accent]` on the document element and matched by `themes.css`.
 * `null` is the console teal defined in `tokens.css` (the `data-console` block) - an
 * organization that has chosen nothing carries no attribute and gets the console default.
 * 'default' is labelled ink because that is what the organizer desk renders when nothing is
 * chosen (console-bridge.css maps the action colour to the brand ink); the picker exists only
 * there. The storefront keeps its blue whatever is chosen here.
 *
 * A theme changes the ACCENT FAMILY only: the primary action colour, its hover, the tint
 * behind pills, the focus ring and the informational pair. Surfaces, body text and the
 * success/warning/error semantics are fixed in every theme, which is what keeps the number
 * of colour pairs to verify finite — and every one of them is verified, per theme, by
 * `token-contrast.test.ts`.
 */
export const ACCENT_THEMES = [
  { key: 'default', label: 'ETicketsGo ink', swatch: '#1A1714' },
  { key: 'violet', label: 'Violet', swatch: '#7A4EE0' },
  { key: 'emerald', label: 'Emerald', swatch: '#127A5C' },
  { key: 'amber', label: 'Amber', swatch: '#A35B0A' },
  { key: 'rose', label: 'Rose', swatch: '#CF2352' },
  { key: 'slate', label: 'Slate', swatch: '#5A6B84' },
] as const;

export type AccentTheme = (typeof ACCENT_THEMES)[number]['key'];

/** Whether a stored value still names a palette this build ships. */
export function isAccentTheme(value: string | null | undefined): value is AccentTheme {
  return !!value && ACCENT_THEMES.some((t) => t.key === value);
}

/**
 * ── THE BRAND LAYER'S TYPE SCALE ───────────────────────────────────────────────────
 * docs/design/DESIGN-SYSTEM.md. Two faces with one job each: Bricolage Grotesque
 * (`font-brand-display`) for headlines, event titles and a console page title; Inter
 * (`font-brand-text`) for everything a person reads, every label and every number.
 *
 * Named `brand-*` so none of it collides with the scale above, which every existing screen
 * still uses. Headlines are fluid like the scale above (they reach their maximum at 1280px
 * rather than 640px, because a storefront hero is meant to grow on a desktop, and are at their
 * minimum at 390px, the common phone width); reading sizes are fixed. Weights are part of
 * each size so a slice cannot drift into a 500 headline.
 */
export const brandTypeScale: Record<string, FontSizeValue> = {
  // Storefront hero line, display face: 40px on a phone, 80px from 1280px.
  'brand-hero': [
    'clamp(2.5rem, 1.4rem + 4.5vw, 5rem)',
    { lineHeight: '0.98', letterSpacing: '-0.03em', fontWeight: '800' },
  ],
  // An event or film title on its own page: 32px -> 56px.
  'brand-d1': [
    'clamp(2rem, 1.34rem + 2.7vw, 3.5rem)',
    { lineHeight: '1.02', letterSpacing: '-0.025em', fontWeight: '700' },
  ],
  // A section heading on the storefront ("This weekend in Mumbai"): 24px -> 36px.
  'brand-d2': [
    'clamp(1.5rem, 1.17rem + 1.35vw, 2.25rem)',
    { lineHeight: '1.1', letterSpacing: '-0.02em', fontWeight: '700' },
  ],
  // A featured card title, a dialog title: 20px -> 24px.
  'brand-d3': [
    'clamp(1.25rem, 1.14rem + 0.45vw, 1.5rem)',
    { lineHeight: '1.2', letterSpacing: '-0.01em', fontWeight: '700' },
  ],
  // An ordinary event card title, display face at its small optical size.
  'brand-card': ['1.0625rem', { lineHeight: '1.3', letterSpacing: '-0.005em', fontWeight: '650' }],
  // A console page title, display face, deliberately modest: 24px -> 28px.
  'brand-page': [
    'clamp(1.5rem, 1.39rem + 0.45vw, 1.75rem)',
    { lineHeight: '1.15', letterSpacing: '-0.015em', fontWeight: '650' },
  ],
  // Text face from here down.
  'brand-lead': ['1.125rem', { lineHeight: '1.55' }],
  'brand-body': ['1rem', { lineHeight: '1.6' }],
  // A page's one-line description under its title, a form field's text, a button's label.
  // 15px, between ui and body: what the consoles wrote by hand as `text-[0.9375rem]`.
  'brand-control': ['0.9375rem', { lineHeight: '1.4' }],
  // A price on a card or a ticket row, the number somebody is deciding on. Always with
  // `tabular-nums` so prices in a column line up; a total that IS the content is a figure.
  'brand-price': ['0.9375rem', { lineHeight: '1.3', fontWeight: '600' }],
  'brand-ui': ['0.875rem', { lineHeight: '1.45' }],
  'brand-meta': ['0.8125rem', { lineHeight: '1.4', letterSpacing: '0.005em' }],
  // A badge's word or a count: a content rating, a language, the number on a bell. The floor
  // for any text, and only ever a word or two: a sentence is never this small.
  'brand-badge': ['0.75rem', { lineHeight: '1', letterSpacing: '0.02em', fontWeight: '600' }],
  // Section labels and table headers. Set with `uppercase`; never smaller than 12px.
  'brand-eyebrow': ['0.75rem', { lineHeight: '1.2', letterSpacing: '0.08em', fontWeight: '600' }],
  // Money and counts that ARE the content: a stat, a balance, a total. Always `tabular-nums`.
  'brand-figure': [
    'clamp(1.75rem, 1.53rem + 0.9vw, 2.25rem)',
    { lineHeight: '1.1', letterSpacing: '-0.02em', fontWeight: '600' },
  ],
  'brand-figure-sm': [
    '1.25rem',
    { lineHeight: '1.2', letterSpacing: '-0.01em', fontWeight: '600' },
  ],
};

/** The display face's stack: the self-hosted family, its metric-matched fallback, then system. */
export const brandFontFamily = {
  display: ['var(--font-brand-display)', 'Bricolage Grotesque Fallback', ...fontFamily.sans],
  text: ['var(--font-inter)', ...fontFamily.sans],
} as const;

/**
 * The owner's "Luxury Editorial" palette (colour refresh, 2026-10), by the owner's own names.
 * The same values are the `--etg-*` CSS variables in brand.css, and the storefront's `--brand-*`
 * tokens are set from them; token-contrast.test.ts holds all three copies together. Exposed to
 * Tailwind as `etg-*` (`bg-etg-bg`, `text-etg-gold-text`) for code that wants the owner's names.
 *
 * `gold` is decoration only: never text on `bg` or `surface` (2.5:1). Use `gold-text`.
 */
export const etgPalette = {
  bg: '#F6F2EA',
  surface: '#FFFFFF',
  ink: '#16130F',
  'on-ink': '#F6F2EA',
  muted: '#6A6359',
  'body-soft': '#3D3830',
  rule: '#DDD5C7',
  'rule-strong': '#C9BFAE',
  gold: '#B8955A',
  'gold-text': '#84652F',
  'gold-on-ink': '#E3CFA5',
  success: '#2F5E45',
  'success-dot': '#3F7A5A',
  warning: '#84652F',
  'neutral-status': '#6A6359',
  'image-fallback': '#2A221A',
} as const;
