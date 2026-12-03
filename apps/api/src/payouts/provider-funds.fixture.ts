/*
  Test fixture: a hand-built Prisma mock in which the payment provider has settled every payment.

  Every payout is prepared and recorded only against recorded provider settlement evidence (see
  `PayoutsService.raise` and `markPaid`). Specs about something else - holds, cursors, bank
  accounts, allocations - stub the money as already settled with this, so each one says so out
  loud instead of quietly working around the funds check. Specs ABOUT the funds check build
  their own payments.

  Plain TypeScript (no jest globals): it sits next to the other fixtures under src.
*/
type FindMany = (args?: { where?: Record<string, unknown> }) => Promise<unknown[]>;

export function withSettledFunds<T extends object>(prisma: T): T {
  const p = prisma as unknown as Record<string, Record<string, unknown> | undefined>;

  // One captured payment per booking asked about, each with settlement evidence.
  const payment = (p.payment ??= {});
  if (!payment.findMany) {
    payment.findMany = async (args?: { where?: { bookingId?: { in?: string[] } } }) =>
      (args?.where?.bookingId?.in ?? []).map((bookingId) => ({
        id: `pay_${bookingId}`,
        bookingId,
        amountMinor: 1000,
        providerSettlement: { paymentId: `pay_${bookingId}` },
      }));
  }

  // A payout whose spec models no allocations still stands for some money: one booking.
  // A spec's own jest mock stays a mock (its call assertions keep working); only its answer to
  // the funds read is filled in when it models nothing.
  const allocation = (p.payoutAllocation ??= {});
  const original = allocation.findMany as
    | (FindMany & {
        getMockImplementation?: () => FindMany | undefined;
        mockImplementation?: (fn: FindMany) => unknown;
      })
    | undefined;
  const inner: FindMany | undefined = original?.getMockImplementation
    ? original.getMockImplementation()
    : original;
  const answer: FindMany = async (args) => {
    const rows = ((inner ? await inner(args) : []) ?? []) as unknown[];
    if (args?.where && 'subtotalMinor' in args.where && rows.length === 0) {
      return [{ bookingId: `funded-${String(args.where.payoutId ?? 'payout')}` }];
    }
    return rows;
  };
  if (original?.mockImplementation) original.mockImplementation(answer);
  else allocation.findMany = answer;
  return prisma;
}
