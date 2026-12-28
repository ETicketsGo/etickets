/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { LOCALES, MESSAGES, lookup } from '@eticketsgo/i18n';

/**
 * Every message key the app uses must exist in BOTH languages.
 *
 * A missing French key falls back to English at runtime and looks finished, so the build
 * fails instead (the catalogue test in packages/i18n then keeps en and fr-CA the same shape).
 * Keys are found where they are written: t('namespace.path'), including keys held in
 * `tk('...')` markers and dynamic `t(`prefix.${x}`)` calls, whose prefix must be a group.
 */
const ROOT = join(__dirname, '../../..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === 'node_modules' || name === '__tests__') return [];
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

const NAMESPACES = [
  'common',
  'storefront',
  'home',
  'showtimes',
  'mobile',
  'mobileEvents',
  'mobileBooking',
  'mobileAccount',
];
const KEY = `((?:${NAMESPACES.join('|')})\\.[A-Za-z0-9_.]+)`;
const STATIC = new RegExp(`\\b(?:t|tk)\\(\\s*['"\`]${KEY}['"\`]`, 'g');
const DYNAMIC = new RegExp(`\\b(?:t|tk)\\(\\s*\`${KEY}\\.\\$\\{`, 'g');

const files = [...sources(join(ROOT, 'app')), ...sources(join(ROOT, 'src'))];
const used = new Map<string, string>();
const prefixes = new Map<string, string>();
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(STATIC)) used.set(m[1], file);
  for (const m of text.matchAll(DYNAMIC)) prefixes.set(m[1], file);
}

describe('message keys used by the app', () => {
  it('finds the keys (the scan itself is working)', () => {
    expect(used.size).toBeGreaterThan(0);
  });

  it.each(LOCALES)('every key exists in %s', (locale) => {
    const missing = [...used.entries()]
      // lookup() falls back to English, so ask for the locale's own copy by comparing.
      .filter(([key]) => lookup(locale, key) === undefined)
      .map(([key, file]) => `${key}  (${file.replace(ROOT, '')})`);
    expect(missing).toEqual([]);
  });

  it('has the French copy itself, not the English fallback, for every key', () => {
    const own = (root: unknown, path: string) =>
      path
        .split('.')
        .reduce<unknown>(
          (n, k) => (n && typeof n === 'object' ? (n as Record<string, unknown>)[k] : undefined),
          root,
        );
    const missing = [...used.keys()].filter(
      (key) => typeof own(MESSAGES['fr-CA'], key) !== 'string',
    );
    expect(missing).toEqual([]);
  });

  it('every dynamic key prefix is a group with entries', () => {
    const bad = [...prefixes.entries()].filter(([prefix]) => {
      const sample = lookup('fr-CA', prefix);
      return sample !== undefined; // a leaf string is not a group
    });
    expect(bad).toEqual([]);
  });
});
