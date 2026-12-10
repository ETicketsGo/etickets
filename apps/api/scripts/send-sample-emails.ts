/**
 * EMAIL-7: send a representative set of rendered emails to approved, company-controlled test
 * inboxes, so they can be checked in real mail clients (Gmail, Outlook, Apple Mail, light and
 * dark). Previews in a browser are not enough: clients rewrite HTML in their own ways.
 *
 *   cd apps/api
 *   npm run email:preview -- ../../.email-samples          # render (writes .html + .txt)
 *   EMAIL_SAMPLE_ALLOWLIST=qa-inbox@yourcompany.com \
 *     npm run email:send-samples -- ../../.email-samples --to qa-inbox@yourcompany.com          # dry run
 *   ... --send                                              # actually send
 *
 * Safety, in order:
 *  - Runs only with APP_ENV set to LOCAL, DEV, QA or UAT. Anything else (PRODUCTION, STAGING,
 *    a typo, or nothing at all) refuses: samples are a QA activity, and an allowlist cannot be
 *    defeated by an environment name nobody thought to block.
 *  - Every --to must be listed, exactly, in EMAIL_SAMPLE_ALLOWLIST. There is no default list:
 *    whoever runs it names the inboxes on purpose, twice.
 *  - Without --send it only prints what it would send.
 *  - It sends through the configured email transport (EMAIL_PROVIDER); with the log
 *    transport nothing leaves the machine. It never reads the database and never touches a
 *    customer, organizer or alert distribution list: the recipients are the --to addresses.
 *  - Every subject starts "[SAMPLE n/N]", and the content is the synthetic fixtures (fake
 *    people, fake references).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { NotificationType } from '@eticketsgo/shared-types';
import { selectEmailTransport } from '../src/notifications/channels/transports/email.transport';

/**
 * The set: every layout variation that matters, not every type. Customer and organizer
 * emails in both markets and both languages, the stage and special-character variants, a
 * notice without a button, and the ops and security alert layout (staff named, money, plain).
 */
export const SAMPLE_SET: readonly string[] = [
  'en-BOOKING_CONFIRMED-india',
  'en-BOOKING_CONFIRMED-usa',
  'fr-CA-BOOKING_CONFIRMED-india',
  'en-BOOKING_CONFIRMED-guest',
  'en-PAYMENT_FAILED-usa',
  'en-SHOW_CHANGED-india',
  'en-SHOW_CANCELLED-india',
  'en-REFUND_COMPLETED-booking-ended',
  'en-PASSWORD_RESET_REQUESTED-india',
  'en-PASSWORD_CHANGED-india',
  'en-TEAM_INVITATION-india',
  'en-PAYOUT_READY-india',
  'en-PAYOUT_ACCOUNT_UPDATED-usa',
  'en-SETTLEMENT_RELEASED-india',
  'en-PAYMENT_DISPUTE_OPENED-india',
  'en-TRANSFER_FAILED-india',
  'en-BOOKING_CONFIRMED-long-names',
  'en-BOOKING_CONFIRMED-special-chars',
  'en-PAYMENT_DISPUTE_CLOSED-india',
  'en-PAYMENT_FAILED-sparse',
  'fr-CA-PAYMENT_FAILED-usa',
  'en-CAMPAIGN-EVENT_ANNOUNCEMENT',
  'fr-CA-CAMPAIGN-OFFER',
  'ops-STAFF-ACCESS-GRANTED',
  'ops-CAPTURE-NOT-APPLIED',
  'ops-WEBHOOK-REJECTED',
];

export interface SampleArgs {
  dir: string;
  to: string[];
  send: boolean;
}

export function parseArgs(argv: string[]): SampleArgs {
  const to: string[] = [];
  let dir = '';
  let send = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--to') to.push((argv[++i] ?? '').trim().toLowerCase());
    else if (argv[i] === '--send') send = true;
    else if (!dir) dir = argv[i];
  }
  return { dir, to, send };
}

/** Samples whose .html or .txt is not in the preview directory. Any at all stops the run. */
export function missingSamples(dir: string, set: readonly string[] = SAMPLE_SET): string[] {
  return set.filter(
    (n) =>
      !fs.existsSync(path.join(dir, `${n}.html`)) || !fs.existsSync(path.join(dir, `${n}.txt`)),
  );
}

/** The only environments a sample may be sent from. */
const SAMPLE_ENVS = new Set(['LOCAL', 'DEV', 'QA', 'UAT']);

/** Why these arguments may not send, or null when they may. */
export function refusal(args: SampleArgs, env: NodeJS.ProcessEnv): string | null {
  const appEnv = (env.APP_ENV ?? '').trim().toUpperCase();
  if (!SAMPLE_ENVS.has(appEnv)) {
    return `Refusing: APP_ENV is "${appEnv || 'unset'}"; samples go only from ${[...SAMPLE_ENVS].join(', ')}. Not production.`;
  }
  if (!args.dir) return 'Give the preview directory (from npm run email:preview).';
  if (args.to.length === 0) return 'Give at least one --to address.';
  const allowed = new Set(
    (env.EMAIL_SAMPLE_ALLOWLIST ?? '')
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean),
  );
  const outside = args.to.filter((a) => !allowed.has(a));
  if (outside.length) {
    return `Refusing: not in EMAIL_SAMPLE_ALLOWLIST: ${outside.join(', ')}. List each approved test inbox there.`;
  }
  return null;
}

function typeOf(name: string): NotificationType {
  const found = Object.values(NotificationType).find((t) => name.includes(`-${t}-`));
  // Alerts are not notifications; the type only labels the message for the transport.
  return found ?? NotificationType.SUPPORT_REQUEST_RECEIVED;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const why = refusal(args, process.env);
  if (why) {
    console.error(why);
    process.exit(1);
  }
  const dir = path.resolve(args.dir);
  // A partial set is not the certification set: refuse rather than send fewer than all of it.
  const missing = missingSamples(dir);
  if (missing.length) {
    console.error(
      `Refusing: ${missing.length} sample(s) not in ${dir} (run npm run email:preview first): ${missing.join(', ')}`,
    );
    process.exit(1);
  }
  const samples = SAMPLE_SET;
  const transport = selectEmailTransport(new ConfigService(process.env));
  console.log(
    `${args.send ? 'Sending' : 'Dry run:'} ${samples.length} samples to ${args.to.join(', ')} via ${transport.name}`,
  );
  let n = 0;
  for (const name of samples) {
    n++;
    const text = fs.readFileSync(path.join(dir, `${name}.txt`), 'utf8');
    const [first, ...rest] = text.split('\n');
    const subject = `[SAMPLE ${n}/${samples.length}] ${first.replace(/^Subject:\s*/, '')}`;
    const body = rest.join('\n').trim();
    const html = fs.readFileSync(path.join(dir, `${name}.html`), 'utf8');
    for (const to of args.to) {
      if (!args.send) {
        console.log(`  would send ${name} -> ${to}: ${subject}`);
        continue;
      }
      const out = await transport.send({
        type: typeOf(name),
        channel: 'email',
        locale: name.startsWith('fr-CA') ? 'fr-CA' : 'en',
        toEmail: to,
        subject,
        body,
        html,
        payload: {},
      } as never);
      console.log(`  sent ${name} -> ${to} (${out.provider} ${out.providerMessageId ?? ''})`);
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
