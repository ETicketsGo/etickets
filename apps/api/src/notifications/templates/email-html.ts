/**
 * The HTML an email is actually rendered as.
 *
 * ── WHY THIS IS NOT A TEMPLATE ENGINE ──────────────────────────────────────────────
 * Every message this platform sends is the same shape: a heading, a sentence or two, some
 * facts about a booking, one thing to click, and a footer saying why the mail arrived. That
 * is a function, not a template language, and writing it as one keeps the escaping in a
 * single place instead of at every interpolation point in twenty-six files.
 *
 * ── WHY IT LOOKS LIKE 2005 ─────────────────────────────────────────────────────────
 * Tables, inline styles, no external stylesheet and no remote images. Outlook renders with
 * Word, Gmail strips <style> in some contexts and re-writes classes, and a linked stylesheet
 * simply does not load. The layout therefore carries its styling on each element, and the
 * <style> block only adds progressive extras (dark mode, one mobile tweak) that no reader
 * depends on. There is deliberately NO logo image: a remote image is a tracking pixel by
 * another name, is blocked by default in most clients, and a wordmark in text always renders.
 *
 * ── WHAT IT REFUSES TO DO ──────────────────────────────────────────────────────────
 * Nothing that reaches this file is trusted. Every value is escaped, and a link is rendered
 * as a link only when it is an http(s) URL - a payload is assembled by whichever service is
 * sending, and `javascript:` in a mail under this platform's name is somebody else's
 * phishing campaign with our branding on it. See `link-safety.ts` for the origin check that
 * has already run by this point; this is the second lock on the same door.
 */

/*
  The palette, from the brand tokens the web apps use (packages/design-tokens/src/brand.css): an
  ivory page, a white card, ink type and gold only as an accent. The primary button is ink, as
  it is on the site. Every pair used for text clears WCAG AA (4.5:1) on the surface it sits on:
  ink 18:1, body 11:1, muted 5.9:1 on white and 5.3:1 on the ivory, link gold 5.6:1.
*/
const BRAND = '#16130F'; // the primary action is ink (--brand-action)
const INK = '#16130F';
const BODY_TEXT = '#3D3830';
const MUTED = '#6A6359';
const BORDER = '#DDD5C7';
const PAGE_BG = '#F6F2EA';
const CARD_BG = '#FFFFFF';
const PANEL_BG = '#FAF7F1';
const GOLD = '#B8955A';
const LINK = '#84652F';
const ON_ACTION = '#F6F2EA';
/** Monospace for references a person may copy into a search box. */
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

/**
 * The tones a notice can take. Colour is never the only signal: each notice also has a title
 * in words ("Action required", "For your information").
 */
export type EmailTone = 'info' | 'success' | 'caution' | 'critical';
const TONES: Record<EmailTone, { fg: string; bg: string; rule: string }> = {
  info: { fg: '#2A4F9D', bg: '#EEF2FA', rule: '#2A4F9D' },
  success: { fg: '#2F5E45', bg: '#ECF4EF', rule: '#2F5E45' },
  caution: { fg: '#6E5326', bg: '#F8F1E4', rule: GOLD },
  critical: { fg: '#B51D29', bg: '#FBEAEB', rule: '#B51D29' },
};

/**
 * The font, stated on every text element.
 *
 * Not a nicety: a mail client that is given no font-family renders the message in its
 * default serif, and the first render of this layout in a browser came out in Times. Web
 * fonts are not an option in email, so this is the usual native stack, ending in a generic
 * family so something sensible happens on a client that has none of them.
 */
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";

/**
 * The ETicketsGo wordmark, as the web apps draw it (packages/web-kit/src/wordmark.tsx): the name
 * in a heavy grotesque, tracked in, ink, with a gold full stop on the baseline (owner,
 * 2026-10-19: the same wordmark on every surface, emails included).
 *
 * Email cannot load the display face, so the name is set in the closest safe stack at 800 and
 * the face is named first for the reader who happens to have it. The full stop is a drawn dot
 * rather than a "." in that stack, whose square period would not match the mark. Outlook on
 * Windows ignores border-radius and shows a small gold square, which still reads as the dot.
 * Colours are the palette's own (`etgPalette`): `gold` on paper, `gold-on-ink` in dark mode.
 */
const WORDMARK_FONT =
  "'Bricolage Grotesque','Helvetica Neue',Helvetica,Arial,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif";
const WORDMARK_INK = '#16130F';
const WORDMARK_GOLD = '#B8955A';
const WORDMARK_ON_INK = '#F6F2EA';
const WORDMARK_GOLD_ON_INK = '#E3CFA5';

