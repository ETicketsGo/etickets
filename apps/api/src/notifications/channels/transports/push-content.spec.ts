import { NotificationType } from '@eticketsgo/shared-types';
import { RenderedNotification } from '../notification-channel.interface';
import { announcementText, pushContent } from './push-content';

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

  describe('ORGANIZER_ANNOUNCEMENT: fixed words, nothing else', () => {
    const payload = {
      announcementId: 'cmann123456',
      eventId: 'cmevent123456',
      eventSlug: 'hyderabad-jazz-night',
      eventTitle: 'Hyderabad Jazz Night',
      organizerName: 'Stitch and Spills',
      startsAt: '2027-01-09T14:30:00.000Z', // 20:00 in Kolkata, Saturday
      timeZone: 'Asia/Kolkata',
      url: 'https://x.test/events/hyderabad-jazz-night?src=push',
      source: 'push',
      // Anything else a payload might carry never reaches the device.
      message: 'Call 98480 22338 or mail me@x.test',
      buyerEmail: 'someone@x.test',
      unsubscribeUrl: 'https://x.test/unsubscribe/TOKEN',
    };

    it('title "New from {organizer}", body "{event}, {date in venue time}", opens the event', () => {
      const c = pushContent(msg(NotificationType.ORGANIZER_ANNOUNCEMENT, payload));
      expect(c.title).toBe('New from Stitch and Spills');
      expect(c.body).toBe('Hyderabad Jazz Night, Sat 9 Jan');
      expect(c.data).toEqual({
        type: 'ORGANIZER_ANNOUNCEMENT',
        eventId: 'cmevent123456',
        eventSlug: 'hyderabad-jazz-night',
        path: 'event/hyderabad-jazz-night',
        source: 'push',
        announcementId: 'cmann123456',
      });
      const all = JSON.stringify(c);
      for (const leak of ['98480', 'me@x.test', 'someone@x.test', 'TOKEN', 'Subject', 'Body']) {
        expect(all).not.toContain(leak);
      }
    });

    it('the date is the venue day, not UTC: 01:00 IST on Sunday is Sunday', () => {
      const c = pushContent(
        msg(NotificationType.ORGANIZER_ANNOUNCEMENT, {
          ...payload,
          startsAt: '2027-01-09T19:30:00.000Z',
        }),
      );
      expect(c.body).toBe('Hyderabad Jazz Night, Sun 10 Jan');
    });

    it('French for fr-CA, still the same fields', () => {
      const c = pushContent(msg(NotificationType.ORGANIZER_ANNOUNCEMENT, payload, 'fr-CA'));
      expect(c.title).toBe('Nouveau de Stitch and Spills');
      expect(c.body.startsWith('Hyderabad Jazz Night, ')).toBe(true);
      expect(c.body).toMatch(/9 janv/);
    });

    it('names are one short line: line breaks and control characters cannot add text', () => {
      const c = pushContent(
        msg(NotificationType.ORGANIZER_ANNOUNCEMENT, {
          ...payload,
          organizerName: 'Org\n\nWIN A PRIZE\u0007',
          eventTitle: 'x'.repeat(200),
        }),
      );
      expect(c.title).toBe('New from Org WIN A PRIZE');
      expect(c.body.length).toBeLessThanOrEqual(80 + ', Sat 9 Jan'.length);
      expect(c.body).toContain('...');
    });

    it('bidi controls and zero-width characters are removed, so a name cannot read backwards', () => {
      const hidden =
        '\u202eOrg\u202c\u2066A\u2069\u200eB\u200f\u200bC\u200c\u200dD\ufeff\u202a\u202b\u202d\u2067\u2068' +
        '\u061c\u2060\u2061\u2062\u2063\u2064';
      const c = pushContent(
        msg(NotificationType.ORGANIZER_ANNOUNCEMENT, {
          ...payload,
          organizerName: hidden,
          eventTitle: 'Jazz\u202e Night\u200b',
        }),
      );
      expect(c.title).toBe('New from OrgABCD');
      expect(c.body.startsWith('Jazz Night, ')).toBe(true);
      expect(`${c.title}${c.body}`).not.toMatch(
        /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/,
      );
    });

    it('the email-style template renders the same two lines for the browser push', () => {
      expect(announcementText(payload, 'en')).toEqual({
        title: 'New from Stitch and Spills',
        body: 'Hyderabad Jazz Night, Sat 9 Jan',
      });
    });
  });
});
