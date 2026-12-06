import {
  isCancelReturn,
  parseCheckoutReturn,
  isAwaitedCheckoutReturn,
  isCheckoutReturnPath,
  RETURN_GRACE_MS,
  routeForIncomingLink,
  setAwaitingCheckoutReturn,
} from '../app-return';

afterEach(() => setAwaitingCheckoutReturn(null));

describe('parseCheckoutReturn', () => {
  it('reads the website hand-back links', () => {
    expect(parseCheckoutReturn('etickets://checkout/return?booking=bk_123')).toEqual({
      kind: 'return',
      bookingId: 'bk_123',
    });
    expect(parseCheckoutReturn('etickets://checkout/cancel?booking=cmx9abc')).toEqual({
      kind: 'cancel',
      bookingId: 'cmx9abc',
    });
    expect(parseCheckoutReturn('/checkout/return?booking=bk_1&x=1')).toEqual({
      kind: 'return',
      bookingId: 'bk_1',
    });
  });

  it('ignores every other link', () => {
    expect(parseCheckoutReturn('https://www.eticketsgo.com/events/abc')).toBeNull();
    expect(parseCheckoutReturn('etickets://booking/bk_1')).toBeNull();
    expect(parseCheckoutReturn('etickets://checkout?sessionId=s1')).toBeNull();
    expect(parseCheckoutReturn('etickets://checkout/paid?booking=bk_1')).toBeNull();
  });

  it('refuses a missing or odd booking id', () => {
    expect(parseCheckoutReturn('etickets://checkout/return')).toBeNull();
    expect(parseCheckoutReturn('etickets://checkout/return?booking=')).toBeNull();
    expect(parseCheckoutReturn('etickets://checkout/return?booking=a%2F..%2Fb')).toBeNull();
    expect(parseCheckoutReturn('etickets://checkout/return?booking=%E0%A4%A')).toBeNull();
    expect(parseCheckoutReturn(`etickets://checkout/return?booking=${'a'.repeat(65)}`)).toBeNull();
  });
});

describe('routeForIncomingLink (the router)', () => {
  it('passes every other link through untouched', () => {
    for (const link of [
      'https://www.eticketsgo.com/events/abc',
      'etickets://booking/cmx9abcdef',
      'etickets://checkout?sessionId=s1',
      '/checkout',
    ]) {
      expect(routeForIncomingLink(link)).toBe(link);
    }
  });

  it('never opens a checkout return itself, valid or not (the deep-link handler owns it)', () => {
    for (const link of [
      'etickets://checkout/return?booking=bk_1',
      'etickets://checkout/cancel?booking=bk_1',
      '/checkout/return?booking=bk_1',
      'etickets://checkout/return',
      'etickets://checkout/return?booking=a%2F..%2Fb',
      'etickets://checkout/cancel/',
    ]) {
      expect(routeForIncomingLink(link)).toBeNull();
    }
  });

  it('knows a return-shaped path from the checkout screen', () => {
    expect(isCheckoutReturnPath('etickets://checkout/returning')).toBe(false);
    expect(isCheckoutReturnPath('/checkout')).toBe(false);
    expect(isCheckoutReturnPath('etickets://checkout/return#x')).toBe(true);
  });
});

describe('isAwaitedCheckoutReturn', () => {
  const back = 'etickets://checkout/return?booking=bk_1';
  const later = () => Date.now() + RETURN_GRACE_MS + 1;

  it('is true while checkout waits on the browser for that booking', () => {
    setAwaitingCheckoutReturn('bk_1');
    expect(isAwaitedCheckoutReturn(back)).toBe(true);
    expect(isAwaitedCheckoutReturn('etickets://checkout/cancel?booking=bk_1')).toBe(true);
  });

  it('is false for a different booking, or with nothing waiting', () => {
    setAwaitingCheckoutReturn('bk_other');
    expect(isAwaitedCheckoutReturn(back, later())).toBe(false);
    setAwaitingCheckoutReturn(null);
    expect(isAwaitedCheckoutReturn(back, later())).toBe(false);
  });

  it('still belongs to checkout just after the browser closed (Android foreground race)', () => {
    const t = 1_000_000;
    setAwaitingCheckoutReturn('bk_1', t);
    setAwaitingCheckoutReturn(null, t);
    expect(isAwaitedCheckoutReturn(back, t + 1_000)).toBe(true);
    expect(isAwaitedCheckoutReturn(back, t + RETURN_GRACE_MS + 1)).toBe(false);
  });

  it('is false for links that are not checkout returns', () => {
    setAwaitingCheckoutReturn('bk_1');
    expect(isAwaitedCheckoutReturn('etickets://booking/bk_1')).toBe(false);
  });
});

describe('isCancelReturn', () => {
  it('is true only for the cancel hand-back', () => {
    expect(isCancelReturn('etickets://checkout/cancel?booking=bk_1')).toBe(true);
    expect(isCancelReturn('etickets://checkout/return?booking=bk_1')).toBe(false);
    expect(isCancelReturn(undefined)).toBe(false);
  });
});
