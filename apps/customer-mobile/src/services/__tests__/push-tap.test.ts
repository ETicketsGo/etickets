import { pushTapUrl } from '../push-tap';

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
