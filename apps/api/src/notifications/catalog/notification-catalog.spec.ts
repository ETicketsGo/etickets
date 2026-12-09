import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NotificationType } from '@eticketsgo/shared-types';
import { channelsFor } from '../policy/notification-policy';
import { payloadsFor } from '../templates/email-fixtures';
import { NOTIFICATION_CATALOG } from './notification-catalog';
import { renderCatalogMarkdown, sourceFiles } from './catalog-doc';

/*
  The catalog is a description of the code; this suite fails when the two disagree.

  The guard that matters most: every place that sends a notification with an email leg must
  hand it an address. Before 2026-12 four types were sent with a userId only; the email leg
  then had nobody to go to and was skipped without a sound (EMAIL-1). A new send written the
  same way now fails the build here.
*/

const SRC = resolve(__dirname, '../..');
const DOC = resolve(SRC, '../../../docs/design/NOTIFICATION-CATALOG.md');
const TYPES = Object.values(NotificationType);
const emails = (type: NotificationType) => channelsFor(type).includes('email');

/** The object literal that starts at `open` (a "{"), braces balanced. */
function literalAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/**
 * The literal hands `toEmail` over as a property ("toEmail: x" or shorthand "toEmail,"), not
 * just mentions the word: "toEmailX: source.toEmail" names it and still sends no address.
 */
function passesToEmail(literal: string): boolean {
  if (/(?:^|[{,\s])toEmail\s*:\s*(?:undefined|null|'')\s*[,}\n]/m.test(literal)) return false;
  return /(?:^|[{,\s])toEmail\s*(?::|,|\})/m.test(literal);
}

/**
 * A notification send whose argument is not an object literal (`send(msg)`) cannot be checked
 * by the scans below, so it is not allowed: build the object inline at the call.
 */
