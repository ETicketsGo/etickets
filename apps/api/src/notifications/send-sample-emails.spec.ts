import { NotificationType } from '@eticketsgo/shared-types';
import { STAGE_VARIANTS } from './templates/email-fixtures';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SAMPLE_SET, missingSamples, parseArgs, refusal } from '../../scripts/send-sample-emails';
import { TEMPLATE_KEYS } from '../campaigns/campaign-content';

/*
  EMAIL-7 sample sender: it may only ever reach inboxes somebody listed on purpose, and never
  from production.
*/
describe('send-sample-emails safety', () => {
  const ok = { APP_ENV: 'QA', EMAIL_SAMPLE_ALLOWLIST: 'qa-inbox@example.com, Other@Example.com' };

  it('parses the directory, the recipients (lower-cased) and --send', () => {
    expect(parseArgs(['out', '--to', 'QA-Inbox@example.com', '--send'])).toEqual({
      dir: 'out',
      to: ['qa-inbox@example.com'],
      send: true,
    });
    expect(parseArgs(['out', '--to', 'a@b.c']).send).toBe(false);
  });

  it('allows only addresses listed in EMAIL_SAMPLE_ALLOWLIST', () => {
    expect(refusal(parseArgs(['out', '--to', 'other@example.com']), ok)).toBeNull();
    expect(refusal(parseArgs(['out', '--to', 'customer@gmail.com']), ok)).toMatch(
      /not in EMAIL_SAMPLE_ALLOWLIST: customer@gmail.com/,
    );
    expect(
      refusal(parseArgs(['out', '--to', 'qa-inbox@example.com', '--to', 'x@y.z']), ok),
    ).toMatch(/x@y.z/);
  });

  it('has no default list: an empty allowlist refuses everyone', () => {
    expect(refusal(parseArgs(['out', '--to', 'qa-inbox@example.com']), { APP_ENV: 'QA' })).toMatch(
      /Refusing/,
    );
  });

  it.each(['PRODUCTION', 'production', 'PROD', 'STAGING', 'PRD', 'live', '', undefined])(
    'refuses to run with APP_ENV %s (an allowlist, not a blocklist)',
    (appEnv) => {
      expect(
        refusal(parseArgs(['out', '--to', 'qa-inbox@example.com']), { ...ok, APP_ENV: appEnv }),
      ).toMatch(/Refusing: APP_ENV/);
    },
  );

  it.each(['LOCAL', 'dev', 'QA', 'UAT'])('runs with APP_ENV %s', (appEnv) => {
    expect(
      refusal(parseArgs(['out', '--to', 'qa-inbox@example.com']), { ...ok, APP_ENV: appEnv }),
    ).toBeNull();
  });

  it('needs a directory and a recipient', () => {
    expect(refusal(parseArgs([]), ok)).toMatch(/directory/);
    expect(refusal(parseArgs(['out']), ok)).toMatch(/--to/);
  });

  it('names samples the preview really writes', () => {
    const types = Object.values(NotificationType) as string[];
    const variants = new Set(STAGE_VARIANTS.map(([t, label]) => `${t}-${label}`));
    for (const name of SAMPLE_SET.filter((n) => !n.startsWith('ops-'))) {
      const rest = name.replace(/^(en|fr-CA)-/, '');
      const known =
        variants.has(rest) ||
        (TEMPLATE_KEYS as readonly string[]).some((k) => rest === `CAMPAIGN-${k}`) ||
        types.some((t) =>
          ['india', 'usa', 'guest', 'long-names', 'special-chars', 'sparse'].some(
            (v) => rest === `${t}-${v}`,
          ),
        );
      expect({ name, known }).toEqual({ name, known: true });
    }
  });

  it('refuses a partial set: any sample without both its .html and .txt is missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samples-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.html'), '');
      fs.writeFileSync(path.join(dir, 'a.txt'), '');
      fs.writeFileSync(path.join(dir, 'b.html'), '');
      expect(missingSamples(dir, ['a', 'b', 'c'])).toEqual(['b', 'c']);
      expect(missingSamples(dir, ['a'])).toEqual([]);
      expect(missingSamples(dir)).toHaveLength(SAMPLE_SET.length);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
