import { NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from './notification-template.service';

describe('NotificationTemplateService', () => {
  const svc = new NotificationTemplateService();

  it('renders a non-empty subject and body for every NotificationType (en)', () => {
    const payload = {
      bookingId: 'bk-1',
      tickets: 2,
      amountMinor: 5000,
      serial: 'TKT-1',
      ticketId: 'tk-1',
      eventName: 'Jazz Night',
      startsAt: '2026-08-01T20:00:00Z',
    };
    for (const type of Object.values(NotificationType)) {
      const out = svc.render(type, 'en', payload);
      expect(out.subject.length).toBeGreaterThan(0);
      expect(out.body.length).toBeGreaterThan(0);
    }
  });

  /*
    Found walking a cancelled show on QA: the buyer was told "If you did not ask for this,
    contact the organizer before it is approved" about a refund the cancellation opened for them.
  */
  it('does not warn a buyer about a refund their show cancellation opened', () => {
    const base = { reference: 'ETG-IND-2026-000050', currency: 'INR', amountMinor: 51918 };
    const asked = svc.render(NotificationType.REFUND_REQUESTED, 'en', base);
    expect(asked.body).toContain('If you did not ask for this');
    for (const locale of ['en', 'fr-CA'] as const) {
      const opened = svc.render(NotificationType.REFUND_REQUESTED, locale, {
        ...base,
        showCancelled: true,
      });
      expect(opened.body).toContain('ETG-IND-2026-000050');
      expect(opened.body).not.toContain('If you did not ask for this');
      expect(opened.body).not.toContain("Si vous n'avez rien demandé");
      expect(opened.subject).not.toBe(asked.subject);
    }
  });

  it('interpolates payload fields into the body', () => {
    // With no reference on the payload the id is still the fallback — see the readability
    // suite below for what a real, referenced booking now says.
    const out = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
      bookingId: 'bk-42',
      tickets: 3,
    });
    expect(out.body).toContain('bk-42');
    expect(out.body).toContain('3');
  });

  /*
    Reported from QA: the confirmation read "Your booking cmt83vftr007l912we33eldkp is
    confirmed for 2 ticket(s)." A cuid is a database identity — meaningless to the buyer,
    unreadable down a phone to support, and absent from their receipt.
  */
  describe('a customer can read what they are sent', () => {
    it('names the booking by its public reference, not its database id', () => {
      const out = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        bookingId: 'cmt83vftr007l912we33eldkp',
        reference: 'ETG-IND-2026-000123',
        eventTitle: 'Movie 1',
        tickets: 2,
      });
      expect(out.body).toContain('ETG-IND-2026-000123');
      expect(out.body).not.toContain('cmt83vftr007l912we33eldkp');
    });

    it('names the event, the seats and the time', () => {
      const out = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        reference: 'ETG-IND-2026-000123',
        eventTitle: 'Movie 1',
        startsAt: '2026-08-25T15:58:00.000Z',
        seats: 'A1, A2',
        tickets: 2,
      });
      expect(out.subject).toContain('Movie 1');
      expect(out.body).toContain('2 tickets');
      expect(out.body).toContain('Seats A1, A2');
      expect(out.body).toContain('25 Aug 2026');
    });

    it('still reads as a sentence when a queued older payload lacks the new fields', () => {
      // Messages scheduled before this change carry only bookingId and tickets. They must
      // degrade to a shorter sentence, not one with holes in it.
      const out = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        bookingId: 'bk-42',
        tickets: 1,
      });
      expect(out.body).toContain('1 ticket confirmed');
      expect(out.body).toContain('bk-42');
      expect(out.body).not.toContain('undefined');
      expect(out.body).not.toMatch(/\son\s\./);
    });

    /*
      Reported from QA: the ticket said 9:28 pm and the notification said 8:58 am the next
      day. Both rendered the same instant — the pages use the reader's browser zone, and this
      template had Asia/Kolkata hardcoded. A showtime is not a fact about the reader.
    */
    it('quotes the time at the VENUE, and names the zone', () => {
      const out = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        reference: 'ETG-IND-2026-000011',
        eventTitle: 'Movie 1',
        startsAt: '2026-08-26T03:28:00.000Z',
        timeZone: 'Asia/Kolkata',
        tickets: 2,
      });
      expect(out.body).toContain('26 Aug 2026');
      expect(out.body).toContain('8:58');
      // Unlabelled is the ambiguity that produced the report in the first place.
      expect(out.body).toMatch(/\((GMT\+5:30|IST)\)/);
    });

    it('renders the same instant differently for a venue in another zone', () => {
      // The property that matters: the clock follows the cinema, not the server.
      const at = '2026-08-26T03:28:00.000Z';
      const ist = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        startsAt: at,
        timeZone: 'Asia/Kolkata',
        tickets: 1,
      }).body;
      const chicago = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        startsAt: at,
        timeZone: 'America/Chicago',
        tickets: 1,
      }).body;
      expect(ist).not.toBe(chicago);
      expect(ist).toContain('26 Aug 2026');
      expect(chicago).toContain('25 Aug 2026');
    });

    it('falls back to UTC and says so rather than guessing the server zone', () => {
      const out = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        startsAt: '2026-08-26T03:28:00.000Z',
        tickets: 1,
      });
      expect(out.body).toContain('(UTC)');
    });

    it('survives an unresolvable timezone rather than losing the confirmation', () => {
      const out = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', {
        startsAt: '2026-08-26T03:28:00.000Z',
        timeZone: 'Mars/Olympus_Mons',
        tickets: 1,
      });
      expect(out.body).toContain('(UTC)');
      expect(out.body).toContain('1 ticket confirmed');
    });

    it('shows a refund as money, not as minor units', () => {
      const out = svc.render(NotificationType.REFUND_COMPLETED, 'en', {
        reference: 'ETG-IND-2026-000123',
        amountMinor: 31600,
        currency: 'INR',
      });
      expect(out.body).toContain('₹316');
      expect(out.body).not.toContain('minor units');
      expect(out.body).not.toContain('31600');
    });

    it('pluralises rather than printing "1 ticket(s)"', () => {
      const one = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', { tickets: 1 });
      const two = svc.render(NotificationType.BOOKING_CONFIRMED, 'en', { tickets: 2 });
      expect(one.body).toContain('1 ticket ');
      expect(two.body).toContain('2 tickets');
      expect(one.body).not.toContain('(s)');
    });
  });

  /*
    Reported from QA: "Payment failed notifications not helping to understand anything". It
    read "We could not process the payment for booking cmtwoqn9g000aediehsf66ngg. Please try
    again." — a database id, because an unpaid booking has no reference; no event, no amount,
    no reason; and it arrived twice for two attempts.
  */
  describe('a failed payment says what, how much, why and what now', () => {
    const failed = {
      bookingId: 'cmtwoqn9g000aediehsf66ngg',
      reference: '',
      eventTitle: 'Kantara Chapter 1',
      startsAt: '2026-09-12T14:30:00.000Z',
      timeZone: 'Asia/Kolkata',
      amountMinor: 52_282,
      currency: 'INR',
      reason: 'INTERNATIONAL_CARD_NOT_ACCEPTED',
      heldUntil: '2026-09-11T21:05:00.000Z',
    };

    it('names the event in the subject', () => {
      expect(svc.render(NotificationType.PAYMENT_FAILED, 'en', failed).subject).toBe(
        'Payment failed for Kantara Chapter 1',
      );
    });

    it('never quotes the database id', () => {
      const out = svc.render(NotificationType.PAYMENT_FAILED, 'en', failed);
      expect(`${out.subject} ${out.body}`).not.toContain('cmtwoqn9g');
      // Nor for a payload queued before these fields existed, which carried only the id.
      const old = svc.render(NotificationType.PAYMENT_FAILED, 'en', { bookingId: 'bk-1' });
      expect(`${old.subject} ${old.body}`).not.toContain('bk-1');
      expect(old.body).not.toMatch(/[{}]/);
    });

    it('states the amount, the show time at the venue, and that no tickets were issued', () => {
      const { body } = svc.render(NotificationType.PAYMENT_FAILED, 'en', failed);
      expect(body).toContain('₹522.82');
      expect(body).toContain('Kantara Chapter 1');
      expect(body).toMatch(/12 Sept?,? 2026/);
      /*
        The SENTENCE the copy is allowed to change; the FACT it states is not. Asserted on the
        words "did not issue" rather than one fixed phrasing, so the plain-language pass that
        rewrote this line does not fail a test whose point is that the buyer is told no tickets
        exist — while deleting that reassurance still does.
      */
      expect(body).toMatch(/did not issue any tickets|no tickets were issued/);
    });

    it('says WHY, in words a buyer can act on', () => {
      const { body } = svc.render(NotificationType.PAYMENT_FAILED, 'en', failed);
      expect(body).toContain('issued outside India');
      expect(body).toContain('Use a card issued in India or another payment method');
    });

    it('says how long the seats are held, at the venue clock', () => {
      // 21:05 UTC is 2:35 the next morning in Kolkata.
      const { body } = svc.render(NotificationType.PAYMENT_FAILED, 'en', failed);
      expect(body).toMatch(/held until 2:35/);
    });

    it('invents no reason when the provider gave none it recognised', () => {
      const { body } = svc.render(NotificationType.PAYMENT_FAILED, 'en', {
        ...failed,
        reason: 'UNKNOWN',
      });
      expect(body).not.toMatch(/outside India|declined|funds|OTP|timed out/);
      expect(body).toContain('did not go through');
    });

    it('offers a way forward even when the hold time is unknown', () => {
      const { body } = svc.render(NotificationType.PAYMENT_FAILED, 'en', {
        ...failed,
        heldUntil: '',
      });
      expect(body).not.toContain('held until');
      expect(body).toContain('start a new booking');
    });

    it('is written in French for a French reader', () => {
      const out = svc.render(NotificationType.PAYMENT_FAILED, 'fr-CA', failed);
      expect(out.subject).toBe('Échec du paiement pour Kantara Chapter 1');
      expect(out.body).toContain("émise hors de l'Inde");
      expect(out.body).not.toMatch(/did not go through|issued outside/);
    });
  });

  it('falls back to en when the requested locale is missing', () => {
    const enOut = svc.render(NotificationType.REFUND_COMPLETED, 'en', { bookingId: 'bk-9' });
    const frOut = svc.render(NotificationType.REFUND_COMPLETED, 'fr', { bookingId: 'bk-9' });
    expect(frOut).toEqual(enOut);
  });

  it('falls back to a generic template for an unknown type', () => {
    const out = svc.render('MYSTERY_TYPE' as NotificationType, 'en', { foo: 'bar' });
    // Plain words, and never the payload: it can hold ids and fields nobody should be shown.
    expect(out.subject).toBe('You have a new notification');
    expect(out.body).toBe('Open ETicketsGo to see the details.');
    expect(out.body).not.toContain('bar');
    expect(out.body).not.toContain('MYSTERY_TYPE');
  });

  it('tells the organizer why the platform paused their event, and that it is back on sale', () => {
    const paused = svc.render(NotificationType.EVENT_PAUSED_BY_ADMIN, 'en', {
      eventId: 'ev-1',
      eventTitle: 'Standup Night',
      reason: 'Add the age limit, then tell us.',
    });
    expect(paused.subject).toBe("ETicketsGo paused sales for 'Standup Night'");
    expect(paused.body).toContain('Reason: Add the age limit, then tell us. Tickets already sold');
    expect(paused.body).not.toContain('..');
    expect(paused.body).toMatch(/Only ETicketsGo can lift this pause/);

    const noReason = svc.render(NotificationType.EVENT_PAUSED_BY_ADMIN, 'en', {
      eventTitle: 'Standup Night',
      reason: '',
    });
    expect(noReason.body).not.toContain('Reason:');

    const resumed = svc.render(NotificationType.EVENT_RESUMED_BY_ADMIN, 'fr-CA', {
      eventTitle: 'Standup Night',
    });
    expect(resumed.subject).toContain('Standup Night');
    expect(resumed.body).toMatch(/de nouveau en vente/);
  });
});

