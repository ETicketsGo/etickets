import { NotificationType } from '@eticketsgo/shared-types';
import { RenderedNotification } from '../notification-channel.interface';
import { pushContent } from './push-content';

function msg(type: NotificationType, payload: Record<string, unknown>, locale = 'en') {
  return {
    type,
    channel: 'push',
    locale,
    subject: 'Subject',
    body: 'Body with ETG-1 and a link',
    payload,
  } as RenderedNotification;
}

describe('pushContent: the ids a tap needs, per notification type', () => {
  it.each([
    NotificationType.BOOKING_CONFIRMED,
    NotificationType.EVENT_REMINDER,
    NotificationType.SHOW_CHANGED,
    NotificationType.SHOW_CANCELLED,
    NotificationType.REFUND_REQUESTED,
    NotificationType.REFUND_COMPLETED,
  ])('%s opens the booking', (type) => {
    const c = pushContent(msg(type, { bookingId: 'cmbooking12345', reference: 'ETG-1' }));
    expect(c.data).toEqual({ type, bookingId: 'cmbooking12345', path: 'booking/cmbooking12345' });
  });

  it('a feedback request opens the event page by slug and keeps the rating links off the device', () => {
    const c = pushContent(
      msg(NotificationType.FEEDBACK_REQUEST, {
        eventId: 'cmevent123456',
        eventSlug: 'boise-jazz-night',
        ratingUrls: ['https://x.test/feedback/TOKEN?rating=5'],
        unsubscribeUrl: 'https://x.test/unsubscribe/TOKEN',
      }),
    );
    expect(c.data).toEqual({
      type: 'FEEDBACK_REQUEST',
      eventId: 'cmevent123456',
      eventSlug: 'boise-jazz-night',
      path: 'event/boise-jazz-night',
    });
    expect(JSON.stringify(c)).not.toContain('TOKEN');
  });

  it('drops an id that is not identifier-shaped, so no path is built from it', () => {
    const c = pushContent(msg(NotificationType.BOOKING_CONFIRMED, { bookingId: '../admin?x=1' }));
    expect(c.data).toEqual({ type: 'BOOKING_CONFIRMED' });
  });

  it('uses a fixed sentence (French for fr-CA), never the email body', () => {
    const en = pushContent(msg(NotificationType.BOOKING_CONFIRMED, {}));
    const fr = pushContent(msg(NotificationType.BOOKING_CONFIRMED, {}, 'fr-CA'));
    expect(en.body).toBe('Open the app to see your tickets.');
    expect(fr.body).toMatch(/application/);
    expect(en.body).not.toContain('ETG-1');
  });
});
