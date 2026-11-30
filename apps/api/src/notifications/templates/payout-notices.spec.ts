import { NotificationType } from '@eticketsgo/shared-types';
import { NotificationTemplateService } from './notification-template.service';

/*
  The manual ledger's two organizer notices. What they must never do: present the fees buyers
  paid as taken from the organizer, print a bank account number, or leave a hole where an
  optional value is missing.
*/
describe('payout notices', () => {
  const svc = new NotificationTemplateService();

  it('ready: the amount, the bookings and the events, and buyer fees are not deducted', () => {
    const out = svc.render(NotificationType.PAYOUT_READY, 'en', {
      amountMinor: 553_500,
      currency: 'INR',
      bookingCount: 15,
      eventTitles: 'Stitch and Spills',
    });
    expect(out.subject).toBe('Settlement ready: ₹5,535');
    expect(out.body).toContain('₹5,535 for your ticket sales: 15 bookings from Stitch and Spills');
    expect(out.body).toContain('Fees your buyers paid on top of the ticket price are not deducted');
    expect(out.body).not.toMatch(/\d{9,}/);
  });

  it('ready: says "your events" when no titles were sent', () => {
    const out = svc.render(NotificationType.PAYOUT_READY, 'en', {
      amountMinor: 5_000,
      currency: 'USD',
      bookingCount: 1,
    });
    expect(out.subject).toBe('Settlement ready: $50.00');
    expect(out.body).toContain('1 booking from your events');
  });

  it('paid: names the bank reference when there is one, and reads cleanly without', () => {
    const withRef = svc.render(NotificationType.PAYOUT_PAID, 'en', {
      amountMinor: 553_500,
      currency: 'INR',
      reference: 'UTR123456',
    });
    expect(withRef.subject).toBe('Paid: ₹5,535');
    expect(withRef.body).toContain('to your bank account with bank reference UTR123456.');
    const without = svc.render(NotificationType.PAYOUT_PAID, 'en', {
      amountMinor: 553_500,
      currency: 'INR',
    });
    expect(without.body).toContain('to your bank account. It can take');
  });

  it('has French for Quebec', () => {
    const out = svc.render(NotificationType.PAYOUT_PAID, 'fr-CA', {
      amountMinor: 5_000,
      currency: 'CAD',
      reference: 'WIRE-9',
    });
    expect(out.subject).toMatch(/^Versé : /);
    expect(out.body).toContain('avec la référence bancaire WIRE-9');
  });
});
