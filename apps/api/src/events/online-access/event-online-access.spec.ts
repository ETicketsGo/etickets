import { NotificationType } from '@eticketsgo/shared-types';
import { EmailChannel } from '../../notifications/channels/email.channel';
import { buildEmailView } from '../../notifications/templates/email-view';
import {
  holderMayJoin,
  joinUrlSchema,
  onlineAccessInputSchema,
} from './event-online-access.service';

/**
 * EVT-07, the rules that need no database:
 *  - who still holds a valid ticket (CONFIRMED, or PARTIALLY_REFUNDED with a ticket left)
 *  - https only, a real host, no credentials in the link
 *  - the email shows the link only on a confirmation or reminder, only when the channel found
 *    one, and never puts it in the payload, subject or body the other channels and logs read
 * The HTTP rules (public API, holder, non-holder, refunded, other organizer) are in
 * event-online-access.http.integration-postgres.spec.ts.
 */

const LINK = 'https://meet.example.org/j/123-secret';

describe('holderMayJoin', () => {
  it.each([
    ['CONFIRMED', 'ONLINE', 1, true],
    ['CONFIRMED', 'HYBRID', 1, true],
    ['PARTIALLY_REFUNDED', 'ONLINE', 1, true],
    ['PARTIALLY_REFUNDED', 'ONLINE', 0, false],
    ['REFUNDED', 'ONLINE', 0, false],
    ['CANCELLED', 'ONLINE', 1, false],
    ['EXPIRED', 'ONLINE', 1, false],
    ['DISPUTED', 'ONLINE', 1, false],
    ['PENDING_PAYMENT', 'ONLINE', 1, false],
    ['CONFIRMED', 'IN_PERSON', 1, false],
  ])('%s booking, %s event, %i active ticket(s) -> %s', (status, mode, active, expected) => {
    expect(holderMayJoin({ status, attendanceMode: mode, activeTickets: active })).toBe(expected);
  });
});

describe('join link validation', () => {
  it.each([
    'https://zoom.us/j/123',
    'https://meet.google.com/abc-defg-hij',
    '  https://example.org/room?pwd=x  ',
  ])('accepts %s', (url) => {
    expect(joinUrlSchema.safeParse(url).success).toBe(true);
  });

  it.each([
    'http://zoom.us/j/123',
    'javascript:alert(1)',
    'ftp://example.org/x',
    'https://localhost/room',
    'https://user:pass@example.org/room',
    'zoom.us/j/123',
    '',
    `https://example.org/${'a'.repeat(2000)}`,
  ])('refuses %s', (url) => {
    expect(joinUrlSchema.safeParse(url).success).toBe(false);
  });

  it('allows removing the link, and bounds the instructions', () => {
    expect(onlineAccessInputSchema.parse({ joinUrl: null })).toEqual({
      joinUrl: null,
      instructions: null,
    });
    expect(
      onlineAccessInputSchema.safeParse({ joinUrl: LINK, instructions: 'x'.repeat(1001) }).success,
    ).toBe(false);
  });
});

describe('join link in email', () => {
  const view = (type: NotificationType, withAccess: boolean) =>
    buildEmailView({
      type,
      locale: 'en',
      subject: 'Subject',
      body: 'Body',
      payload: { bookingId: 'b1', eventTitle: 'Online Talk', reference: 'ETG-1' },
      onlineAccess: withAccess ? { joinUrl: LINK, instructions: 'Code 4821' } : null,
    });

  it.each([NotificationType.BOOKING_CONFIRMED, NotificationType.EVENT_REMINDER])(
    '%s shows the link and the instructions, outside the inbox preview',
    (type) => {
      const v = view(type, true);
      expect(v.rows).toEqual(
        expect.arrayContaining([
          { label: 'Join online', value: LINK, url: LINK },
          { label: 'How to join', value: 'Code 4821' },
        ]),
      );
      expect(v.preheader).not.toContain(LINK);
      expect(v.subject).not.toContain(LINK);
    },
  );

  it('no link without one (an in-person event, or a holder no longer entitled)', () => {
    expect(JSON.stringify(view(NotificationType.BOOKING_CONFIRMED, false))).not.toContain(LINK);
  });

  it('never on any other message, even if a link were passed', () => {
    for (const type of [
      NotificationType.BOOKING_CANCELLED,
      NotificationType.REFUND_COMPLETED,
      NotificationType.FEEDBACK_REQUEST,
    ]) {
      expect(JSON.stringify(view(type, true))).not.toContain(LINK);
    }
  });

  describe('EmailChannel', () => {
    const msg = (type: NotificationType) =>
      ({
        type,
        channel: 'email',
        locale: 'en',
        toEmail: 'buyer@gmail.com',
        subject: 'Your booking is confirmed',
        body: 'Your booking ETG-1 is confirmed.',
        payload: { bookingId: 'b1', eventTitle: 'Online Talk', reference: 'ETG-1' },
      }) as never;

    it('looks the link up at send time and puts it in the HTML and text parts only', async () => {
      const send = jest.fn().mockResolvedValue({ provider: 'ses' });
      const forBooking = jest.fn().mockResolvedValue({ joinUrl: LINK, instructions: null });
      const channel = new EmailChannel({ name: 'ses', send } as never, undefined, {
        forBooking,
      } as never);
      await channel.deliver(msg(NotificationType.BOOKING_CONFIRMED));
      expect(forBooking).toHaveBeenCalledWith('b1');
      const sent = send.mock.calls[0][0];
      expect(sent.html).toContain(LINK);
      expect(sent.text).toContain(LINK);
      expect(JSON.stringify(sent.payload)).not.toContain(LINK);
      expect(sent.body).not.toContain(LINK);
      expect(sent.subject).not.toContain(LINK);
    });

    it('does not look it up for any other message', async () => {
      const send = jest.fn().mockResolvedValue({ provider: 'ses' });
      const forBooking = jest.fn().mockResolvedValue({ joinUrl: LINK, instructions: null });
      const channel = new EmailChannel({ name: 'ses', send } as never, undefined, {
        forBooking,
      } as never);
      await channel.deliver(msg(NotificationType.BOOKING_CANCELLED));
      expect(forBooking).not.toHaveBeenCalled();
      expect(send.mock.calls[0][0].html ?? '').not.toContain(LINK);
    });

    it('still sends the email when the lookup fails', async () => {
      const send = jest.fn().mockResolvedValue({ provider: 'ses' });
      const forBooking = jest.fn().mockRejectedValue(new Error('db down'));
      const channel = new EmailChannel({ name: 'ses', send } as never, undefined, {
        forBooking,
      } as never);
      await channel.deliver(msg(NotificationType.EVENT_REMINDER));
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].html ?? '').not.toContain(LINK);
    });
  });
});