/*
  F1: the show-cancelled message told a buyer who paid cash at the counter "A refund will
  follow". No refund follows a cash sale: the cash is given back at the venue.
*/
describe('SHOW_CANCELLED: cash buyers are told where their cash comes back', () => {
  const svc = new NotificationTemplateService();
  const base = {
    reference: 'ETG-IND-2026-000099',
    eventTitle: 'Walk Show',
    startsAt: '2026-10-20T13:30:00.000Z',
    timeZone: 'Asia/Kolkata',
  };
  const cash = { ...base, paidInCash: true, amountMinor: 93_540, currency: 'INR' };

  it('an online buyer keeps the refund wording', () => {
    const en = svc.render(NotificationType.SHOW_CANCELLED, 'en', base);
    expect(en.body).toContain('A refund will follow.');
    const fr = svc.render(NotificationType.SHOW_CANCELLED, 'fr-CA', base);
    expect(fr.body).toContain('Un remboursement suivra.');
  });

  it('a cash buyer is told the cash comes back at the box office, with amount and reference', () => {
    const en = svc.render(NotificationType.SHOW_CANCELLED, 'en', cash);
    expect(en.body).not.toMatch(/refund/i);
    expect(en.body).toContain('box office');
    expect(en.body).toContain('ETG-IND-2026-000099');
    expect(en.body).toContain('935.40');
    // House rule: ASCII-only English copy.
    expect(en.body.replace(/[₹]/g, '')).toMatch(/^[ -~]*$/);

    const fr = svc.render(NotificationType.SHOW_CANCELLED, 'fr-CA', cash);
    expect(fr.body).not.toMatch(/rembours/i);
    expect(fr.body).toContain('billetterie');
    expect(fr.body).toContain('argent comptant');
    expect(fr.body).toContain('ETG-IND-2026-000099');
    expect(fr.body).toContain('935,40');
  });

  it('a walk-up sale with no buyer email tells the organization whom to repay, and how much', () => {
    const org = { ...cash, cashRecipient: 'ORGANIZER', buyerName: 'Walk Counter Buyer' };
    for (const locale of ['en', 'fr-CA'] as const) {
      const out = svc.render(NotificationType.SHOW_CANCELLED, locale, org);
      expect(out.body).toContain('Walk Counter Buyer');
      expect(out.body).toContain('ETG-IND-2026-000099');
      expect(out.body).toMatch(/935[.,]40/);
      expect(out.body).toContain('Mark as given back');
      expect(out.body).not.toMatch(/refund will follow|remboursement suivra/i);
    }
    const en = svc.render(NotificationType.SHOW_CANCELLED, 'en', org);
    expect(en.subject).toBe('Show cancelled: cash to give back');
  });
});

describe('REFUND_COMPLETED follows the stage the refund is really in', () => {
  const svc = new NotificationTemplateService();
  const base = {
    bookingId: 'bk-1',
    reference: 'ETG-IND-2026-000024',
    currency: 'INR',
    amountMinor: 60000,
  };

  it('says the money was sent to the bank, not that it arrived, while processing', () => {
    for (const locale of ['en', 'fr-CA']) {
      const out = svc.render(NotificationType.REFUND_COMPLETED, locale, {
        ...base,
        stage: 'processing',
      });
      expect(out.subject).not.toMatch(/complete|effectu/i);
      expect(out.body).toContain('ETG-IND-2026-000024');
    }
    const en = svc.render(NotificationType.REFUND_COMPLETED, 'en', {
      ...base,
      stage: 'processing',
    });
    expect(en.subject).toBe('Your refund has been sent to your bank');
  });

  it('keeps the completed wording when the provider completed it, and for older payloads', () => {
    for (const payload of [{ ...base, stage: 'completed' }, base]) {
      expect(svc.render(NotificationType.REFUND_COMPLETED, 'en', payload).subject).toBe(
        'Your refund is complete',
      );
    }
  });
});
