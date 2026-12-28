import { pushBookingId, pushTapUrl } from '../push-tap';

describe('pushTapUrl: where a tapped notification opens', () => {
  it('opens a booking (confirmation, reminder, reschedule, cancellation, refund)', () => {
    expect(pushTapUrl({ type: 'REFUND_COMPLETED', path: 'booking/cmbooking12345' })).toBe(
      'etickets://booking/cmbooking12345',
    );
  });

  it('opens the event page for a feedback request', () => {
    expect(pushTapUrl({ type: 'FEEDBACK_REQUEST', path: 'event/boise-jazz-night' })).toBe(
      'etickets://event/boise-jazz-night',
    );
  });

  it.each([
    [null],
    [undefined],
    ['booking/x'],
    [{}],
    [{ path: 42 }],
    [{ path: 'tickets' }],
    [{ path: 'login?email=a@b.c' }],
    [{ path: 'booking/../admin' }],
    [{ path: 'booking/short' }],
    [{ path: 'https://evil.example/booking/cmbooking12345' }],
    [{ path: 'event/Not A Slug' }],
  ])('opens nothing for %j', (data) => {
    expect(pushTapUrl(data)).toBeNull();
  });
});

describe('pushBookingId: which booking a push is about', () => {
  it('reads the booking id the API sends', () => {
    expect(pushBookingId({ type: 'REFUND_COMPLETED', bookingId: 'cmbooking12345' })).toBe(
      'cmbooking12345',
    );
  });

  it.each([
    [null],
    [undefined],
    ['cmbooking12345'],
    [{}],
    [{ bookingId: 42 }],
    [{ bookingId: '' }],
    [{ bookingId: '../admin' }],
    [{ bookingId: 'a b' }],
    [{ type: 'FEEDBACK_REQUEST', eventSlug: 'boise-jazz-night' }],
  ])('is about no booking for %j', (data) => {
    expect(pushBookingId(data)).toBeNull();
  });
});
