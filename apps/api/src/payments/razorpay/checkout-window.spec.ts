import {
  checkoutTimeoutSeconds,
  MIN_CHECKOUT_SECONDS,
  SAFETY_BUFFER_SECONDS,
} from './checkout-window';

/** Razorpay Checkout must close before the seats do, and must not open with no time left. */
describe('Razorpay checkout window', () => {
  const now = new Date('2026-11-25T14:40:48Z');
  const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);

  it('a fresh 10-minute hold gives Checkout 9m30s', () => {
    expect(checkoutTimeoutSeconds(at(600), now)).toBe(600 - SAFETY_BUFFER_SECONDS);
  });
  it('closes the safety buffer before the hold', () => {
    expect(checkoutTimeoutSeconds(at(200), now)).toBe(170);
  });
  it('at exactly the minimum it still opens', () => {
    expect(checkoutTimeoutSeconds(at(MIN_CHECKOUT_SECONDS + SAFETY_BUFFER_SECONDS), now)).toBe(
      MIN_CHECKOUT_SECONDS,
    );
  });
  it('a second less and it refuses (0): not enough time to pay', () => {
    expect(checkoutTimeoutSeconds(at(MIN_CHECKOUT_SECONDS + SAFETY_BUFFER_SECONDS - 1), now)).toBe(
      0,
    );
  });
  it('a lapsed hold refuses', () => {
    expect(checkoutTimeoutSeconds(at(-1), now)).toBe(0);
  });
});