/** The header wordmark, the same in every template. Exported for its test. */
export function emailWordmark(): string {
  return `<span class="etg-wordmark" style="font-family:${WORDMARK_FONT};font-size:22px;line-height:24px;font-weight:800;color:${WORDMARK_INK};letter-spacing:-0.6px;white-space:nowrap;">ETicketsGo</span><span class="etg-dot" aria-hidden="true" style="display:inline-block;width:7px;height:7px;margin-left:1px;border-radius:4px;background:${WORDMARK_GOLD};vertical-align:baseline;"></span>`;
}

/** One fact about the thing the mail is about: "When", "Friday 2 Oct 2026, 7:30 pm (IST)". */
export interface EmailRow {
  label: string;
  value: string;
  /**
   * Where the value links to, already through `safeHref`. Our own link around the value also
   * stops a mail client from turning a name that LOOKS like a domain ("Crochett.and.co") into
   * a link to that domain: Gmail does not re-link text that is already inside an anchor.
   */
  url?: string | null;
}

export interface EmailView {
  /** The reader's language, for the document's `lang`. A screen reader reads French as
   * French only if the document says so. */
  locale: string;
  /** The subject line, repeated into <title> for clients that show it. */
  subject: string;
  /** The grey preview line a client shows beside the subject. */
  preheader: string;
  heading: string;
  paragraphs: string[];
  rows: EmailRow[];
  /**
   * Somebody else's words, shown as a quotation under the facts: today only the support
   * mailbox's copy of a form message. Optional, so every other view is unchanged.
   */
  quoted?: string[];
  cta: { label: string; url: string } | null;
  /** Why this message arrived. Not marketing copy - the answer to "why am I getting this". */
  footerNote: string;
  help: { prompt: string; label: string; url: string } | null;
  legal: string;
  /**
   * Which DeepTrics company operates ETicketsGo for this reader: "ETicketsGo is operated in
   * India by ...". Optional so a view built without it renders exactly as before.
   */
  operator?: string;
  /** A short line above the heading: "Security alert - Production". */
  eyebrow?: string;
  /**
   * A coloured notice under the heading, for what the reader must know first: whether action
   * is needed, how serious it is. Its title is words, never colour alone.
   */
  notice?: { tone: EmailTone; title: string; text?: string } | null;
  /** Further titled groups after the main facts: "What to do", "Booking". */
  sections?: { title: string; rows?: EmailRow[]; paragraphs?: string[] }[];
  /**
   * References for whoever investigates (ids, codes), set apart in small type at the end so
   * they never crowd what the reader needs. Only what the recipient is allowed to see.
   */
  technical?: { title: string; rows: EmailRow[] } | null;
  /** Legal and policy links in the footer (Terms, Privacy), already through `safeHref`. */
  links?: { label: string; url: string }[];
  /**
   * A row of equal answers, each its own link: today the 1-5 rating in a "How was it?" mail.
   * Shown where the one button would be. Optional, so every other view is unchanged.
   */
  choices?: {
    prompt: string;
    items: { label: string; title: string; url: string }[];
  } | null;
  /** A link that stops this kind of mail, in the footer. Only optional mail carries one. */
  unsubscribe?: { label: string; url: string } | null;
}

/** HTML-escapes a value. Ampersand first, or the other escapes are escaped again. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A URL safe to put in an href, or null.
 *
 * Only http and https. Everything else - `javascript:`, `data:`, a relative path that a mail
 * client would resolve against nothing - is dropped, and the message goes without the link.
 */
export function safeHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The bare hostname, for the small print under a button: "qa.eticketsgo.com". */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function paragraph(text: string): string {
  return `<p style="font-family:${FONT};margin:0 0 14px;color:${BODY_TEXT};font-size:15px;line-height:1.6;">${escapeHtml(
    text,
  )}</p>`;
}

/**
 * The facts, as a two-column table.
 *
 * Labels are a fixed narrow column so the values line up, and every cell aligns TOP: a long
 * venue address wrapping onto three lines must not drag its label down the middle of them.
 */
/** A row's value, as a link when the row carries a safe one. */
function rowValueHtml(row: EmailRow): string {
  const href = safeHref(row.url);
  if (!href) return escapeHtml(row.value);
  return `<a href="${escapeHtml(href)}" style="color:${LINK};text-decoration:underline;">${escapeHtml(row.value)}</a>`;
}

