import type { ActionQueue } from '@eticketsgo/web-kit';
import { FAILED_PAYMENTS_WEEK_SCOPE } from './dashboard-labels';

/**
 * What the admin dashboard leads with: the queues that need a person, and the indicators that
 * do not.
 *
 * ── TWO KINDS OF NUMBER, KEPT APART ────────────────────────────────────────────────
 * A refund request is work: somebody has to decide it, and until they do a customer is waiting.
 * A failed payment is usually not: a card was declined and the buyer can try again, and nobody on
 * the platform can do anything about it - though a sudden run of them can mean a provider is
 * down. Shown in one list with one colour, the second kind teaches an operator that the list is
 * noise, and then the first kind is missed. So every queue says which it is:
 *
 *   - `action`  - a state that waits on us. Counted, coloured by what delay costs, and the only
 *                 kind that can make the page say "N things need you".
 *   - `info`    - worth knowing, never a task. Shown in a separate, neutral strip.
 *
 * ── WHERE THE QUEUES COME FROM ─────────────────────────────────────────────────────
 * The shared list in web-kit (`ACTION_QUEUES`) is the platform's definition of "waiting on a
 * decision", and the organizer-facing code does not need to know about the admin-only additions
 * here, so this file takes that list as an argument and adds four of its own:
 *
 *   - organizer bank accounts waiting for an independent check, for staff who may do it;
 *   - reconciliation exceptions nobody has picked up (OPEN, not ASSIGNED), because the
 *     reconciliation console has had no way in from the dashboard at all;
 *   - cancellation processing costs nobody has decided who pays (UNDECIDED): each one holds an
 *     organizer's payout;
 *   - failed payments in the last seven days, as INFORMATION - see above.
 *
 * Nothing here invents a figure. Every count is the total of the list its link opens, read by
 * the component from the existing endpoint for that list.
 */

export type QueueKind = 'action' | 'info';

export interface AttentionQueue extends ActionQueue {
  kind: QueueKind;
}

export type QueueOutcome =
  { status: 'loading' } | { status: 'error' } | { status: 'ok'; count: number; note?: string };

export interface AttentionItem {
  queue: AttentionQueue;
  outcome: QueueOutcome;
}

