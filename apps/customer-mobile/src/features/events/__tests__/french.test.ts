import { resetLanguageStoreForTests } from '@/i18n/language-store';
import { setLanguagePreference } from '@/i18n';
import { bundleIncludesText, bundleSaveText } from '../bundles';
import { endedMessage } from '../event-status';
import { eventPlace } from '../event-place';
import { onNowText } from '../sales-window';
import { SeatSelectionUnavailableError } from '../seating';
import { bookingBarTotal, listingPriceText } from '@/features/pricing/price-display';
import { focalLabel } from '@/features/cinema/schema';
import { describeSection, selectionNames, type KnownSeat } from '@/features/cinema/selection';
import {
  formatRatingAverage,
  ratingSummaryText,
  ratingWord,
  votesText,
} from '@/features/cinema/ratings';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(), setItem: jest.fn(() => Promise.resolve()) },
}));

const money = (m: number) => `${m / 100} $`;

describe('event and seating helpers in French (Canada)', () => {
  beforeEach(async () => {
    resetLanguageStoreForTests();
    await setLanguagePreference('fr-CA');
  });
  afterAll(() => resetLanguageStoreForTests());

  it('prices and fee notes', () => {
    expect(listingPriceText({ fromPriceMinor: 1500 }, money)).toBe('À partir de 15 $');
    expect(
      listingPriceText(
        { fromPriceMinor: 1500, priceDisplayMode: 'all_in', fromPriceIncludesFees: true },
        money,
      ),
    ).toBe('À partir de 15 $, frais inclus');
    expect(
      bookingBarTotal({ quotedTotalMinor: 100, fallbackTotalMinor: null, mode: null }).note,
    ).toBe('frais et taxes inclus');
    expect(bundleSaveText({ savingsMinor: 300 }, null, money)).toBe('économisez 3 $');
    expect(bundleIncludesText({ components: [{ label: 'Billet', quantity: 2 }] })).toBe(
      'Comprend 2x Billet',
    );
  });

  it('event status, place and running-session lines', () => {
    expect(endedMessage(null, String)).toBe('Les billets ne sont plus en vente.');
    expect(
      eventPlace({ venue: { name: 'Club', city: 'Laval' }, attendanceMode: 'ONLINE' }).full,
    ).toBe('En ligne');
    const session = { startsAt: '2026-11-15T02:00:00Z', salesCloseAt: '2026-11-15T04:00:00Z' };
    expect(onNowText(session, () => '21 h', new Date('2026-11-15T03:00:00Z'))).toBe(
      "Commencé à 21 h - billets en vente jusqu'à 21 h",
    );
    expect(new SeatSelectionUnavailableError().message).toBe(
      'Veuillez choisir un siège pour chaque billet.',
    );
  });

  it('seat map wording', () => {
    expect(focalLabel({ kind: 'STAGE' })).toBe('Scène');
    expect(
      describeSection(
        {
          id: 's',
          name: 'Balcon',
          kind: 'SEATED',
          state: 'OPEN',
          availableCount: 4,
          totalCount: 10,
        },
        () => null,
      ),
    ).toContain('4 sièges sur 10 disponibles');
    const known = new Map<string, KnownSeat>([
      [
        'a',
        {
          label: '1',
          rowLabel: 'A',
          categoryId: 'c',
          sectionName: 'x',
          sectionId: null,
          unit: 'Loge 2',
        },
      ],
      [
        'b',
        {
          label: '2',
          rowLabel: 'A',
          categoryId: 'c',
          sectionName: 'x',
          sectionId: null,
          unit: 'Loge 2',
        },
      ],
    ]);
    expect(selectionNames(['a', 'b'], known)).toEqual(['Loge 2, 2 sièges, vendu en bloc']);
  });

  it('ratings use a decimal comma and French words', () => {
    expect(formatRatingAverage(4.3)).toBe('4,3');
    expect(votesText(1200)).toBe('1,2K votes');
    expect(ratingWord(1)).toBe('Décevant');
    expect(ratingSummaryText({ average: 4.3, count: 1 })).toBe('Noté 4,3 sur 5 par 1 personne');
  });
});
