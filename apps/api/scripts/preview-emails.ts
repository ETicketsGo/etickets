import * as fs from 'node:fs';
import * as path from 'node:path';
import { LEGAL_ENTITIES, NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from '../src/notifications/templates/notification-template.service';
import { buildEmailView } from '../src/notifications/templates/email-view';
import { escapeHtml, renderEmailHtml } from '../src/notifications/templates/email-html';
import {
  CAMPAIGN_TEMPLATES,
  TEMPLATE_KEYS,
  templateStart,
} from '../src/campaigns/campaign-content';
import { renderCampaignEmail } from '../src/campaigns/campaign-email';
import {
  MONEY_OR_TIME_TYPES,
  STAGE_VARIANTS,
  longNames,
  payloadsFor,
  sparse,
  specialCharacters,
} from '../src/notifications/templates/email-fixtures';

/**
 * Writes every email to disk, in every language, so a person can look at them.
 *
 *   npm run email:preview            (writes to .email-preview/)
 *   npm run email:preview -- /tmp/x  (or anywhere else)
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * A mail template is the one piece of this platform that is never seen during development:
 * it is composed on a server, handed to a provider and rendered in somebody else's client.
 * The first render of this layout came out in Times New Roman, and no test would ever have
 * said so - the HTML was valid, every assertion passed, and it simply had no font-family.
 *
 * So: no sending, no provider, no account. It renders the same functions the worker calls
 * and leaves the files in a folder to be opened in a browser. Reviewing a change to the
 * layout means looking at it, which is the only way this class of defect is ever found.
 */
const OUT = path.resolve(process.argv[2] ?? path.join(__dirname, '..', '.email-preview'));

/**
 * Every notification type, in every shape worth looking at, from the shared fixtures:
 *
 *  - `india` and `usa`: the market changes the currency, the time zone and the company.
 *    The USA variant is written only for types that show money or a time.
 *  - a name for each stage or kind a type has (cash sale, refund processing, grace period).
 *  - `long-names`: an 80+ character event name and a long organizer name.
 *  - `sparse`: every optional field the producer might leave out, left out.
 *  - `special-chars`: markup, quotes, an ampersand, Telugu and an emoji where names go.
 *
 * File names name the variant, so `en-PAYMENT_FAILED-usa.html` is what it says.
 */
type Case = [NotificationType, Record<string, unknown>, string];

const CASES: Case[] = [];
const india = payloadsFor('IN');
const usa = payloadsFor('US');
for (const type of Object.values(NotificationType)) {
  CASES.push([type, india[type], `${type}-india`]);
  if (MONEY_OR_TIME_TYPES.has(type)) CASES.push([type, usa[type], `${type}-usa`]);
  for (const [name, transform] of [
    ['long-names', longNames],
    ['sparse', sparse],
    ['special-chars', specialCharacters],
  ] as const) {
    const changed = transform(india[type]);
    if (JSON.stringify(changed) !== JSON.stringify(india[type])) {
      CASES.push([type, changed, `${type}-${name}`]);
    }
  }
}
for (const [type, label, overrides] of STAGE_VARIANTS) {
  CASES.push([type, { ...india[type], ...overrides }, `${type}-${label}`]);
}
// A guest's confirmation carries the no-account access link instead of the account page.
CASES.push([
  NotificationType.BOOKING_CONFIRMED,
  {
    ...india[NotificationType.BOOKING_CONFIRMED],
    linkTo: 'GUEST',
    link: 'https://qa.eticketsgo.com/booking/access/abc',
  },
  'BOOKING_CONFIRMED-guest',
]);

const HELP = 'https://qa.eticketsgo.com/help';
const templates = new NotificationTemplateService();

fs.mkdirSync(OUT, { recursive: true });
const index: string[] = [];

for (const locale of ['en', 'fr-CA'] as const) {
  for (const [type, payload, label] of CASES) {
    const rendered = templates.render(type, locale, payload);
    const html = renderEmailHtml(
      buildEmailView({
        type,
        locale,
        subject: rendered.subject,
        body: rendered.body,
        payload,
        helpUrl: HELP,
      }),
    );
    const name = `${locale}-${label}.html`;
    fs.writeFileSync(path.join(OUT, name), html);
    index.push(
      `<li><a href="${name}">${locale} &middot; ${label}</a><br /><span style="color:#6b7280">${escapeHtml(rendered.subject)}</span></li>`,
    );
  }
}

/*
  Organizer campaign templates: the same renderer the campaign worker calls, with a sample
  event and organizer. Links are shown as their targets; a real send routes them through the
  click tracker.
*/
const SAMPLE_EVENT = {
  id: 'evt_sample',
  title: 'Ilakathamafiliya',
};
for (const locale of ['en', 'fr-CA'] as const) {
  for (const key of TEMPLATE_KEYS) {
    const start = templateStart(key, {
      event: CAMPAIGN_TEMPLATES[key].needsEvent ? SAMPLE_EVENT : null,
      organizer: 'Vijayawada Live',
    });
    const { html } = renderCampaignEmail({
      locale,
      subject: start.subject,
      previewText: start.previewText,
      blocks: start.content.blocks,
      purpose: start.purpose,
      organizer: { name: 'Vijayawada Live', logoUrl: null },
      mainEventImageUrl: null,
      events: {
        [SAMPLE_EVENT.id]: {
          title: SAMPLE_EVENT.title,
          when: 'Tue 29 Sept 2026, 9:00 pm IST',
          venue: 'Siddhartha Auditorium, Vijayawada',
          imageUrl: null,
          bookUrl: 'https://qa.eticketsgo.com/events/ilakathamafiliya',
        },
      },
      link: (target) => target,
      unsubscribeUrl: 'https://qa.eticketsgo.com/unsubscribe/sample',
      unsubscribeAllUrl: 'https://qa.eticketsgo.com/unsubscribe/sample?scope=all',
      platform: {
        legalName: LEGAL_ENTITIES.IN.legalName,
        country: LEGAL_ENTITIES.IN.country,
        postalAddress: null,
      },
    });
    const name = `${locale}-CAMPAIGN-${key}.html`;
    fs.writeFileSync(path.join(OUT, name), html);
    index.push(
      `<li><a href="${name}">${locale} &middot; campaign &middot; ${key}</a><br /><span style="color:#6b7280">${start.subject}</span></li>`,
    );
  }
}

fs.writeFileSync(
  path.join(OUT, 'index.html'),
  `<!doctype html><meta charset="utf-8" /><title>Email previews</title>
   <body style="font:15px -apple-system,Segoe UI,Roboto,sans-serif;padding:28px;max-width:720px;">
   <h1>Email previews</h1>
   <p style="color:#6b7280">Rendered from the same functions the worker calls. Nothing was sent.</p>
   <ul style="line-height:1.9">${index.join('')}</ul>`,
);

console.log(`${index.length} emails written to ${OUT}`);
