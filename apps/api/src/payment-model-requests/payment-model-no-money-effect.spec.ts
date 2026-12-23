import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * An approved payment model request switches NOTHING on.
 *
 * The owner rule: approval stores a decision; no payment, settlement, payout or fee code reads it,
 * and the standard model (platform collects, pays after the event) stays in force. The surest
 * proof is that no code outside this module can even name the table - so a booking, settlement or
 * payout for an organization with an approved request is computed from exactly the same inputs
 * as before. (payment-model-no-money-effect.integration-postgres.spec.ts shows the same thing on
 * the real booking path.) Switching a model on later is a deliberate change to this list.
 */
const API_SRC = join(__dirname, '..');
const WORKER_SRC = join(__dirname, '..', '..', '..', 'worker', 'src');
const MODULE_DIR = join(API_SRC, 'payment-model-requests');
const ALLOWED = new Set([join(API_SRC, 'app.module.ts')]);

function sources(dir: string): string[] {
  let out: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(p).isDirectory()) out = out.concat(sources(p));
    else if (/\.ts$/.test(name) && !/\.spec\.ts$/.test(name)) out.push(p);
  }
  return out;
}

describe('payment model requests have no effect on money', () => {
  it('no code outside its own module reads PaymentModelRequest', () => {
    const offenders = [...sources(API_SRC), ...sources(WORKER_SRC)]
      .filter((p) => !p.startsWith(MODULE_DIR + sep) && !ALLOWED.has(p))
      .filter((p) => /paymentModelRequest|PaymentModelRequest/.test(readFileSync(p, 'utf8')))
      .map((p) => relative(API_SRC, p));
    expect(offenders).toEqual([]);
  });

  it('the module itself writes only its own table (no booking, payment, settlement or payout writes)', () => {
    const money =
      /\.(booking|payment|settlement|payout|payoutSetting|organizerPaymentAccount|platformFeePolicy|feeSchedule|refund)\.(create|update|upsert|delete)/;
    const offenders = sources(MODULE_DIR).filter((p) => money.test(readFileSync(p, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
