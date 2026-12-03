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

  it('paid outside the console: says it was paid directly and that nothing more will follow', () => {
    const phonepe = svc.render(NotificationType.PAYOUT_PAID, 'en', {
      amountMinor: 553_500,
      currency: 'INR',
      reference: 'T2611301234',
      method: 'PhonePe',
      methodCode: 'PHONEPE',
    });
    expect(phonepe.subject).toBe('Paid: ₹5,535');
    expect(phonepe.body).toBe(
      'We have recorded ₹5,535 paid to you directly by PhonePe (reference T2611301234). This payment has already been made, so no further transfer will follow for the bookings it covers. Open Payouts to see every booking it covers.',
    );
    // Never the bank-transfer wording: it has already arrived, and maybe not in a bank account.
    expect(phonepe.body).not.toMatch(/bank account|working day|bank reference/);

    const other = svc.render(NotificationType.PAYOUT_PAID, 'en', {
      amountMinor: 10_000,
      currency: 'INR',
      method: 'Other',
      methodCode: 'OTHER',
    });
    expect(other.body).toMatch(/^We have recorded ₹100 paid to you directly\. This payment/);
    const bank = svc.render(NotificationType.PAYOUT_PAID, 'en', {
      amountMinor: 10_000,
      currency: 'INR',
      method: 'Bank transfer',
      methodCode: 'BANK_TRANSFER',
    });
    expect(bank.body).toContain('paid to you directly by bank transfer.');
    const fr = svc.render(NotificationType.PAYOUT_PAID, 'fr-CA', {
      amountMinor: 5_000,
      currency: 'CAD',
      reference: 'R-1',
      method: 'UPI',
      methodCode: 'UPI',
    });
    expect(fr.body).toContain(
      'versé directement par UPI (référence R-1). Ce paiement a déjà été effectué',
    );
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
