import { automaticPayoutProviders } from './automatic-payout-providers';

const config = (vars: Record<string, string>) => ({ get: (k: string) => vars[k] }) as never;
const account = (over: Record<string, unknown>) => ({
  provider: 'stripe',
  providerAccountId: 'acct_1',
  automaticPayoutsAt: new Date(),
  onboardingStatus: 'ENABLED',
  payoutsEnabled: true,
  ...over,
});
const prisma = (rows: unknown[]) =>
  ({ organizerPaymentAccount: { findMany: jest.fn().mockResolvedValue(rows) } }) as never;
const ON = { PAYOUT_EXECUTION_ENABLED: 'true', AUTOMATIC_PAYOUTS_ENABLED: 'true' };

describe('automaticPayoutProviders', () => {
  it('is empty while the platform switches are off, whatever the accounts say', async () => {
    expect(await automaticPayoutProviders(prisma([account({})]), config({}), 'o1')).toEqual([]);
    expect(
      await automaticPayoutProviders(
        prisma([account({})]),
        config({ PAYOUT_EXECUTION_ENABLED: 'true' }),
        'o1',
      ),
    ).toEqual([]);
  });

  it('lists an opted-in, verified Stripe account', async () => {
    expect(await automaticPayoutProviders(prisma([account({})]), config(ON), 'o1')).toEqual([
      { provider: 'stripe' },
    ]);
  });

  it('skips an unverified account and Razorpay without Route', async () => {
    const rows = [account({ payoutsEnabled: false }), account({ provider: 'razorpay' })];
    expect(await automaticPayoutProviders(prisma(rows), config(ON), 'o1')).toEqual([]);
    expect(
      await automaticPayoutProviders(
        prisma([account({ provider: 'razorpay' })]),
        config({ ...ON, RAZORPAY_ROUTE_ENABLED: 'true' }),
        'o1',
      ),
    ).toEqual([{ provider: 'razorpay' }]);
  });
});
