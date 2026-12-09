import {
  CAMPAIGN_STARTER_FR,
  CAMPAIGN_TEMPLATES,
  templateStart,
  type CampaignTemplateKey,
} from './campaign-content';

/*
  A campaign written in French used to open with an English starter, because the starter text
  ignored the campaign's language. Every English starter string must have a French entry, and a
  French start must hold none of the English.
*/

const KEYS = Object.keys(CAMPAIGN_TEMPLATES) as CampaignTemplateKey[];
const EVENT = { id: 'evt_1', title: 'Nuit du jazz' };

function englishStrings(key: CampaignTemplateKey): string[] {
  const t = CAMPAIGN_TEMPLATES[key];
  const out = [t.subject, t.previewText];
  for (const b of t.blocks) {
    if (b.type === 'heading' || b.type === 'paragraph' || b.type === 'offer') out.push(b.text);
    if (b.type === 'image') out.push(b.alt);
  }
  return out;
}

describe('campaign starters in the campaign language', () => {
  it.each(KEYS)('%s: every English starter string has a French entry', (key) => {
    const missing = englishStrings(key).filter((s) => !(s in CAMPAIGN_STARTER_FR));
    expect(missing).toEqual([]);
  });

  it.each(KEYS)('%s: a fr-CA start holds no English starter sentence', (key) => {
    const start = templateStart(key, { event: EVENT, organizer: 'Club Sud' }, 'fr-CA');
    const texts = [
      start.subject,
      start.previewText,
      ...start.content.blocks.flatMap((b) =>
        b.type === 'heading' || b.type === 'paragraph' || b.type === 'offer' ? [b.text] : [],
      ),
    ].join(' | ');
    for (const english of englishStrings(key).filter((s) => !/^\{\w+\}$/.test(s))) {
      expect(texts).not.toContain(
        english.replace(/\{event\}/g, EVENT.title).replace(/\{organizer\}/g, 'Club Sud'),
      );
    }
    expect(texts).not.toMatch(/\{(event|organizer)\}/);
  });

  it('English stays the default and is unchanged', () => {
    const start = templateStart('THANK_YOU', { organizer: 'Club Sud' });
    expect(start.subject).toBe('Thank you from Club Sud');
  });

  it('the missing-event fallback is French too', () => {
    const start = templateStart('UPCOMING_SHOWS', { organizer: 'Club Sud' }, 'fr-CA');
    expect(start.subject).toBe('À venir chez Club Sud');
  });
});
