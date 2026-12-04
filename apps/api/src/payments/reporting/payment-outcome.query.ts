import { Prisma } from '@prisma/client';
import {
  PAYMENT_OUTCOME_RULES,
  emptyOutcomeCounts,
  paymentOutcome,
  type OutcomeClause,
  type OutcomeValueTest,
  type PaymentOutcome,
} from '@eticketsgo/shared-types';

/**
 * The shared payment-outcome rules (`@eticketsgo/shared-types` `payment-outcome.ts`) as database
 * queries. Reporting only: nothing here is read by settlement, payouts or provider funds.
 *
 * Two renderings of the same table - a Prisma `where` for the lists and a SQL condition for the
 * raw grouped summaries - so a filter cannot select different rows in the list and in the
 * summary above it. `payment-outcome.integration-postgres.spec.ts` runs both against real rows
 * of every kind and checks them against `paymentOutcome()`.
 *
 * Counts are not rendered as SQL at all: they group by the facts the rules read and classify
 * each group in memory with `paymentOutcome()` (`tallyPaymentOutcomes`). That keeps the rules
 * in one place for every dashboard figure.
 */

/* ── Prisma ─────────────────────────────────────────────────────────────────────── */

function prismaFailureCode(test: OutcomeValueTest): Prisma.PaymentWhereInput[] {
  if ('in' in test) return [{ failureCode: { in: [...test.in] } }];
  // `NOT IN` never matches NULL in SQL, and Prisma renders it as exactly that.
  if ('notIn' in test) {
    return [{ OR: [{ failureCode: null }, { failureCode: { notIn: [...test.notIn] } }] }];
  }
  if ('notInNonNull' in test) {
    return [{ failureCode: { not: null } }, { failureCode: { notIn: [...test.notInNonNull] } }];
  }
  return [{ failureCode: test.isNull ? null : { not: null } }];
}

function prismaBooking(test: OutcomeValueTest): Prisma.PaymentWhereInput {
  // `Booking.status` is never NULL, so `notIn` needs no NULL branch here.
  if ('in' in test) return { booking: { status: { in: [...test.in] as never } } };
  if ('notIn' in test) return { booking: { status: { notIn: [...test.notIn] as never } } };
  if ('notInNonNull' in test) {
    return { booking: { status: { notIn: [...test.notInNonNull] as never } } };
  }
  // A status is never NULL: "is null" matches nothing, "is not null" everything.
  return test.isNull ? { id: { in: [] } } : {};
}

function prismaClause(clause: OutcomeClause): Prisma.PaymentWhereInput {
  const and: Prisma.PaymentWhereInput[] = [{ status: { in: [...clause.status] as never } }];
  if (clause.failureCode) and.push(...prismaFailureCode(clause.failureCode));
  if (clause.bookingStatus) and.push(prismaBooking(clause.bookingStatus));
  if (clause.reachedGateway === false) and.push({ providerRef: null, providerOrderId: null });
  if (clause.reachedGateway === true) {
    and.push({ OR: [{ providerRef: { not: null } }, { providerOrderId: { not: null } }] });
  }
  return { AND: and };
}

/** The payments with this outcome, as a Prisma `where`. */
export function paymentOutcomeWhere(outcome: PaymentOutcome): Prisma.PaymentWhereInput {
  return { OR: PAYMENT_OUTCOME_RULES[outcome].map(prismaClause) };
}

/* ── SQL ────────────────────────────────────────────────────────────────────────── */

/**
 * A constant from the rule table as a SQL literal. The table is code, not input, but the
 * literal is still checked: a rule naming a value with a quote in it fails loudly here rather
 * than producing SQL.
 */
function literal(value: string): string {
  if (!/^[A-Z_]+$/.test(value)) throw new Error(`Not a payment-outcome constant: ${value}`);
  return `'${value}'`;
}
const list = (values: readonly string[]) => values.map(literal).join(', ');

function sqlValue(column: string, test: OutcomeValueTest): string {
  if ('in' in test) return `${column} IN (${list(test.in)})`;
  if ('notIn' in test) return `(${column} IS NULL OR ${column} NOT IN (${list(test.notIn)}))`;
  if ('notInNonNull' in test) {
    return `(${column} IS NOT NULL AND ${column} NOT IN (${list(test.notInNonNull)}))`;
  }
  return test.isNull ? `${column} IS NULL` : `${column} IS NOT NULL`;
}

/**
 * The payments with this outcome, as a SQL condition over `"Payment" p JOIN "Booking" b`.
 * Enum columns are compared as text, as everywhere else in the raw queries.
 */
export function paymentOutcomeSql(
  outcome: PaymentOutcome,
  alias: { payment: string; booking: string } = { payment: 'p', booking: 'b' },
): string {
  const { payment: p, booking: b } = alias;
  const clauses = PAYMENT_OUTCOME_RULES[outcome].map((clause) => {
    const parts = [`${p}.status::text IN (${list(clause.status)})`];
    if (clause.failureCode) parts.push(sqlValue(`${p}."failureCode"`, clause.failureCode));
    if (clause.bookingStatus) parts.push(sqlValue(`${b}.status::text`, clause.bookingStatus));
    if (clause.reachedGateway === false) {
      parts.push(`${p}."providerRef" IS NULL AND ${p}."providerOrderId" IS NULL`);
    }
    if (clause.reachedGateway === true) {
      parts.push(`(${p}."providerRef" IS NOT NULL OR ${p}."providerOrderId" IS NOT NULL)`);
    }
    return `(${parts.join(' AND ')})`;
  });
  return `(${clauses.join(' OR ')})`;
}

/* ── Counting ───────────────────────────────────────────────────────────────────── */

/**
 * The facts the rules read, as columns to `SELECT` and `GROUP BY` over
 * `"Payment" p JOIN "Booking" b`. Few distinct values each, so the groups stay few.
 */
export const PAYMENT_OUTCOME_FACTS = Prisma.sql`
  p.status::text AS "status",
  p."failureCode" AS "failureCode",
  b.status::text AS "bookingStatus",
  (p."providerRef" IS NULL AND p."providerOrderId" IS NULL) AS "unopened"`;

/** `GROUP BY` for `PAYMENT_OUTCOME_FACTS`, after any key columns the caller groups by first. */
export const PAYMENT_OUTCOME_FACTS_GROUP = Prisma.sql`
  p.status, p."failureCode", b.status, (p."providerRef" IS NULL AND p."providerOrderId" IS NULL)`;

export interface PaymentOutcomeFactRow {
  status: string;
  failureCode: string | null;
  bookingStatus: string | null;
  unopened: boolean;
  count: bigint | number;
}

/** One group's outcome. */
export function outcomeOfFacts(row: Omit<PaymentOutcomeFactRow, 'count'>): PaymentOutcome {
  return paymentOutcome({
    status: row.status,
    failureCode: row.failureCode,
    bookingStatus: row.bookingStatus,
    reachedGateway: !row.unopened,
  });
}

/**
 * Counts per outcome, per key. `keyOf` names the row's group (a currency, a provider);
 * rows whose key is null are dropped, as the callers' other figures drop them.
 */
export function tallyPaymentOutcomes<Row extends PaymentOutcomeFactRow>(
  rows: Row[],
  keyOf: (row: Row) => string | null,
): Map<string, Record<PaymentOutcome, number>> {
  const out = new Map<string, Record<PaymentOutcome, number>>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const counts = out.get(key) ?? emptyOutcomeCounts();
    counts[outcomeOfFacts(row)] += Number(row.count);
    out.set(key, counts);
  }
  return out;
}
