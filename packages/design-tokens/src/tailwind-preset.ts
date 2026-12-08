import type { Config } from 'tailwindcss';
import plugin from 'tailwindcss/plugin';
import {
  brandFontFamily,
  brandTypeScale,
  breakpoints,
  displayFit as displayFitCaps,
  displayFitFloor,
  containerSizes,
  etgPalette,
  fontFamily,
  printTypeScale,
  radius,
} from './tokens';

/** Wraps a CSS variable so Tailwind can apply alpha via <alpha-value>. */
const hsl = (v: string) => `hsl(var(${v}) / <alpha-value>)`;

/**
 * ── CONTAINER QUERIES ────────────────────────────────────────────────────────────────
 * Tailwind 3 has no container queries of its own. This adds them with the class names Tailwind 4
 * builds in, so nothing is renamed when the repo moves:
 *
 *   <section class="@container">            container-type: inline-size
 *     <div class="grid @md:grid-cols-2">    two columns once THIS section is 28rem wide
 *
 *   <aside class="@container/rail">          a named container, for nesting
 *     <p class="@sm/rail:block">             answers to the rail, not the nearest container
 *
 * A component inside a sidebar, a dashboard panel or a dialog should answer to the width it is
 * given; a viewport breakpoint cannot know that a 1440px window holds a 320px panel. Only the
 * classes a page uses are generated, so defining these changes no existing stylesheet.
 */
export const containerQueries = plugin(
  ({ matchUtilities, matchVariant, theme }) => {
    matchUtilities(
      {
        '@container': (value, { modifier }) => ({
          'container-type': value,
          ...(modifier ? { 'container-name': modifier } : {}),
        }),
      },
      { values: { DEFAULT: 'inline-size', normal: 'normal' }, modifiers: 'any' },
    );
    const sizes = (theme('containers') ?? {}) as Record<string, string>;
    matchVariant(
      '@',
      (value = '', { modifier }) =>
        `@container ${modifier ? `${modifier} ` : ''}(min-width: ${value})`,
      {
        values: sizes,
        sort: (a, z) => parseFloat(a.value) - parseFloat(z.value),
      },
    );
  },
  { theme: { containers: { ...containerSizes } } },
);

/**
 * Shared Tailwind preset consumed by every frontend app. Colors, radii, shadows
 * and type scale all map to the semantic tokens in tokens.css so the three apps
 * render as one premium product.
 */
/** The display sizes, capped to their container (tokens.ts, `displayFit`). */
export const displayFit = plugin(({ addUtilities }) => {
  const fit: Record<string, Record<string, string>> = {};
  for (const [name, cap] of Object.entries(displayFitCaps)) {
    fit[`.text-${name}`] = {
      fontSize: `min(${brandTypeScale[name][0]}, max(${cap}, ${displayFitFloor}))`,
    };
  }
  addUtilities({ '@supports (font-size: 1cqi)': fit });
});

/** The money and count sizes use tabular figures, so amounts line up in a column without each
    screen remembering `tabular-nums` (a font size cannot carry font-variant-numeric). */
export const tabularFigures = plugin(({ addUtilities }) => {
  const rules: Record<string, Record<string, string>> = {};
  for (const name of ['brand-price', 'brand-figure', 'brand-figure-sm'])
    rules[`.text-${name}`] = { fontVariantNumeric: 'tabular-nums' };
  addUtilities(rules);
});

