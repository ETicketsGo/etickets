import {
  canSendPhoneCode,
  isCompleteCode,
  isSmsBlocked,
  isValidFullName,
  residenceChanged,
} from '../profile';

describe("profile rules (the website's)", () => {
  it('needs two characters for a name, ignoring spaces', () => {
    expect(isValidFullName('')).toBe(false);
    expect(isValidFullName(' A ')).toBe(false);
    expect(isValidFullName('Al')).toBe(true);
    expect(isValidFullName('  Asha Menon ')).toBe(true);
  });

  it('offers Save country only when the choice differs from what is stored', () => {
    expect(residenceChanged('', null)).toBe(false);
    expect(residenceChanged('', undefined)).toBe(false);
    expect(residenceChanged('US', null)).toBe(true);
    expect(residenceChanged('US', 'US')).toBe(false);
    expect(residenceChanged('', 'US')).toBe(true);
  });

  it('sends a code only for a plausible number in a country a code can reach', () => {
    const ok = { e164: '+14155550123', national: '4155550123', smsBlocked: false, pending: false };
    expect(canSendPhoneCode(ok)).toBe(true);
    expect(canSendPhoneCode({ ...ok, national: '41555' })).toBe(false);
    expect(canSendPhoneCode({ ...ok, e164: '' })).toBe(false);
    expect(canSendPhoneCode({ ...ok, smsBlocked: true })).toBe(false);
    expect(canSendPhoneCode({ ...ok, pending: true })).toBe(false);
  });

  it('confirms only a six-digit code', () => {
    expect(isCompleteCode('12345')).toBe(false);
    expect(isCompleteCode('123456')).toBe(true);
  });

  it('knows when texts cannot reach a country, and tries when the API does not say', () => {
    expect(isSmsBlocked(undefined, 'US')).toBe(false);
    expect(isSmsBlocked([], 'US')).toBe(true);
    expect(isSmsBlocked(['IN', 'US'], 'CA')).toBe(true);
    expect(isSmsBlocked(['IN', 'US'], 'US')).toBe(false);
    expect(isSmsBlocked(['IN'], null)).toBe(false);
  });
});

import { PROFILE_REFRESH_KEYS, confirmEmailCode } from '../profile';

describe('after a profile change', () => {
  it("refreshes the SMS consent too, so the switch never shows the old number's answer", () => {
    expect(PROFILE_REFRESH_KEYS).toContainEqual(['marketing-consent']);
    expect(PROFILE_REFRESH_KEYS).toContainEqual(['me']);
    expect(PROFILE_REFRESH_KEYS).toContainEqual(['notification-preferences']);
  });
});

describe('confirming an email', () => {
  it('reports done first, and a failed renewal does not undo a saved address', async () => {
    const order: string[] = [];
    await expect(
      confirmEmailCode('a@b.test', '123456', {
        verify: async () => ({ email: 'a@b.test' }),
        onDone: (e) => order.push(`done:${e}`),
        afterSaved: async () => {
          order.push('renew');
          throw new Error('offline');
        },
      }),
    ).resolves.toBeUndefined();
    expect(order).toEqual(['done:a@b.test', 'renew']);
  });

  it('does not report done when the code is refused', async () => {
    const onDone = jest.fn();
    const afterSaved = jest.fn();
    await expect(
      confirmEmailCode('a@b.test', '000000', {
        verify: async () => {
          throw new Error('bad code');
        },
        onDone,
        afterSaved,
      }),
    ).rejects.toThrow('bad code');
    expect(onDone).not.toHaveBeenCalled();
    expect(afterSaved).not.toHaveBeenCalled();
  });
});