function rowsTable(rows: EmailRow[], mono = false): string {
  if (!rows.length) return '';
  const valueFont = mono ? MONO : FONT;
  const cells = rows
    .map(
      (row) => `<tr>
              <td class="etg-l" width="38%" style="font-family:${FONT};padding:9px 12px 9px 0;color:${MUTED};font-size:14px;line-height:1.5;vertical-align:top;">${escapeHtml(
                row.label,
              )}</td>
              <td class="etg-v" style="font-family:${valueFont};padding:9px 0;color:${INK};font-size:14px;line-height:1.5;font-weight:600;vertical-align:top;word-break:break-word;">${rowValueHtml(
                row,
              )}</td>
            </tr>`,
    )
    .join('\n');
  return `<table role="presentation" class="etg-rows" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:4px 0 18px;border-collapse:separate;background:${PANEL_BG};border:1px solid ${BORDER};border-radius:12px;">
            <tr><td style="padding:6px 18px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">
${cells}
              </table>
            </td></tr>
          </table>`;
}

/** A small title over a group of facts. */
function sectionTitle(text: string): string {
  return `<h2 style="font-family:${FONT};margin:8px 0 8px;color:${INK};font-size:13px;line-height:1.4;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;">${escapeHtml(
    text,
  )}</h2>`;
}

/** The notice under the heading. A left rule plus a tinted panel; Outlook keeps both. */
function noticeBlock(notice: NonNullable<EmailView['notice']>): string {
  const tone = TONES[notice.tone] ?? TONES.info;
  return `<table role="presentation" class="etg-notice" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 18px;border-collapse:collapse;">
            <tr><td style="padding:12px 16px;background:${tone.bg};border-left:4px solid ${tone.rule};border-radius:4px;">
              <p style="font-family:${FONT};margin:0;color:${tone.fg};font-size:15px;line-height:1.45;font-weight:700;">${escapeHtml(
                notice.title,
              )}</p>${
                notice.text
                  ? `<p style="font-family:${FONT};margin:4px 0 0;color:${BODY_TEXT};font-size:14px;line-height:1.55;">${escapeHtml(
                      notice.text,
                    )}</p>`
                  : ''
              }
            </td></tr>
          </table>`;
}

function sectionsHtml(sections: EmailView['sections']): string {
  return (sections ?? [])
    .filter((x) => (x.rows?.length ?? 0) + (x.paragraphs?.length ?? 0) > 0)
    .map(
      (x) =>
        `${sectionTitle(x.title)}
          ${(x.paragraphs ?? []).map(paragraph).join('\n          ')}
          ${rowsTable(x.rows ?? [])}`,
    )
    .join('\n');
}

/** References for whoever investigates: small, muted, monospace values, at the end. */
function technicalBlock(technical: EmailView['technical']): string {
  if (!technical?.rows.length) return '';
  const cells = technical.rows
    .map(
      (row) =>
        `<tr><td class="etg-l" width="38%" style="font-family:${FONT};padding:3px 12px 3px 0;color:${MUTED};font-size:12px;line-height:1.5;vertical-align:top;">${escapeHtml(
          row.label,
        )}</td><td class="etg-v" style="font-family:${MONO};padding:3px 0;color:${BODY_TEXT};font-size:12px;line-height:1.5;vertical-align:top;word-break:break-all;">${escapeHtml(
          row.value,
        )}</td></tr>`,
    )
    .join('');
  return `<p style="font-family:${FONT};margin:14px 0 4px;color:${MUTED};font-size:12px;line-height:1.5;font-weight:700;">${escapeHtml(
    technical.title,
  )}</p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 14px;border-collapse:collapse;">${cells}</table>`;
}

/**
 * A message somebody typed, quoted under the facts.
 *
 * Escaped like everything else, then each line break kept: a person writing to support
 * breaks their lines on purpose, and running them together is how a list of steps to
 * reproduce a bug becomes one unreadable sentence. The break is added AFTER escaping, so it is
 * the only markup in the block.
 */
function quotedBlock(blocks: string[] | undefined): string {
  if (!blocks?.length) return '';
  const inner = blocks
    .map(
      (block) =>
        `<p style="font-family:${FONT};margin:0 0 12px;color:${INK};font-size:15px;line-height:1.6;white-space:normal;">${escapeHtml(
          block,
        ).replace(/\r?\n/g, '<br />')}</p>`,
    )
    .join('\n');
  return `<div style="margin:4px 0 18px;padding:4px 0 4px 16px;border-left:3px solid ${GOLD};">
${inner}
          </div>`;
}

