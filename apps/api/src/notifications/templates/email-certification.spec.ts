import { LEGAL_ENTITIES, NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from './notification-template.service';
import { buildEmailView } from './email-view';
import { renderEmailHtml } from './email-html';
import {
  STAGE_VARIANTS,
  longNames,
  payloadsFor,
  sparse,
  specialCharacters,
  type Payload,
} from './email-fixtures';
import { NOTIFICATION_CATALOG } from '../catalog/notification-catalog';
import { CAMPAIGN_TEMPLATES, TEMPLATE_KEYS, templateStart } from '../../campaigns/campaign-content';
import { renderCampaignEmail } from '../../campaigns/campaign-email';

/*
  The email certification gate: every message the platform can send, in both languages, both
  markets and the awkward payload shapes, held to the rules a real mail client needs. It is
  the automated half of email certification; the other half is looking at the result in real
  clients (EMAIL-7), which needs approved test inboxes.

  A failure names the message, so the fix starts at the right template.
*/

/** Gmail clips a message body over 102 KB and hides the rest behind "View entire message". */
const GMAIL_CLIP_BYTES = 102 * 1024;

type Rendered = { name: string; locale: string; subject: string; html: string };

function visibleText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

/** Every rule a rendered message must meet. Returns the broken ones, empty when it passes. */
function problems(m: Rendered): string[] {
  const out: string[] = [];
  const text = visibleText(m.html);
  if (!/^<!doctype html>/i.test(m.html)) out.push('no doctype');
  if (!m.html.includes(`lang="${m.locale}"`)) out.push(`no lang="${m.locale}"`);
  if (Buffer.byteLength(m.html, 'utf8') > GMAIL_CLIP_BYTES) out.push('over the Gmail clip size');
  if (/<script|<form|<iframe|<object|<embed/i.test(m.html)) out.push('script, form or embed');
  if (/javascript:/i.test(m.html)) out.push('javascript: url');
  for (const img of m.html.match(/<img\b[^>]*>/gi) ?? []) {
    if (!/\balt="/i.test(img)) out.push(`image without alt: ${img.slice(0, 80)}`);
  }
  for (const [, href] of m.html.matchAll(/\bhref="([^"]*)"/gi)) {
    if (!/^(https:\/\/|mailto:)/i.test(href)) out.push(`link not https or mailto: ${href}`);
  }
  if (/\bundefined\b|\bNaN\b|\[object /.test(text)) out.push('undefined, NaN or [object] shown');
  if (/\{[a-zA-Z]+\}/.test(text)) out.push('unfilled {placeholder}');
  if (/\bemails\.[a-zA-Z]/.test(text)) out.push('raw translation key');
  if (/\{"[a-zA-Z]+"\s*:/.test(text)) out.push('raw JSON');
  // An empty value leaves its punctuation behind: "as version ." or "Fee schedule approved:  version".
  if (/\bnull\b/.test(text)) out.push('"null" shown');
  if (/\s[.,](?=\s|$)/.test(text)) out.push('empty slot before punctuation');
  if (/\(\s*\)/.test(text)) out.push('empty brackets');
  if (/\S\s{2,}\S/.test(m.subject) || /[:(-]\s*$/.test(m.subject))
    out.push('empty slot in subject');
  if (!m.subject.trim()) out.push('empty subject');
  if (/[\r\n]/.test(m.subject)) out.push('line break in subject');
  if (/\{[a-zA-Z]+\}|undefined|NaN/.test(m.subject)) out.push('broken subject');
  return out;
}

/**
 * Fields a producer always sends beyond the catalog's `required`, so the sparse shape keeps them.
 * Each entry names where that is guaranteed.
 */
const ALWAYS_SENT: Partial<Record<NotificationType, string[]>> = {
  // An approval always carries the version it published (fee-schedules.service, result.version).
  [NotificationType.FEE_SCHEDULE_DECIDED]: ['version'],
};

/**
 * Every optional field removed, as `sparse` does, but never a field the producer always sends:
 * a message missing one of those is a state that cannot happen, and judging it would hide the
 * empty slots that can.
 */
function realisticSparse(payload: Payload, type: NotificationType): Payload {
  const out = sparse(payload);
  for (const key of [...NOTIFICATION_CATALOG[type].required, ...(ALWAYS_SENT[type] ?? [])]) {
    if (key in payload) out[key] = payload[key];
  }
  return out;
}

function notifications(): Rendered[] {
  const svc = new NotificationTemplateService();
  const out: Rendered[] = [];
  const shapes: [string, (p: Payload, type: NotificationType) => Payload][] = [
    ['', (p) => p],
    ['-sparse', realisticSparse],
    ['-long-names', longNames],
    ['-special-chars', specialCharacters],
  ];
  const cases: [NotificationType, Payload, string][] = [];
  for (const market of ['IN', 'US'] as const) {
    const payloads = payloadsFor(market);
    for (const type of Object.values(NotificationType)) {
      for (const [suffix, shape] of shapes) {
        cases.push([type, shape(payloads[type], type), `${type}-${market}${suffix}`]);
      }
    }
  }
  for (const [type, label, overrides] of STAGE_VARIANTS) {
    cases.push([type, { ...payloadsFor('IN')[type], ...overrides }, `${type}-${label}`]);
  }
  for (const locale of ['en', 'fr-CA'] as const) {
    for (const [type, payload, name] of cases) {
      const rendered = svc.render(type, locale, payload);
      const view = buildEmailView({
        type,
        locale,
        subject: rendered.subject,
        body: rendered.body,
        payload,
        helpUrl: 'https://qa.eticketsgo.com/help',
      });
      out.push({
        name: `${locale} ${name}`,
        locale,
        subject: rendered.subject,
        html: renderEmailHtml(view),
      });
    }
  }
  return out;
}

function campaigns(): Rendered[] {
  const event = { id: 'evt_sample', title: 'Ilakathamafiliya' };
  const out: Rendered[] = [];
  for (const locale of ['en', 'fr-CA'] as const) {
    for (const key of TEMPLATE_KEYS) {
      const start = templateStart(
        key,
        { event: CAMPAIGN_TEMPLATES[key].needsEvent ? event : null, organizer: 'Vijayawada Live' },
        locale,
      );
      const { html } = renderCampaignEmail({
        locale,
        subject: start.subject,
        previewText: start.previewText,
        blocks: start.content.blocks,
        purpose: start.purpose,
        organizer: { name: 'Vijayawada Live', logoUrl: null },
        mainEventImageUrl: null,
        events: {
          [event.id]: {
            title: event.title,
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
      out.push({ name: `${locale} CAMPAIGN-${key}`, locale, subject: start.subject, html });
    }
  }
  return out;
}

describe('email certification gate (every message, both languages, both markets)', () => {
  const all = [...notifications(), ...campaigns()];

  it('covers every notification type in both languages, and every campaign starter', () => {
    const types = Object.values(NotificationType);
    for (const locale of ['en', 'fr-CA']) {
      for (const type of types) {
        expect(all.some((m) => m.name.startsWith(`${locale} ${type}-`))).toBe(true);
      }
      for (const key of TEMPLATE_KEYS) {
        expect(all.some((m) => m.name === `${locale} CAMPAIGN-${key}`)).toBe(true);
      }
    }
    expect(all.length).toBeGreaterThan(types.length * 2 * 8);
  });

  it('every message meets the client-safety and content rules', () => {
    const failures = all
      .map((m) => ({ name: m.name, problems: problems(m) }))
      .filter((f) => f.problems.length > 0);
    expect(failures).toEqual([]);
  });

  it('the gate itself catches each kind of defect', () => {
    const good = all[0];
    const broken: [string, Partial<Rendered>][] = [
      ['undefined', { html: good.html.replace('</body>', '<p>undefined</p></body>') }],
      ['placeholder', { html: good.html.replace('</body>', '<p>{event}</p></body>') }],
      ['translation key', { html: good.html.replace('</body>', '<p>emails.labels.x</p></body>') }],
      ['http link', { html: good.html.replace('</body>', '<a href="http://x.test">x</a></body>') }],
      [
        'image alt',
        { html: good.html.replace('</body>', '<img src="https://x.test/a.png"></body>') },
      ],
      ['script', { html: good.html.replace('</body>', '<script>1</script></body>') }],
      ['size', { html: good.html + ' '.repeat(GMAIL_CLIP_BYTES) }],
      ['subject', { subject: 'Hello\r\nBcc: x@y.test' }],
      ['lang', { html: good.html.replace(`lang="${good.locale}"`, '') }],
    ];
    for (const [label, change] of broken) {
      expect({ label, caught: problems({ ...good, ...change }).length > 0 }).toEqual({
        label,
        caught: true,
      });
    }
  });
});
