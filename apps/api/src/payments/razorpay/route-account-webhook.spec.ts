import { linkedAccountIdOf } from './razorpay-webhook.processor';

describe('Route onboarding webhooks: which linked account changed', () => {
  it('reads the account from the product entity, the account entity, or the envelope', () => {
    expect(
      linkedAccountIdOf({
        account: 'acc_PLATFORM0001',
        object: { merchant_product: { entity: { account_id: 'acc_LINKED00001' } } } as never,
      }),
    ).toBe('acc_LINKED00001');
    expect(
      linkedAccountIdOf({ object: { account: { entity: { id: 'acc_LINKED00002' } } } as never }),
    ).toBe('acc_LINKED00002');
    expect(linkedAccountIdOf({ account: 'acc_LINKED00003', object: {} })).toBe('acc_LINKED00003');
  });

  it('ignores anything that is not shaped like an account id', () => {
    expect(
      linkedAccountIdOf({ object: { account: { entity: { id: 'x; drop table' } } } as never }),
    ).toBeNull();
    expect(linkedAccountIdOf({ object: {} })).toBeNull();
  });
});