/**
 * The button.
 *
 * Built out of a table rather than a styled <a>, because Outlook ignores padding on inline
 * elements and would render the call to action as bare underlined text. The URL is printed
 * underneath as well: a client that strips the button, or a reader who does not trust one,
 * still has the address - and seeing the host is how somebody spots that a mail is not from
 * us at all.
 */
function ctaBlock(cta: { label: string; url: string }): string {
  const href = escapeHtml(cta.url);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 10px;">
            <tr><td class="etg-btn" align="center" bgcolor="${BRAND}" style="border-radius:10px;background:${BRAND};">
              <a class="etg-btn-a" href="${href}" style="font-family:${FONT};display:inline-block;padding:13px 26px;font-size:15px;font-weight:600;color:${ON_ACTION};text-decoration:none;border-radius:10px;">${escapeHtml(
                cta.label,
              )}</a>
            </td></tr>
          </table>
          <p style="font-family:${FONT};margin:0 0 18px;color:${MUTED};font-size:12px;line-height:1.5;word-break:break-all;">${escapeHtml(
            cta.url,
          )}</p>`;
}

/**
 * Equal answers side by side, as a table of bordered cells so Outlook keeps the shape. Each
 * cell is a full link with a `title` that says what it does ("Rate it 4 out of 5"), because a
 * bare "4" read out by a screen reader says nothing about what pressing it means.
 */
/*
  Five equal cells that share the width, at most 300px: fixed-width buttons scrolled sideways
  on a 320px phone. Each cell stays at least 44px wide there, a full tap target.
*/
function choicesBlock(choices: NonNullable<EmailView['choices']>): string {
  const items = choices.items
    .map((item) => ({ ...item, href: safeHref(item.url) }))
    .filter((item) => item.href);
  if (!items.length) return '';
  const cells = items
    .map(
      (item) => `<td align="center" width="20%" style="padding:0 3px;">
                <a class="etg-choice" href="${escapeHtml(item.href!)}" title="${escapeHtml(item.title)}" aria-label="${escapeHtml(
                  item.title,
                )}" style="font-family:${FONT};display:block;padding:12px 0;border:1px solid ${BORDER};border-radius:10px;background:${PANEL_BG};color:${INK};font-size:18px;font-weight:700;text-decoration:none;text-align:center;">${escapeHtml(
                  item.label,
                )}</a>
              </td>`,
    )
    .join('\n              ');
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;max-width:300px;margin:6px 0 8px;border-collapse:collapse;table-layout:fixed;">
            <tr>
              ${cells}
            </tr>
          </table>
          <p style="font-family:${FONT};margin:0 0 18px;color:${MUTED};font-size:13px;line-height:1.5;">${escapeHtml(
            choices.prompt,
          )}</p>`;
}

/**
 * The whole message.
 *
 * `preheader` is the grey line a client prints beside the subject in the inbox list. Without
 * one, clients take the first text in the document, which for a branded mail is the wordmark
 * - so every message would preview as "ETicketsGo ETicketsGo". It is hidden in the body with
 * the usual belt-and-braces of zero size, zero opacity and a run of zero-width spaces that
 * stops the following text being pulled into the preview.
 */
