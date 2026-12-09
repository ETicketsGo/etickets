import { NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from './notification-template.service';
import { buildEmailView } from './email-view';
import { renderEmailHtml } from './email-html';
import {
  STAGE_VARIANTS,
  longNames,
  payloadsFor,
  sparse,
  specialCharacters,
  type Payload,
} from './email-fixtures';

/**
 * What each email says, for every type, in both languages and both markets.
 *
 * These are not snapshots of the wording: they pin the rules that make an email readable by a
 * person - a panel of facts instead of a sentence repeating them, no database id anywhere a
 * reader sees, no JSON, no doubled full stop, a currency in words - so a new type or a new
 * variant cannot quietly break them.
 */
const svc = new NotificationTemplateService();
const LOCALES = ['en', 'fr-CA'] as const;
const TYPES = Object.values(NotificationType);

function view(type: NotificationType, payload: Payload, locale: 'en' | 'fr-CA' = 'en') {
  const rendered = svc.render(type, locale, payload);
  return {
    rendered,
    view: buildEmailView({
      type,
      locale,
      subject: rendered.subject,
      body: rendered.body,
      payload,
      helpUrl: 'https://qa.eticketsgo.com/help',
    }),
  };
}

/** Everything a reader sees, apart from the "Reference" block set aside for investigators. */
function visibleText(type: NotificationType, payload: Payload, locale: 'en' | 'fr-CA' = 'en') {
  const { rendered, view: v } = view(type, payload, locale);
  return [
    rendered.subject,
    rendered.body,
    v.preheader,
    ...v.paragraphs,
    ...v.rows.flatMap((r) => [r.label, r.value]),
  ].join('\n');
}

const INDIA = payloadsFor('IN');
const USA = payloadsFor('US');

describe('every notification type has real words', () => {
  it.each(TYPES)('%s has a template', (type) => {
    expect(svc.hasTemplate(type)).toBe(true);
  });

  it.each(TYPES)(
    '%s renders in both languages and both markets with nothing left unfilled',
    (type) => {
      for (const locale of LOCALES) {
        for (const payload of [INDIA[type], USA[type]]) {
          const text = visibleText(type, payload, locale);
          expect(text).not.toMatch(/\{[a-zA-Z]+\}/);
          expect(text).not.toMatch(/undefined|\[object|NaN/);
          expect(text).not.toContain('emails.');
          // The email as a whole must render, and name its language.
          const html = renderEmailHtml(view(type, payload, locale).view);
          expect(html).toContain(`lang="${locale}"`);
        }
      }
    },
  );

  it.each(TYPES)('%s shows no database id to the reader', (type) => {
    for (const locale of LOCALES) {
      // A link may carry an id in its path; it is the sentence's link, not a thing to read.
      const text = visibleText(type, INDIA[type], locale).replace(/https?:\/\/\S+/g, '');
      expect(text).not.toMatch(/cm[a-z]+example/);
    }
  });

  it.each(TYPES)('%s survives long names, missing fields and special characters', (type) => {
    for (const transform of [longNames, sparse, specialCharacters]) {
      for (const locale of LOCALES) {
        const payload = transform(INDIA[type]);
        const text = visibleText(type, payload, locale);
        expect(text).not.toMatch(/\{[a-zA-Z]+\}/);
        expect(text).not.toMatch(/undefined|\[object|NaN/);
        // Markup in a name is text, never markup.
        const html = renderEmailHtml(view(type, payload, locale).view);
        expect(html).not.toContain('<script>');
      }
    }
  });

  it('never prints a payload as JSON, however it is shaped', () => {
    const out = svc.render('SOMETHING_NEW' as NotificationType, 'en', {
      ticketId: 'cmsecret',
      nested: { a: 1 },
    });
    expect(out.body).toBe('Open ETicketsGo to see the details.');
    expect(out.body + out.subject).not.toMatch(/[{}]|cmsecret|SOMETHING_NEW/);
    const fr = svc.render('SOMETHING_NEW' as NotificationType, 'fr-CA', {});
    expect(fr.body).not.toMatch(/[{}]/);
  });

  it('uses no dash or curly quote in the English copy', () => {
    for (const type of TYPES) {
      for (const payload of [INDIA[type], USA[type]]) {
        expect(visibleText(type, payload)).not.toMatch(/[\u2013\u2014\u2018\u2019\u201c\u201d]/);
      }
    }
  });
});

describe('the four types that used to fall back to JSON', () => {
  it.each([
    NotificationType.SETTLEMENT_RELEASED,
    NotificationType.TRANSFER_FAILED,
    NotificationType.PAYMENT_DISPUTE_OPENED,
    NotificationType.PAYMENT_DISPUTE_CLOSED,
  ])('%s has its own subject and body', (type) => {
    for (const locale of LOCALES) {
      const out = svc.render(type, locale, INDIA[type]);
      expect(out.subject).not.toContain('Notification');
      expect(out.subject).not.toContain(type);
      expect(out.body).not.toMatch(/[{}"]/);
      expect(out.body).not.toContain(type);
    }
  });

  it('SETTLEMENT_RELEASED names the amount only when the producer names the currency', () => {
    const withCurrency = view(
      NotificationType.SETTLEMENT_RELEASED,
      USA[NotificationType.SETTLEMENT_RELEASED],
    );
    expect(withCurrency.view.rows).toEqual([
      { label: 'Event', value: 'Boise Jazz Night' },
      { label: 'Amount', value: '$3,125.00' },
    ]);
    // A message queued before the producer sent a currency: INR is not a safe guess for a US organizer.
    const noCurrency = view(NotificationType.SETTLEMENT_RELEASED, {
      settlementId: 'cmsettlementexample',
      amountMinor: 312_500,
    });
    expect(noCurrency.view.rows).toEqual([]);
    expect(noCurrency.rendered.body).not.toContain('3,125');
    expect(noCurrency.rendered.body).not.toContain('\u20b9');
  });

  it('TRANSFER_FAILED explains a known code in words and keeps an unknown one out of the prose', () => {
    const known = view(NotificationType.TRANSFER_FAILED, {
      settlementId: 's1',
      error: 'reversal-refused',
    });
    expect(known.view.rows).toEqual([
      { label: 'What happened', value: 'The payment provider refused to reverse the transfer.' },
    ]);
    const full = view(NotificationType.TRANSFER_FAILED, USA[NotificationType.TRANSFER_FAILED]);
    expect(full.view.rows).toEqual([
      { label: 'Organizer', value: 'Treasure Valley Arts' },
      { label: 'Event', value: 'Boise Jazz Night' },
      { label: 'Settlement amount', value: '$3,125.00' },
      { label: 'What happened', value: 'The payment provider refused to reverse the transfer.' },
    ]);
    const webhook = view(NotificationType.TRANSFER_FAILED, {
      settlementId: 's1',
      error: 'provider-transfer-failed',
    });
    expect(webhook.view.rows[0].value).toBe(
      'The payment provider reported that the transfer failed.',
    );
    const unknown = view(NotificationType.TRANSFER_FAILED, {
      settlementId: 's1',
      error: 'route balance low',
    });
    expect(unknown.view.rows).toEqual([]);
    expect(unknown.rendered.body).not.toContain('route balance low');
    expect(unknown.view.technical?.rows.map((r) => r.value)).toEqual(['s1', 'route balance low']);
  });
});

describe('PAYMENT_DISPUTE_OPENED', () => {
  it('shows the amount, booking, event and reason, with the dispute id only in the technical block', () => {
    const v = view(
      NotificationType.PAYMENT_DISPUTE_OPENED,
      USA[NotificationType.PAYMENT_DISPUTE_OPENED],
    ).view;
    expect(v.rows).toEqual([
      { label: 'Amount', value: '$85.00' },
      { label: 'Booking reference', value: 'ETG-USA-2026-000031' },
      { label: 'Event', value: 'Boise Jazz Night' },
      { label: 'Reason', value: 'Fraud claimed' },
    ]);
    expect(v.rows.map((r) => r.value).join(' ')).not.toContain('cmdisputeexample');
    expect(v.technical?.rows.map((r) => r.value)).toEqual(['cmdisputeexample']);
    expect(v.paragraphs[0]).toContain('Open the dispute in the admin console');
  });

  it('shows no raw provider code for a reason it has no words for', () => {
    const v = view(NotificationType.PAYMENT_DISPUTE_OPENED, {
      disputeId: 'd1',
      reason: 'some_new_code',
    }).view;
    expect(v.rows).toEqual([]);
  });
});

describe('a panel replaces the sentence, and shows only what the producer sent', () => {
  it('PAYMENT_FAILED: facts as rows, in the buyer market, with the zone named', () => {
    const india = view(
      NotificationType.PAYMENT_FAILED,
      INDIA[NotificationType.PAYMENT_FAILED],
    ).view;
    expect(india.rows.map((r) => r.label)).toEqual([
      'Event',
      'When',
      'Amount',
      'Reason',
      'Seats held until',
    ]);
    expect(india.rows.find((r) => r.label === 'Amount')?.value).toBe('\u20b91,299');
    expect(india.rows.find((r) => r.label === 'When')?.value).toContain('(IST)');
    const usa = view(NotificationType.PAYMENT_FAILED, USA[NotificationType.PAYMENT_FAILED]).view;
    expect(usa.rows.find((r) => r.label === 'Amount')?.value).toBe('$85.00');
    expect(usa.rows.find((r) => r.label === 'When')?.value).toContain('(MDT)');
    // The lead does not repeat the facts the rows carry.
    expect(india.paragraphs.join(' ')).not.toContain('Ilakathamafiliya');
  });

  it('a missing field omits its row and an empty payload falls back to the sentence', () => {
    const noAmount = view(NotificationType.PAYMENT_FAILED, {
      ...INDIA[NotificationType.PAYMENT_FAILED],
      amountMinor: '',
      reason: 'UNKNOWN',
      heldUntil: '',
    }).view;
    expect(noAmount.rows.map((r) => r.label)).toEqual(['Event', 'When']);
    expect(noAmount.paragraphs[1]).toBe('You can start a new booking at any time.');
    const empty = view(NotificationType.BOOKING_CANCELLED, {});
    expect(empty.view.rows).toEqual([]);
    expect(empty.view.paragraphs).toEqual([empty.rendered.body]);
  });

  it('SHOW_CHANGED shows the old and the new time, or the new time alone when there is no old one', () => {
    const p = INDIA[NotificationType.SHOW_CHANGED];
    const v = view(NotificationType.SHOW_CHANGED, p).view;
    expect(v.rows.map((r) => r.label)).toEqual(['Event', 'Was', 'Now', 'Booking reference']);
    expect(v.rows[1].value).not.toBe(v.rows[2].value);
    const old = view(NotificationType.SHOW_CHANGED, { ...p, previousStartsAt: '' }).view;
    expect(old.rows.map((r) => r.label)).toEqual(['Event', 'New time', 'Booking reference']);
  });

  it('SHOW_CANCELLED has a panel for each of its four readers', () => {
    const base = INDIA[NotificationType.SHOW_CANCELLED];
    const labels = (extra: Payload) =>
      view(NotificationType.SHOW_CANCELLED, { ...base, ...extra }).view.rows.map((r) => r.label);
    expect(labels({})).toEqual(['Event', 'When', 'Booking reference']);
    expect(labels({ paidInCash: true, amountMinor: 5000 })).toContain('Paid in cash');
    expect(
      labels({ paidInCash: true, amountMinor: 5000, cashRecipient: 'ORGANIZER', buyerName: 'Sam' }),
    ).toEqual(['Event', 'When', 'Booking reference', 'Buyer', 'Amount to give back']);
    const free = view(NotificationType.SHOW_CANCELLED, {
      ...base,
      refundStatus: 'NOTHING_TO_REFUND',
    }).view;
    expect(free.paragraphs[0]).toContain('nothing to refund');
  });

  it('refunds show the amount in the booking currency and keep the refund id out of the rows', () => {
    for (const type of [NotificationType.REFUND_REQUESTED, NotificationType.REFUND_COMPLETED]) {
      const usa = view(type, USA[type]).view;
      expect(usa.rows.find((r) => r.label === 'Refund amount')?.value).toBe('$85.00');
      expect(usa.rows.map((r) => r.value).join(' ')).not.toContain('cmrefundexample');
      expect(usa.technical?.title).toBe('Reference');
      expect(usa.technical?.rows[0].value).toBe('cmrefundexample');
    }
  });

  it('LATE_PAYMENT_UPDATE shows the time in the show zone, and leaves it out without a zone', () => {
    const p = INDIA[NotificationType.LATE_PAYMENT_UPDATE];
    const v = view(NotificationType.LATE_PAYMENT_UPDATE, p).view;
    expect(v.rows.map((r) => r.label)).toEqual(['Event', 'When', 'Amount', 'Refund reference']);
    const noZone = view(NotificationType.LATE_PAYMENT_UPDATE, { ...p, timeZone: '' }).view;
    expect(noZone.rows.map((r) => r.label)).toEqual(['Event', 'Amount', 'Refund reference']);
    const received = view(NotificationType.LATE_PAYMENT_UPDATE, {
      ...INDIA[NotificationType.LATE_PAYMENT_UPDATE],
      stage: 'RECEIVED',
      refundId: '',
    }).view;
    expect(received.rows.map((r) => r.label)).toEqual(['Event', 'When', 'Amount']);
  });

  it('TICKET_CHECKED_IN shows the printed serial and never the ticket id', () => {
    const p = { ticketId: 'cmticketexample', reference: 'ETG-1', eventTitle: 'Show' };
    const out = view(NotificationType.TICKET_CHECKED_IN, p);
    expect(out.rendered.body).toBe('Your ticket has been checked in.');
    expect(out.view.rows.map((r) => r.label)).toEqual(['Event', 'Booking reference']);
    const withSerial = view(NotificationType.TICKET_CHECKED_IN, { ...p, serial: 'TKT-9931' });
    expect(withSerial.rendered.body).toBe('Ticket TKT-9931 has been checked in.');
    expect(withSerial.view.rows.map((r) => r.value)).toContain('TKT-9931');
  });

  it('ATTENDEE_INVITED does not present a ticket id as a booking reference', () => {
    const v = view(NotificationType.ATTENDEE_INVITED, {
      ticketId: 'cmticketexample',
      ref: 'cmticketexample',
    });
    expect(v.view.rows).toEqual([]);
    const ok = view(NotificationType.ATTENDEE_INVITED, {
      ticketId: 'cmticketexample',
      ref: 'ETG-1',
    });
    expect(ok.view.rows).toEqual([{ label: 'Booking reference', value: 'ETG-1' }]);
  });

  it('names no internal id in the ticket messages', () => {
    for (const type of [
      NotificationType.ATTENDEE_DECLINED,
      NotificationType.TICKET_TRANSFERRED,
      NotificationType.SHARE_VIEWED,
      NotificationType.SHARE_REVOKED,
    ]) {
      for (const locale of LOCALES) {
        const out = svc.render(type, locale, { ticketId: 'cmticketexample' });
        expect(out.body).not.toContain('cmticketexample');
        expect(out.body).not.toMatch(/[{}]/);
      }
    }
    expect(svc.render(NotificationType.TICKET_TRANSFERRED, 'en', {}).body).toMatch(/your ticket/i);
  });

  it('team, organization and event messages carry their facts as rows', () => {
    const team = view(
      NotificationType.TEAM_INVITATION,
      INDIA[NotificationType.TEAM_INVITATION],
    ).view;
    expect(team.rows.map((r) => `${r.label}: ${r.value}`)).toEqual([
      'Organization: Vijayawada Live',
      'Role: Manager',
      'Invited by: Asha Rao',
      'Link works for: 7 days',
    ]);
    expect(team.cta?.label).toBe('Open the invitation');
    const rejected = view(
      NotificationType.ORGANIZATION_REJECTED,
      INDIA[NotificationType.ORGANIZATION_REJECTED],
    ).view;
    expect(rejected.rows.map((r) => r.label)).toEqual(['Organizer', 'Reason']);
    const paused = view(
      NotificationType.EVENT_PAUSED_BY_ADMIN,
      INDIA[NotificationType.EVENT_PAUSED_BY_ADMIN],
    ).view;
    expect(paused.rows.map((r) => r.label)).toEqual(['Event', 'Reason']);
  });

  it('payout messages show amount, bookings and the reference the producer sent', () => {
    const ready = view(NotificationType.PAYOUT_READY, USA[NotificationType.PAYOUT_READY]).view;
    expect(ready.rows.map((r) => `${r.label}: ${r.value}`)).toEqual([
      'Amount: $3,125.00',
      'Bookings: 38 bookings',
      'Events: Boise Jazz Night, Open Mic Night and 2 more',
    ]);
    const paid = view(NotificationType.PAYOUT_PAID, INDIA[NotificationType.PAYOUT_PAID]).view;
    expect(paid.rows.map((r) => r.label)).toEqual(['Amount', 'Bank reference']);
    const noReference = view(NotificationType.PAYOUT_PAID, {
      amountMinor: 100,
      currency: 'USD',
    }).view;
    expect(noReference.rows.map((r) => r.label)).toEqual(['Amount']);
  });

  it('billing shows the plan and the date it works until, formatted as a date', () => {
    const v = view(
      NotificationType.BILLING_PAYMENT_FAILED,
      INDIA[NotificationType.BILLING_PAYMENT_FAILED],
    );
    expect(v.view.rows).toEqual([
      { label: 'Plan', value: 'Pro' },
      { label: 'Plan works until', value: '20 Dec 2026' },
    ]);
    expect(v.rendered.subject).toContain('20 Dec 2026');
    expect(v.rendered.subject).not.toContain('2026-12-20');
  });

  it('a grace-period notice without its end date reads as past due, never "ends on -"', () => {
    for (const stage of ['GRACE', 'GRACE_ENDING']) {
      const v = view(NotificationType.BILLING_PAYMENT_FAILED, {
        stage,
        planName: 'Pro',
        deadline: '',
      });
      const text = `${v.rendered.subject}
${v.rendered.body}`;
      expect(text).not.toMatch(/ on -|until\.| - $/m);
      expect(v.rendered.subject).toBe(
        view(NotificationType.BILLING_PAYMENT_FAILED, { stage: 'PAST_DUE', planName: 'Pro' })
          .rendered.subject,
      );
    }
  });

  it('fee schedule messages put version numbers in the Reference block', () => {
    const awaiting = view(NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL, {
      kind: 'EMERGENCY_ROLLBACK',
      currency: 'USD',
      actorEmail: 'a@example.com',
      version: 8,
      restoredVersion: 6,
    }).view;
    expect(awaiting.rows.map((r) => r.label)).toEqual(['Currency', 'Submitted by']);
    expect(awaiting.technical?.rows.map((r) => `${r.label}: ${r.value}`)).toEqual([
      'Version: 8',
      'Restored from version: 6',
    ]);
  });
});

describe('a bank account change names the currency in words, not in the subject', () => {
  it.each(['INR', 'USD'])('%s: no code in the subject, and a Payout currency row', (currency) => {
    for (const change of ['SAVED', 'VERIFIED', 'REJECTED', 'CONFIRMED', 'DISPUTED']) {
      const out = view(NotificationType.PAYOUT_ACCOUNT_UPDATED, {
        currency,
        bankName: 'Some Bank',
        accountLast4: '1234',
        version: 4,
        change,
        changedFields: ['accountNumber'],
      });
      expect(out.rendered.subject).not.toMatch(/INR|USD/);
      const row = out.view.rows.find((r) => r.label === 'Payout currency');
      expect(row?.value).toBe(currency === 'INR' ? 'Indian rupee (INR)' : 'US dollar (USD)');
      expect(out.rendered.body).not.toContain('version');
      expect(out.view.technical?.rows).toEqual([{ label: 'Version', value: '4' }]);
    }
  });

  it('speaks French in the row', () => {
    const out = view(
      NotificationType.PAYOUT_ACCOUNT_UPDATED,
      { currency: 'USD', bankName: 'B', accountLast4: '1', change: 'SAVED' },
      'fr-CA',
    );
    expect(out.view.rows.find((r) => r.label === 'Devise du versement')?.value).toBe(
      'dollar am\u00e9ricain (USD)',
    );
  });
});

describe('a reason ending in a full stop does not double it', () => {
  const reasons = ['The poster is not licensed.', 'The poster is not licensed', 'No!', 'Why?  '];
  it.each(reasons)('%j', (reason) => {
    const cases: [NotificationType, Payload][] = [
      [NotificationType.EVENT_REJECTED, { eventTitle: 'Show', reason }],
      [NotificationType.ORGANIZATION_REJECTED, { organizationName: 'Org', reason }],
      [NotificationType.EVENT_PAUSED_BY_ADMIN, { eventTitle: 'Show', reason }],
      [NotificationType.EVENT_NOT_SELLABLE, { eventTitle: 'Show', reason }],
      [
        NotificationType.PAYOUT_ACCOUNT_UPDATED,
        { change: 'REJECTED', currency: 'INR', bankName: 'B', accountLast4: '1', reason },
      ],
    ];
    for (const [type, payload] of cases) {
      for (const locale of LOCALES) {
        const out = svc.render(type, locale, payload);
        expect(out.body).not.toMatch(/[.!?]{2}/);
        expect(out.body).not.toMatch(/\.\s*\./);
      }
    }
  });

  it('an unterminated NOT_SELLABLE reason still reads as a sentence before the next one', () => {
    const out = svc.render(NotificationType.EVENT_NOT_SELLABLE, 'en', {
      eventTitle: 'Show',
      reason: 'Seat category A has no price',
    });
    expect(out.body).toContain('Seat category A has no price. Open the event');
  });
});

describe('links lifted out of a sentence leave a sentence behind', () => {
  it('the password reset reads cleanly without its URL', () => {
    const { view: v } = view(NotificationType.PASSWORD_RESET_REQUESTED, {
      link: 'https://qa.eticketsgo.com/reset-password?token=abc',
      minutes: '30',
    });
    expect(v.paragraphs[0]).toBe(
      'Open this link to choose a new password. It works once and expires in 30 minutes. ' +
        'If you did not ask for this, ignore this message - your password has not changed.',
    );
    expect(v.cta?.url).toBe('https://qa.eticketsgo.com/reset-password?token=abc');
    // The full stop after the link is not part of the link.
    expect(v.cta?.url.endsWith('.')).toBe(false);
  });

  it('a share link sentence ends with a full stop', () => {
    const { view: v } = view(NotificationType.SHARE_CREATED, INDIA[NotificationType.SHARE_CREATED]);
    expect(v.paragraphs[0]).toBe(
      'You have been sent view-only access to a ticket. Open the link to view it.',
    );
  });

  it('password and guest-access messages carry no rows', () => {
    for (const type of [
      NotificationType.PASSWORD_RESET_REQUESTED,
      NotificationType.PASSWORD_CHANGED,
      NotificationType.GUEST_BOOKING_ACCESS,
    ]) {
      expect(
        view(type, { ...INDIA[NotificationType.BOOKING_CONFIRMED], ...INDIA[type] }).view.rows,
      ).toEqual([]);
    }
    const guest = visibleText(NotificationType.GUEST_BOOKING_ACCESS, {
      ...INDIA[NotificationType.BOOKING_CONFIRMED],
      link: 'https://qa.eticketsgo.com/booking/access/abc',
    });
    expect(guest).not.toContain('Ilakathamafiliya');
  });
});

describe('stage and kind variants all render', () => {
  it.each(STAGE_VARIANTS.map(([type, label, o]) => [`${type}-${label}`, type, o] as const))(
    '%s',
    (_name, type, overrides) => {
      for (const locale of LOCALES) {
        const payload = { ...INDIA[type], ...overrides };
        const text = visibleText(type, payload, locale);
        expect(text).not.toMatch(/\{[a-zA-Z]+\}/);
        expect(text).not.toMatch(/cm[a-z]+example/);
      }
    },
  );
});

describe('fee schedule notices whose staff account is no longer on record', () => {
  it.each([
    [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL, { currency: 'USD', actorEmail: '' }],
    [
      NotificationType.FEE_SCHEDULE_DECIDED,
      { currency: 'USD', decision: 'APPROVED', deciderEmail: '', version: '3' },
    ],
  ] as const)('%s names "an administrator", never "not provided"', (type, payload) => {
    const en = svc.render(type, 'en', payload as Payload).body;
    const fr = svc.render(type, 'fr-CA', payload as Payload).body;
    expect(en).toMatch(/^An administrator /);
    expect(fr).toMatch(/^Un administrateur /);
    expect(`${en} ${fr}`).not.toMatch(/not provided|non fourni/);
    // Mid-sentence it is lower case and says who is meant.
    expect(`${en} ${fr}`).not.toMatch(/: An administrator|: Un administrateur/);
    if (type === NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL) {
      expect(en).toContain(': the person who submitted it cannot.');
      expect(fr).toContain(": la personne à l'origine de la demande ne le peut pas");
    }
  });
});

describe('a share names its access in words, in the reader language', () => {
  it.each([
    ['VIEW', 'en', 'view-only access'],
    ['view', 'fr-CA', 'Un accès en lecture seule'],
    ['GUEST', 'fr-CA', 'Un accès invité'],
    ['TRANSFER', 'en', 'transfer access'],
    ['SOMETHING_NEW', 'en', 'view-only access'],
  ] as const)('%s in %s reads "%s", never the raw code', (permission, locale, words) => {
    const payload = { permission, url: 'https://qa.eticketsgo.com/share/x', eventTitle: 'Gig' };
    const rendered = svc.render(NotificationType.SHARE_CREATED, locale, payload);
    const html = renderEmailHtml(view(NotificationType.SHARE_CREATED, payload, locale).view);
    expect(`${rendered.body} ${html}`).toContain(words);
    expect(`${rendered.body} ${html}`).not.toMatch(/accès view|sent view access|SOMETHING_NEW/);
  });
});
