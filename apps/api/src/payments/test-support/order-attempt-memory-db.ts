/**
 * An in-memory stand-in for the two tables order attempts touch (ProviderOrderAttempt, Payment),
 * enforcing the same unique keys and conditional updates Postgres does. Test support only.
 * The real-Postgres suite (order-attempts.integration-postgres.spec.ts) proves the same rules on
 * the real schema.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export type Row = Record<string, unknown>;

export function fakeOrderAttemptDb(
  initialPayment: Row = {
    id: 'pay_1',
    bookingId: 'bk_1',
    status: 'REQUIRES_PAYMENT',
    providerOrderId: null,
    amountMinor: 150000,
    currency: 'INR',
    metadata: null,
  },
) {
  const attempts: Row[] = [];
  const payment: Row = { ...initialPayment };
  let seq = 0;
  const cmp = (a: unknown) => (a instanceof Date ? a.getTime() : (a as number));
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        const o = v as Row;
        if ('in' in o) return (o.in as unknown[]).includes(row[k]);
        if ('lt' in o) return row[k] != null && cmp(row[k]) < cmp(o.lt);
        if ('gt' in o) return row[k] != null && cmp(row[k]) > cmp(o.gt);
        if ('not' in o) return o.not === null ? row[k] != null : row[k] !== o.not;
      }
      if (v === null) return row[k] == null;
      return row[k] === v;
    });
  const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in (v as Row)) {
        row[k] = ((row[k] as number) ?? 0) + ((v as Row).increment as number);
      } else row[k] = v;
    }
  };
  const db = {
    attempts,
    row: payment,
    providerOrderAttempt: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        // The unique indexes: (paymentId, attemptNo) and idempotencyKey.
        if (
          attempts.some(
            (a) =>
              (a.paymentId === data.paymentId && a.attemptNo === data.attemptNo) ||
              a.idempotencyKey === data.idempotencyKey,
          )
        ) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        const row: Row = {
          id: `att_${++seq}`,
          status: 'IN_FLIGHT',
          providerOrderId: null,
          failureCode: null,
          checkCount: 0,
          lastCheckedAt: null,
          resolvedAt: null,
          requestExpiresAt: null,
          returnToApp: false,
          createdAt: new Date(),
          ...data,
        };
        attempts.push(row);
        return { ...row };
      }),
      findFirst: async ({ where, orderBy }: { where?: Row; orderBy?: Row } = {}) => {
        let r = attempts.filter((a) => matches(a, where ?? {}));
        if (orderBy?.attemptNo === 'desc') {
          r = [...r].sort((a, b) => (b.attemptNo as number) - (a.attemptNo as number));
        }
        return r[0] ? { ...r[0] } : null;
      },
      findUnique: async ({ where }: { where: Row }) => {
        const r = attempts.find((a) => a.id === where.id);
        return r ? { ...r } : null;
      },
      findMany: async ({
        where,
        include,
        take,
      }: { where?: Row; include?: Row; take?: number } = {}) =>
        attempts
          .filter((a) => matches(a, where ?? {}))
          .slice(0, take ?? 1e9)
          .map((a) => ({ ...a, ...(include?.payment ? { payment: { ...payment } } : {}) })),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const r = attempts.filter((a) => matches(a, where));
        r.forEach((a) => apply(a, data));
        return { count: r.length };
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const a = attempts.find((x) => x.id === where.id);
        if (!a) throw new Error('not found');
        apply(a, data);
        return { ...a };
      },
      count: async ({ where }: { where: Row }) => attempts.filter((a) => matches(a, where)).length,
    },
    payment: {
      findUnique: jest.fn(async () => ({ ...payment })),
      update: jest.fn(async ({ data }: { data: Row }) => {
        Object.assign(payment, data);
        return { ...payment };
      }),
    },
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
  };
  return db;
}

export type FakeOrderAttemptDb = ReturnType<typeof fakeOrderAttemptDb>;