export function renderEmailHtml(view: EmailView): string {
  const help = view.help && safeHref(view.help.url) ? view.help : null;
  const cta = view.cta && safeHref(view.cta.url) ? view.cta : null;
  const links = (view.links ?? []).filter((l) => safeHref(l.url));
  const unsubscribe = view.unsubscribe && safeHref(view.unsubscribe.url) ? view.unsubscribe : null;
  const small = (html: string, margin = '0 0 6px') =>
    `<p style="font-family:${FONT};margin:${margin};color:${MUTED};font-size:12px;line-height:1.6;">${html}</p>`;
  const footerLinks = [
    ...(help
      ? [
          `${escapeHtml(help.prompt)} <a href="${escapeHtml(help.url)}" style="color:${LINK};text-decoration:underline;">${escapeHtml(help.label)}</a>`,
        ]
      : []),
    ...links.map(
      (l) =>
        `<a href="${escapeHtml(l.url)}" style="color:${LINK};text-decoration:underline;">${escapeHtml(l.label)}</a>`,
    ),
    ...(unsubscribe
      ? [
          `<a href="${escapeHtml(unsubscribe.url)}" style="color:${LINK};text-decoration:underline;">${escapeHtml(unsubscribe.label)}</a>`,
        ]
      : []),
  ].join(' &middot; ');

  return `<!doctype html>
<html lang="${escapeHtml(view.locale)}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="x-apple-disable-message-reformatting" />
    <meta name="color-scheme" content="light dark" />
    <meta name="supported-color-schemes" content="light dark" />
    <title>${escapeHtml(view.subject)}</title>
    <style>
      @media (prefers-color-scheme: dark) {
        .etg-page { background: #16130F !important; }
        .etg-card { background: #211D18 !important; border-color: #3D3830 !important; }
        .etg-ink, .etg-ink * { color: #EFE9DE !important; }
        .etg-mark .etg-wordmark { color: ${WORDMARK_ON_INK} !important; }
        .etg-mark .etg-dot { background: ${WORDMARK_GOLD_ON_INK} !important; }
        .etg-rows { background: #2A251F !important; border-color: #3D3830 !important; }
        .etg-choice { background: #2A251F !important; border-color: #3D3830 !important; }
        .etg-notice td { background: #2A251F !important; }
        .etg-btn { background: ${WORDMARK_GOLD_ON_INK} !important; }
        .etg-btn-a { color: #16130F !important; }
        .etg-foot, .etg-foot * { color: #B3AA9C !important; }
      }
      @media (max-width: 620px) {
        .etg-card { border-radius: 0 !important; }
        .etg-pad { padding-left: 20px !important; padding-right: 20px !important; }
        .etg-l, .etg-v { display: block !important; width: 100% !important; }
        .etg-l { padding-bottom: 0 !important; }
        .etg-v { padding-top: 2px !important; }
      }
    </style>
  </head>
  <body style="margin:0;padding:0;background:${PAGE_BG};font-family:${FONT};-webkit-text-size-adjust:100%;">
    <div style="font-family:${FONT};display:none;font-size:1px;color:${PAGE_BG};line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${escapeHtml(
      view.preheader,
    )}${'&#847;&zwnj;&nbsp;'.repeat(30)}</div>
    <table role="presentation" class="etg-page" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${PAGE_BG};border-collapse:collapse;">
      <tr>
        <td align="center" style="padding:28px 10px;">
          <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
          <table role="presentation" class="etg-card" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;max-width:600px;background:${CARD_BG};border:1px solid ${BORDER};border-top:3px solid ${GOLD};border-radius:16px;border-collapse:separate;">
            <tr>
              <td class="etg-pad etg-mark" style="padding:22px 32px;border-bottom:1px solid ${BORDER};">
                ${emailWordmark()}
              </td>
            </tr>
            <tr>
              <td class="etg-pad etg-ink" style="padding:28px 32px 8px;word-break:break-word;overflow-wrap:anywhere;">
                ${
                  view.eyebrow
                    ? `<p style="font-family:${FONT};margin:0 0 8px;color:${LINK};font-size:12px;line-height:1.4;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;">${escapeHtml(view.eyebrow)}</p>`
                    : ''
                }
                <h1 style="font-family:${WORDMARK_FONT};margin:0 0 14px;color:${INK};font-size:24px;line-height:1.3;font-weight:700;letter-spacing:-0.3px;">${escapeHtml(
                  view.heading,
                )}</h1>
                ${view.notice ? noticeBlock(view.notice) : ''}
                ${view.paragraphs.map(paragraph).join('\n                ')}
                ${rowsTable(view.rows)}
                ${quotedBlock(view.quoted)}
                ${view.choices ? choicesBlock(view.choices) : ''}
                ${cta ? ctaBlock(cta) : ''}
                ${sectionsHtml(view.sections)}
                ${technicalBlock(view.technical)}
              </td>
            </tr>
            <tr>
              <td class="etg-pad etg-foot" style="padding:6px 32px 26px;border-top:1px solid ${BORDER};">
                ${small(escapeHtml(view.footerNote), '16px 0 6px')}
                ${footerLinks ? small(footerLinks) : ''}
                ${view.operator ? small(escapeHtml(view.operator)) : ''}
                ${small(`${escapeHtml(view.legal)}${help ? ` &middot; ${escapeHtml(hostOf(help.url))}` : ''}`, '0')}
              </td>
            </tr>
          </table>
          <!--[if mso]></td></tr></table><![endif]-->
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

/**
 * The same colours and font, for the campaign renderer (campaigns/campaign-email.ts), so a
 * campaign looks like every other mail we send without a second copy of the palette.
 */
export const EMAIL_PALETTE = {
  BRAND,
  ON_ACTION,
  LINK,
  GOLD,
  PANEL_BG,
  INK,
  BODY_TEXT,
  MUTED,
  BORDER,
  PAGE_BG,
  CARD_BG,
  FONT,
} as const;
