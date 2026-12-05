import {
  isCancelReturn,
  parseCheckoutReturn,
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

describe('routeForIncomingLink', () => {
  const back = 'etickets://checkout/return?booking=bk_1';

  it('passes every other link through untouched', () => {
    const link = 'https://www.eticketsgo.com/events/abc';
    expect(routeForIncomingLink(link, true)).toBe(link);
    expect(routeForIncomingLink(link, false)).toBe(link);
  });

  it('opens the booking on a cold start (Android closed the app while paying)', () => {
    setAwaitingCheckoutReturn('bk_1');
    expect(routeForIncomingLink(back, true)).toBe('/booking/bk_1');
  });

  it('leaves the link to the checkout screen that is waiting for it', () => {
    setAwaitingCheckoutReturn('bk_1');
    expect(routeForIncomingLink(back, false)).toBeNull();
  });

  it('opens the booking when nothing is waiting, or a different booking is', () => {
    expect(routeForIncomingLink(back, false)).toBe('/booking/bk_1');
    setAwaitingCheckoutReturn('bk_other');
    expect(routeForIncomingLink(back, false)).toBe('/booking/bk_1');
  });

  it('sends a cancelled checkout to the booking too, where the hold can be paid', () => {
    expect(routeForIncomingLink('etickets://checkout/cancel?booking=bk_1', false)).toBe(
      '/booking/bk_1',
    );
  });
});

describe('isCancelReturn', () => {
  it('is true only for the cancel hand-back', () => {
    expect(isCancelReturn('etickets://checkout/cancel?booking=bk_1')).toBe(true);
    expect(isCancelReturn('etickets://checkout/return?booking=bk_1')).toBe(false);
    expect(isCancelReturn(undefined)).toBe(false);
  });
});