export interface AttentionSummary {
  /** Action queues with something in them, in the fixed order of what delay costs. */
  needsAction: AttentionItem[];
  /** Action queues that answered and are empty. */
  clear: AttentionItem[];
  /** Action queues that could not be counted. Never reported as empty. */
  unchecked: AttentionItem[];
  /** Action queues still being counted. */
  loading: AttentionItem[];
  /** Informational indicators, whatever their state. */
  info: AttentionItem[];
  /** How many items wait across the action queues that answered. */
  waiting: number;
  /** True only once every action queue has answered: the one state that may say "nothing". */
  allChecked: boolean;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** `YYYY-MM-DD` of a date in UTC, the shape the admin list filters take. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * The seven UTC days ending today, inclusive - the window the failed-payments indicator counts
 * and the payments list it links to is filtered by. One definition, so the number on the
 * dashboard and the list under the link cannot cover different weeks.
 */
export function lastSevenDays(now: Date): { from: string; to: string } {
  const from = new Date(now.getTime());
  from.setUTCDate(from.getUTCDate() - 6);
  return { from: utcDay(from), to: utcDay(now) };
}

export const RECONCILIATION_QUEUE: AttentionQueue = {
  key: 'reconciliation-open',
  kind: 'action',
  label: (n) =>
    plural(
      n,
      'reconciliation exception nobody has picked up',
      'reconciliation exceptions nobody has picked up',
    ),
  consequence:
    'The provider and our records disagree about money, and nobody is assigned to find out why.',
  href: '/admin/finance-reconciliation?status=OPEN',
  needs: 'FINANCE_READ',
  tone: 'warning',
};

/**
 * Cancellation processing costs nobody has decided: a show cancelled with no recorded decision of
 * who bears the fee the payment provider kept on its refunds. The organizer's payout is held over
 * each one until somebody decides (owner rules 2026-12-13), so it is work, not information.
 * FINANCE_READ to see the list; deciding needs FINANCE_RESOLVE, which the page says when missing.
 */
export const CANCELLATION_COSTS_QUEUE: AttentionQueue = {
  key: 'cancellation-costs-undecided',
  kind: 'action',
  label: (n) =>
    plural(
      n,
      'cancellation cost nobody has decided who pays',
      'cancellation costs nobody has decided who pays',
    ),
  consequence:
    "A cancelled show's processing fee has no payer yet, and the organizer's payout is held until somebody decides.",
  href: '/admin/cancellation-costs?status=UNDECIDED',
  needs: 'FINANCE_READ',
  tone: 'warning',
};

/**
 * Organizer bank accounts nobody has checked yet.
 *
 * An organizer saving or changing their bank details leaves the account waiting for an
 * independent check, and no payout can be marked paid into it until somebody does. It had no
 * place on this page, so it waited unseen: the dashboard said "nothing is waiting" with an
 * account sitting there.
 *
 * Shown only to staff who can do the check - the verify route needs PAYOUT_MANAGE (to read the
 * list) AND BANK_VERIFY - so a payer (Finance B) is not handed work their account is refused.
 */
export const BANK_ACCOUNTS_QUEUE: AttentionQueue & { alsoNeeds: string } = {
  key: 'bank-accounts-pending',
  kind: 'action',
  label: (n) =>
    plural(n, 'bank account waiting for verification', 'bank accounts waiting for verification'),
  consequence:
    'An organizer cannot be paid into this account until a staff member other than the person who entered it checks it.',
  href: '/admin/payouts#bank-accounts',
  needs: 'BANK_VERIFY',
  alsoNeeds: 'PAYOUT_MANAGE',
  tone: 'warning',
};

/** How long something has waited, in the words a person would use. */
export function waitedFor(since: Date, now: Date): string {
  const hours = Math.floor((now.getTime() - since.getTime()) / 3_600_000);
  if (hours < 1) return 'less than an hour';
  if (hours < 24) return plural(hours, 'hour', 'hours');
  return plural(Math.floor(hours / 24), 'day', 'days');
}

/**
 * The bank-account queue's count and the age of its oldest item, from the masked admin list
 * the link opens on. `updatedAt` is the save that put the account back to waiting: nothing
 * else writes to a waiting row before a decision, and a decision takes it out of the queue.
 */
export function bankAccountsWaiting(
  rows: readonly { status: string; updatedAt: string }[],
  now: Date,
): { count: number; note?: string } {
  const waiting = rows.filter((r) => r.status === 'PENDING_VERIFICATION');
  if (waiting.length === 0) return { count: 0 };
  const oldest = waiting.reduce(
    (min, r) => Math.min(min, new Date(r.updatedAt).getTime()),
    Number.POSITIVE_INFINITY,
  );
  const age = waitedFor(new Date(oldest), now);
  return {
    count: waiting.length,
    note: waiting.length === 1 ? `Waiting ${age}` : `Oldest waiting ${age}`,
  };
}

export function failedPaymentsQueue(now: Date): AttentionQueue {
  const { from, to } = lastSevenDays(now);
  return {
    key: 'payments-failed-7d',
    kind: 'info',
    label: (n) =>
      plural(
        n,
        `failed payment in the last 7 days, ${FAILED_PAYMENTS_WEEK_SCOPE}`,
        `failed payments in the last 7 days, ${FAILED_PAYMENTS_WEEK_SCOPE}`,
      ),
    consequence:
      'Usually a declined card, and the buyer can try again. Nothing to do unless it is a sudden spike.',
    // The outcome, not the status: FAILED also holds checkouts nobody paid (ADR-055).
    href: `/admin/payments?outcome=PAYMENT_FAILED&from=${from}&to=${to}`,
    needs: 'BOOKING_READ',
    tone: 'normal',
  };
}

/**
 * The queues this operator may see: the shared ones (already filtered by capability, as
 * `queuesFor` returns them) as action queues, the reconciliation queue after the blocked
 * settlements it sits beside, and the informational indicators last.
 *
 * An absent or empty capability list yields nothing, as `queuesFor` does: a console that guesses
 * "probably allowed" fills the landing page with refusals.
 */
export function attentionQueues(
  shared: readonly ActionQueue[],
  capabilities: readonly string[] | undefined,
  now: Date,
): AttentionQueue[] {
  if (!capabilities || capabilities.length === 0) return [];
  const held = new Set(capabilities);
  const out: AttentionQueue[] = [];
  const verifiesBanks =
    held.has(BANK_ACCOUNTS_QUEUE.needs) && held.has(BANK_ACCOUNTS_QUEUE.alsoNeeds);
  for (const q of shared) {
    if (!held.has(q.needs)) continue;
    out.push({ ...q, kind: 'action' });
    // Beside failed payouts: both are an organizer who cannot be paid until somebody acts.
    if (q.key === 'payouts-failed' && verifiesBanks) out.push(BANK_ACCOUNTS_QUEUE);
    if (q.key === 'settlements-blocked' && held.has(RECONCILIATION_QUEUE.needs)) {
      out.push(RECONCILIATION_QUEUE);
      out.push(CANCELLATION_COSTS_QUEUE);
    }
  }
  if (verifiesBanks && !out.some((q) => q.key === BANK_ACCOUNTS_QUEUE.key)) {
    out.push(BANK_ACCOUNTS_QUEUE);
  }
  // Placed even when the shared list stops carrying settlements, rather than silently dropped.
  if (
    held.has(RECONCILIATION_QUEUE.needs) &&
    !out.some((q) => q.key === RECONCILIATION_QUEUE.key)
  ) {
    out.push(RECONCILIATION_QUEUE);
  }
  if (
    held.has(CANCELLATION_COSTS_QUEUE.needs) &&
    !out.some((q) => q.key === CANCELLATION_COSTS_QUEUE.key)
  ) {
    out.push(CANCELLATION_COSTS_QUEUE);
  }
  const failed = failedPaymentsQueue(now);
  if (held.has(failed.needs)) out.push(failed);
  return out;
}

/** Sorts each queue's outcome into what the dashboard shows where. */
export function summarise(items: AttentionItem[]): AttentionSummary {
  const s: AttentionSummary = {
    needsAction: [],
    clear: [],
    unchecked: [],
    loading: [],
    info: [],
    waiting: 0,
    allChecked: false,
  };
  for (const item of items) {
    if (item.queue.kind === 'info') {
      s.info.push(item);
      continue;
    }
    const o = item.outcome;
    if (o.status === 'loading') s.loading.push(item);
    else if (o.status === 'error') s.unchecked.push(item);
    else if (o.count > 0) {
      s.needsAction.push(item);
      s.waiting += o.count;
    } else s.clear.push(item);
  }
  const actionCount = items.filter((i) => i.queue.kind === 'action').length;
  s.allChecked = actionCount > 0 && s.loading.length === 0 && s.unchecked.length === 0;
  return s;
}

/** What a queue is called with no number in front of it, for "could not check ..." lines. */
export function queueNoun(queue: ActionQueue): string {
  // Built from the plural label with a count of 2, so "refunds awaiting a decision" rather than
  // the singular, then the number taken off the front.
  return queue.label(2).replace(/^2 /, '');
}
