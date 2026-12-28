import { resetLanguageStoreForTests } from '@/i18n/language-store';
import { setLanguagePreference } from '@/i18n';
import { feeLines } from '@/features/checkout/fee-lines';
import { describeFreshness } from '@/services/ticket-cache';
import { activeLinkLine, shareMessage } from '../transfer';
import { bookingStatusLabel, ticketState } from '../schema';
import { refundStatusLabel } from '../refunds';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(), setItem: jest.fn(() => Promise.resolve()) },
}));

describe('booking and checkout wording in French (Canada)', () => {
  beforeEach(() => {
    resetLanguageStoreForTests();
    setLanguagePreference('fr-CA');
  });
  afterAll(() => resetLanguageStoreForTests());

  it('names the fee lines as the website does', () => {
    const lines = feeLines({
      currency: 'CAD',
      subtotalMinor: 10000,
      discountMinor: 0,
      bookingFeeMinor: 300,
      paymentFeeMinor: 100,
      customerFeeMinor: 400,
      totalMinor: 10400,
    } as Parameters<typeof feeLines>[0]);
    expect(lines.map((l) => l.label)).toEqual([
      'Frais de commodité',
      'Frais de traitement du paiement',
    ]);
  });

  it('words statuses, refunds and tickets in French', () => {
    expect(bookingStatusLabel('PENDING_PAYMENT')).toBe('En attente de paiement');
    expect(ticketState('ACTIVE').label).toBe('Valide');
    expect(refundStatusLabel('COMPLETED').label).toBe('Remboursé');
  });

  it('words the offline age and the transfer link lines in French', () => {
    const now = 1_000_000_000_000;
    expect(describeFreshness(now - 3 * 3_600_000, now)).toBe('Synchronisé il y a 3 heures');
    expect(describeFreshness(now - 60_000, now)).toBe('Synchronisé il y a 1 minute');
    expect(activeLinkLine({ permission: 'TRANSFER', openCount: 2 })).toBe(
      'Transférer la propriété - 2 ouvertures',
    );
    expect(shareMessage('Hamlet', 'https://x')).toBe('Voici votre billet pour Hamlet : https://x');
  });
});