const preset: Partial<Config> = {
  darkMode: 'class',
  theme: {
    // In em so a larger default text size moves the layout too (tokens.ts, `breakpoints`).
    screens: { ...breakpoints },
    /*
      The one type scale (`text-brand-hero` ... `text-brand-figure-sm`; tokens.ts), and only it:
      set here rather than under `extend`, so Tailwind's own sizes (`text-sm` ...) no longer
      exist. The console scale (`text-caption`, `text-h2` ...) and Tailwind's were both retired
      on 2026-12-08; typography-guard.test.ts keeps them at zero.
    */
    fontSize: { ...brandTypeScale, ...printTypeScale },
    extend: {
      fontFamily: {
        sans: ['var(--font-inter)', ...fontFamily.sans],
        /*
          The brand layer's two faces (docs/design/DESIGN-SYSTEM.md). `font-brand-display`
          resolves where an ancestor carries `brandDisplay.variable` (web-kit/fonts/brand-display);
          anywhere else it falls back to the metric-matched face, then the system sans.
        */
        'brand-display': [...brandFontFamily.display],
        'brand-text': [...brandFontFamily.text],
      },
      maxWidth: {
        /*
          ── THE PAGE SHELL ────────────────────────────────────────────────────────────
          One width, named once, so the header, the content and the footer cannot disagree
          about where the page edge is. They did: content and header sat at 72rem while the
          marketing footer sat at 80rem, and the footer's edges visibly missed the columns
          above them.

          90rem (1440px) rather than the old 72rem (1152px). At 1152 a card grid on a
          1920-wide display left 384px of empty gutter on each side — enough that the page
          read as though something had failed to load rather than as a deliberate margin.
          1440 keeps a comfortable margin at 1920 and changes nothing below 1440, which is
          most laptops.

          This is the shell, NOT a reading width. Prose still constrains itself further —
          65 characters is a line length, and it does not get longer because a monitor did.
        */
        shell: '90rem',
        /** Long-form reading: articles, policies, a paragraph of explanation. */
        prose: '42rem',
        /** A console form's main column (DESIGN-DIRECTION: 640-720px). */
        form: '45rem',
        /** The brand console's content column beside its sidebar (DESIGN-SYSTEM.md). */
        'brand-console': '80rem',
      },
      /*
        Letter spacing and line height beyond what each size carries, named so no screen writes
        its own: `caps` for an uppercase button or label set outside `text-brand-eyebrow`,
        `caps-wide` for the pass and wallet's engraved capitals, `display` for a multi-line
        display-face title clamped to a few lines (poster fallback art).
      */
      letterSpacing: { caps: '0.08em', 'caps-wide': '0.16em' },
      lineHeight: { display: '1.05' },
      spacing: {
        /*
          The console frame, named once so the sidebar, the rail, the top bar and anything
          that has to line up with them agree. The page gutter is 24px (`6`) on a desktop.
        */
        'shell-sidebar': '17rem',
        'shell-rail': '4.5rem',
        'shell-topbar': '4rem',
        /*
          The fluid page gutter and section rhythm (tokens.ts `layoutSpace`, tokens.css):
          `px-gutter` is 16px on a phone and 40px from 1280px on the storefront (32px in a
          console), without a jump at a breakpoint.
        */
        gutter: 'var(--space-gutter)',
        section: 'var(--space-section)',
      },
      colors: {
        background: {
          canvas: hsl('--background-canvas'),
          surface: hsl('--background-surface'),
          subtle: hsl('--background-subtle'),
          elevated: hsl('--background-elevated'),
        },
        text: {
          primary: hsl('--text-primary'),
          secondary: hsl('--text-secondary'),
          muted: hsl('--text-muted'),
        },
        border: {
          DEFAULT: hsl('--border-default'),
          strong: hsl('--border-strong'),
          /*
            The boundary of a form control, which WCAG 1.4.11 requires to be visible at 3:1.
            `border-DEFAULT` is decoration and is deliberately far fainter — use this one on
            anything a person is meant to click or type into.
          */
          input: hsl('--border-input'),
        },
        action: {
          primary: hsl('--action-primary'),
          'primary-hover': hsl('--action-primary-hover'),
          'primary-foreground': hsl('--action-primary-foreground'),
          secondary: hsl('--action-secondary'),
          'secondary-foreground': hsl('--action-secondary-foreground'),
          danger: hsl('--action-danger'),
          'danger-foreground': hsl('--action-danger-foreground'),
        },
        status: {
          success: hsl('--status-success'),
          warning: hsl('--status-warning'),
          error: hsl('--status-error'),
          info: hsl('--status-info'),
        },
        /*
          Solid backgrounds for the badge/pill/eyebrow family — `bg-tint-warning`, never
          `bg-status-warning/15`. A wash takes its contrast from whatever is behind it, so
          the same badge passed AA on a card and failed on a tinted section. See tokens.css.
        */
        tint: {
          primary: hsl('--tint-primary'),
          success: hsl('--tint-success'),
          warning: hsl('--tint-warning'),
          error: hsl('--tint-error'),
          info: hsl('--tint-info'),
          marquee: hsl('--tint-marquee'),
        },
        /*
          The warm second accent: today, on sale now, live check-in. Text and icons use
          `marquee`; `marquee-fill` is a decorative stripe next to the words. Never a warning.
        */
        marquee: {
          DEFAULT: hsl('--marquee'),
          fill: hsl('--marquee-fill'),
        },
        /*
          The console sidebar's own palette: `bg-nav`, `text-nav-foreground`, `text-nav-muted`
          for group headings, `bg-nav-active` + `text-nav-active-foreground` for the current
          page, `bg-nav-accent` for its bar. Only ever on the navy - see tokens.css.
        */
        nav: {
          DEFAULT: hsl('--nav-background'),
          foreground: hsl('--nav-foreground'),
          muted: hsl('--nav-muted'),
          hover: hsl('--nav-hover'),
          active: hsl('--nav-active'),
          'active-foreground': hsl('--nav-active-foreground'),
          accent: hsl('--nav-accent'),
          border: hsl('--nav-border'),
        },
        /*
          Pastel icon tiles: `bg-tile-blue text-tile-blue-foreground`. For the icon of a stat
          card or a quick action, never for body text.
        */
        tile: {
          blue: hsl('--tile-blue'),
          'blue-foreground': hsl('--tile-blue-foreground'),
          purple: hsl('--tile-purple'),
          'purple-foreground': hsl('--tile-purple-foreground'),
          amber: hsl('--tile-amber'),
          'amber-foreground': hsl('--tile-amber-foreground'),
          teal: hsl('--tile-teal'),
          'teal-foreground': hsl('--tile-teal-foreground'),
          rose: hsl('--tile-rose'),
          'rose-foreground': hsl('--tile-rose-foreground'),
        },
        ring: hsl('--ring'),
        /*
          ── THE BRAND LAYER ──────────────────────────────────────────────────────────
          brand.css. These resolve only inside an element with `data-brand`; a page that has
          not opted in has none of the variables, so nothing it renders can change. Ink is
          text, marigold is a fill that always carries `text-brand-on-marigold`, and the four
          status pairs are `text-brand-<s>` on `bg-brand-<s>-tint`. See DESIGN-SYSTEM.md
          for what each may NOT be used for.
        */
        brand: {
          canvas: hsl('--brand-canvas'),
          surface: hsl('--brand-surface'),
          sunken: hsl('--brand-sunken'),
          ink: hsl('--brand-ink'),
          'ink-2': hsl('--brand-ink-2'),
          'ink-3': hsl('--brand-ink-3'),
          line: hsl('--brand-line'),
          'line-strong': hsl('--brand-line-strong'),
          field: hsl('--brand-field'),
          action: hsl('--brand-action'),
          'action-hover': hsl('--brand-action-hover'),
          'on-action': hsl('--brand-on-action'),
          marigold: hsl('--brand-marigold'),
          'marigold-hover': hsl('--brand-marigold-hover'),
          'on-marigold': hsl('--brand-on-marigold'),
          // Gold words: #84652F on paper, the light gold on a stage. Never the decorative gold.
          'gold-text': hsl('--brand-gold-text'),
          positive: hsl('--brand-positive'),
          'positive-tint': hsl('--brand-positive-tint'),
          caution: hsl('--brand-caution'),
          'caution-tint': hsl('--brand-caution-tint'),
          critical: hsl('--brand-critical'),
          'critical-tint': hsl('--brand-critical-tint'),
          info: hsl('--brand-info'),
          'info-tint': hsl('--brand-info-tint'),
          focus: hsl('--brand-focus'),
          scrim: hsl('--brand-scrim'),
          'success-dot': hsl('--brand-success-dot'),
          // Behind a picture while it loads, or where it is missing.
          'image-fallback': hsl('--brand-image-fallback'),
        },
        /*
          The owner's palette by the owner's names (tokens.ts `etgPalette`, brand.css `--etg-*`).
          Literal values, so they resolve on any page, with or without `data-brand`.
        */
        etg: { ...etgPalette },
      },
      borderRadius: {
        sm: radius.sm,
        DEFAULT: radius.md,
        md: radius.md,
        lg: radius.lg,
        xl: radius.lg,
        '2xl': radius.xl,
        full: radius.full,
        // Brand layer: controls and cards differ between the storefront and a console.
        'brand-control': 'var(--brand-radius-control, 0.625rem)',
        'brand-card': 'var(--brand-radius-card, 1rem)',
      },
      boxShadow: {
        xs: 'var(--shadow-xs)',
        sm: 'var(--shadow-sm)',
        DEFAULT: 'var(--shadow-sm)',
        md: 'var(--shadow-md)',
        lg: 'var(--shadow-lg)',
        none: 'none',
        // The brand layer's ONE elevation: menus, dialogs, the sticky booking bar. Cards are flat.
        'brand-overlay': 'var(--brand-shadow-overlay)',
      },
      ringColor: {
        DEFAULT: hsl('--ring'),
      },
      keyframes: {
        'fade-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(6px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'scale-in': {
          from: { opacity: '0', transform: 'scale(0.97)' },
          to: { opacity: '1', transform: 'scale(1)' },
        },
      },
      animation: {
        'fade-in': 'fade-in 200ms ease-out',
        'fade-up': 'fade-up 220ms cubic-bezier(0.16, 1, 0.3, 1)',
        'scale-in': 'scale-in 180ms cubic-bezier(0.16, 1, 0.3, 1)',
      },
      transitionTimingFunction: {
        premium: 'cubic-bezier(0.16, 1, 0.3, 1)',
      },
    },
  },
  plugins: [containerQueries, displayFit, tabularFigures],
};

export default preset;