function sendsOfAVariable(): string[] {
  const found: string[] = [];
  const call = /notifications?\.(?:send|sendCritical)\(\s*/g;
  for (const file of sourceFiles(SRC)) {
    if (file.endsWith('.spec.ts') || file.startsWith('notifications/catalog/')) continue;
    const text = readFileSync(join(SRC, file), 'utf8');
    for (const m of text.matchAll(call)) {
      const rest = text.slice(m.index! + m[0].length, m.index! + m[0].length + 200);
      // `send({` or `sendCritical(tx, {` are readable; anything else hides the payload.
      if (rest.startsWith('{') || /^[A-Za-z_.]+\s*,\s*\{/.test(rest)) continue;
      found.push(`${file}:${text.slice(0, m.index).split('\n').length}`);
    }
  }
  return found;
}

type SendSite = { file: string; line: number; type: NotificationType; literal: string };
type DynamicSite = { file: string; line: number; literal: string };

/**
 * Sends whose type is a variable (a fan-out helper, a fallback, a policy table). The scan
 * cannot tell which types go through them, so each must pass toEmail itself: otherwise a type
 * routed through a helper would escape the guard below without anybody noticing.
 */
const NOT_NOTIFICATION_SENDS: Record<string, string> = {
  // The SES transport call inside the email channel: it IS the delivery, addressed already.
  'notifications/channels/email.channel.ts': 'transport delivery, not a notification send',
};

/** `.send({` or `.sendCritical(tx, {` - the tx may be a member (`this.tx`). */
const SEND_CALL = /\.(?:send|sendCritical)\(\s*(?:[A-Za-z_.]+\s*,\s*)?\{/g;

function dynamicSites(): DynamicSite[] {
  const sites: DynamicSite[] = [];
  const call = SEND_CALL;
  for (const file of sourceFiles(SRC)) {
    if (file.endsWith('.spec.ts') || file.startsWith('notifications/catalog/')) continue;
    const text = readFileSync(join(SRC, file), 'utf8');
    for (const m of text.matchAll(call)) {
      const literal = literalAt(text, m.index! + m[0].length - 1);
      if (/\btype:\s*NotificationType\./.test(literal)) continue;
      if (!/\btype\b\s*[:,}]/.test(literal)) continue;
      sites.push({ file, line: text.slice(0, m.index).split('\n').length, literal });
    }
  }
  return sites;
}

/** Every direct `.send({...})` / `.sendCritical(tx, {...})` naming a NotificationType. */
function sendSites(): SendSite[] {
  const sites: SendSite[] = [];
  const call = SEND_CALL;
  for (const file of sourceFiles(SRC)) {
    if (file.endsWith('.spec.ts') || file.startsWith('notifications/catalog/')) continue;
    const text = readFileSync(join(SRC, file), 'utf8');
    for (const m of text.matchAll(call)) {
      const literal = literalAt(text, m.index! + m[0].length - 1);
      const type = /\btype:\s*NotificationType\.([A-Z_]+)/.exec(literal)?.[1];
      if (!type) continue;
      sites.push({
        file,
        line: text.slice(0, m.index).split('\n').length,
        type: type as NotificationType,
        literal,
      });
    }
  }
  return sites;
}

describe('notification catalog', () => {
  it('has an entry for every type, and nothing else', () => {
    expect(Object.keys(NOTIFICATION_CATALOG).sort()).toEqual([...TYPES].sort());
  });

  it.each(TYPES)(
    '%s: says where its email address comes from exactly when it may email',
    (type) => {
      const entry = NOTIFICATION_CATALOG[type];
      if (entry.status === 'reserved') {
        expect(entry.emailAddress).toBeNull();
        expect(entry.decision).toBeTruthy();
        return;
      }
      expect(entry.emailAddress === null).toBe(!emails(type));
    },
  );

  it.each(TYPES)('%s: the sample payloads hold every required field', (type) => {
    for (const market of ['IN', 'US'] as const) {
      const sample = payloadsFor(market)[type];
      for (const field of NOTIFICATION_CATALOG[type].required) {
        expect({ market, field, present: field in sample }).toEqual({
          market,
          field,
          present: true,
        });
      }
    }
  });

  it.each(TYPES)('%s: its producer file exists and names the type', (type) => {
    const entry = NOTIFICATION_CATALOG[type];
    for (const raw of entry.producer.split(',')) {
      const file = raw.trim().split(' ')[0];
      const path = join(SRC, file);
      expect({ file, exists: existsSync(path) }).toEqual({ file, exists: true });
      if (entry.status === 'live') {
        const text = readFileSync(path, 'utf8');
        expect({ file, names: text.includes(type) }).toEqual({ file, names: true });
      }
    }
  });
});

describe('every send of a type that may email carries an address (EMAIL-1)', () => {
  const sites = sendSites();

  it('finds the send sites (the scan itself works)', () => {
    expect(sites.length).toBeGreaterThan(20);
  });

  it('no send names a reserved type', () => {
    const reserved = sites.filter((s) => NOTIFICATION_CATALOG[s.type].status === 'reserved');
    expect(reserved.map((s) => `${s.file}:${s.line} ${s.type}`)).toEqual([]);
  });

  it('each send whose channels include email passes toEmail', () => {
    const missing = sites.filter((s) => {
      if (!emails(s.type)) return false;
      const asked = /\bchannels:\s*\[([^\]]*)\]/.exec(s.literal)?.[1];
      if (asked !== undefined && !asked.includes('email')) return false;
      return !passesToEmail(s.literal);
    });
    expect(missing.map((s) => `${s.file}:${s.line} ${s.type}`)).toEqual([]);
  });

  it('every notification send passes an object literal the scans can read', () => {
    expect(sendsOfAVariable()).toEqual([]);
  });

  it('each send whose type is a variable passes toEmail (helpers cannot hide a type)', () => {
    const dynamic = dynamicSites();
    expect(dynamic.length).toBeGreaterThan(3);
    const missing = dynamic.filter(
      (s) => !NOT_NOTIFICATION_SENDS[s.file] && !passesToEmail(s.literal),
    );
    expect(missing.map((s) => `${s.file}:${s.line}`)).toEqual([]);
  });
});

describe('docs/design/NOTIFICATION-CATALOG.md', () => {
  it('is up to date (run: cd apps/api && npm run notifications:catalog)', () => {
    const committed = readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n');
    expect(committed).toBe(renderCatalogMarkdown(SRC));
  });
});
