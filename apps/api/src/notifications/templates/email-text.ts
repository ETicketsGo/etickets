import { safeHref, type EmailRow, type EmailView } from './email-html';

/**
 * The plain-text part of an email, from the SAME view the HTML is rendered from.
 *
 * One source on purpose: every paragraph, fact row (label: value), section, reference and the
 * call-to-action link in the HTML is in the text, in the same order and with the same strings
 * (dates and times keep their zone label), so a text-only reader loses nothing but the styling.
 * ASCII punctuation only is added here; the words come from the view, in the reader's language.
 */
function rowLine(row: EmailRow): string {
  const url = safeHref(row.url);
  return `${row.label}: ${row.value}${url && url !== row.value ? ` (${url})` : ''}`;
}

export function renderEmailText(view: EmailView): string {
  const blocks: string[] = [view.heading];
  if (view.notice) blocks.push([view.notice.title, view.notice.text].filter(Boolean).join('\n'));
  blocks.push(...view.paragraphs);
  if (view.rows.length) blocks.push(view.rows.map(rowLine).join('\n'));
  if (view.quoted?.length)
    blocks.push(view.quoted.map((q) => `> ${q.replace(/\n/g, '\n> ')}`).join('\n>\n'));
  const choices = (view.choices?.items ?? []).filter((item) => safeHref(item.url));
  if (choices.length) {
    blocks.push(
      [view.choices!.prompt, ...choices.map((item) => `${item.title}: ${safeHref(item.url)}`)].join(
        '\n',
      ),
    );
  }
  const cta = view.cta && safeHref(view.cta.url);
  if (view.cta && cta) blocks.push(`${view.cta.label}: ${cta}`);
  for (const section of view.sections ?? []) {
    const lines = [
      section.title,
      ...(section.paragraphs ?? []),
      ...(section.rows ?? []).map(rowLine),
    ];
    blocks.push(lines.join('\n'));
  }
  if (view.technical?.rows.length) {
    blocks.push([view.technical.title, ...view.technical.rows.map(rowLine)].join('\n'));
  }
  const help = view.help ? `${view.help.prompt} ${view.help.label}: ${view.help.url}` : '';
  const unsubscribeUrl = view.unsubscribe && safeHref(view.unsubscribe.url);
  const unsubscribe = unsubscribeUrl ? `${view.unsubscribe!.label}: ${unsubscribeUrl}` : '';
  blocks.push([view.footerNote, help, unsubscribe].filter(Boolean).join('\n'));
  return `${blocks.filter((b) => b.trim() !== '').join('\n\n')}\n`;
}
