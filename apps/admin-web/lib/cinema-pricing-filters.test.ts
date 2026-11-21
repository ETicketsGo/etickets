import { describe, expect, it } from 'vitest';
import type { CinemaPricingPolicyFacets } from '@eticketsgo/web-kit';
import {
  OPENING_FILTER,
  changeCountry,
  changeRegion,
  clearedFilter,
  emptyListCopy,
  inspectParams,
  listParams,
  placeLabel,
  reconcileFilter,
  visibleControls,
} from './cinema-pricing-filters';

const INDIA_AP: CinemaPricingPolicyFacets = {
  cities: ['Guntur', 'Vijayawada'],
  countryHasPolicies: true,
  classifications: {
    localBodyType: true,
    cinemaFormat: true,
    climateType: true,
    seatCategories: ['RECLINER', 'REGULAR'],
  },
};
const INDIA_TG: CinemaPricingPolicyFacets = { ...INDIA_AP, cities: ['Hyderabad'] };
const USA_IDAHO: CinemaPricingPolicyFacets = {
  cities: ['Boise'],
  countryHasPolicies: false,
  classifications: {
    localBodyType: false,
    cinemaFormat: false,
    climateType: false,
    seatCategories: [],
  },
};

describe('changing the country', () => {
  it('United States clears every India-only field (the QA screenshot)', () => {
    const f = changeCountry(OPENING_FILTER, 'United States');
    expect(f).toEqual({
      country: 'United States',
      region: '',
      city: '',
      localBodyType: '',
      cinemaFormat: '',
      climateType: '',
      seatCategory: '',
    });
  });
});

describe('changing the state', () => {
  it('Telangana drops Vijayawada and the local body, keeps the cinema type', () => {
    const f = changeRegion(OPENING_FILTER, 'Telangana');
    expect(f.region).toBe('Telangana');
    expect(f.city).toBe('');
    expect(f.localBodyType).toBe('');
    expect(f.cinemaFormat).toBe('MULTIPLEX');
    expect(f.seatCategory).toBe('REGULAR');
  });

  it('choosing the same state again changes nothing', () => {
    expect(changeRegion(OPENING_FILTER, 'Andhra Pradesh')).toBe(OPENING_FILTER);
  });
});

describe('reconcileFilter', () => {
  it('keeps the Vijayawada pilot exactly as it is', () => {
    expect(reconcileFilter(OPENING_FILTER, INDIA_AP)).toBe(OPENING_FILTER);
  });

  it('refuses Vijayawada under Telangana', () => {
    const f = reconcileFilter({ ...OPENING_FILTER, region: 'Telangana' }, INDIA_TG);
    expect(f.city).toBe('');
  });

  it('matches a city whatever its letter case', () => {
    const f = { ...OPENING_FILTER, city: 'vijayawada' };
    expect(reconcileFilter(f, INDIA_AP)).toBe(f);
  });

  it('clears a city when no state is chosen', () => {
    expect(reconcileFilter({ ...OPENING_FILTER, region: '' }, INDIA_AP).city).toBe('');
  });

  it('clears every classification for Idaho, where no policy asks one', () => {
    const f = reconcileFilter(
      { ...OPENING_FILTER, country: 'United States', region: 'Idaho', city: 'Boise' },
      USA_IDAHO,
    );
    expect(f).toMatchObject({
      city: 'Boise',
      localBodyType: '',
      cinemaFormat: '',
      climateType: '',
      seatCategory: '',
    });
  });

  it('clears a seat class no policy in the country prices', () => {
    expect(
      reconcileFilter({ ...OPENING_FILTER, seatCategory: 'LOUNGER' }, INDIA_AP).seatCategory,
    ).toBe('');
  });
});

describe('visibleControls', () => {
  it('shows the India classification controls for India', () => {
    expect(visibleControls(INDIA_AP)).toEqual({
      localBodyType: true,
      cinemaFormat: true,
      climateType: true,
      seatCategory: true,
    });
  });

  it('hides them for the United States, and before the server has answered', () => {
    const none = {
      localBodyType: false,
      cinemaFormat: false,
      climateType: false,
      seatCategory: false,
    };
    expect(visibleControls(USA_IDAHO)).toEqual(none);
    expect(visibleControls(undefined)).toEqual(none);
  });
});

describe('requests', () => {
  it('the list asks for the place only, blanks left out', () => {
    expect(listParams(clearedFilter('India'), 1)).toEqual({
      country: 'India',
      page: 1,
      pageSize: 20,
    });
    expect(listParams(OPENING_FILTER, 2)).toEqual({
      country: 'India',
      region: 'Andhra Pradesh',
      city: 'Vijayawada',
      page: 2,
      pageSize: 20,
    });
  });

  it('the resolver gets the full cinema type in India, in rupees', () => {
    expect(inspectParams(OPENING_FILTER, INDIA_AP)).toEqual({
      country: 'India',
      currency: 'INR',
      region: 'Andhra Pradesh',
      city: 'Vijayawada',
      localBodyType: 'MUNICIPAL_CORPORATION',
      cinemaFormat: 'MULTIPLEX',
      climateType: 'AC',
      seatCategory: 'REGULAR',
    });
  });

  it('the resolver is never sent hidden India fields for Idaho', () => {
    expect(
      inspectParams(
        { ...OPENING_FILTER, country: 'United States', region: 'Idaho', city: 'Boise' },
        USA_IDAHO,
      ),
    ).toEqual({ country: 'United States', currency: 'USD', region: 'Idaho', city: 'Boise' });
  });
});

describe('words', () => {
  it('names the place narrowest first', () => {
    expect(placeLabel(OPENING_FILTER)).toBe('Vijayawada, Andhra Pradesh, India');
    expect(placeLabel(clearedFilter('United States'))).toBe('United States');
  });

  it('says ordinary pricing applies where no policy claims the country', () => {
    expect(emptyListCopy(clearedFilter('United States'), USA_IDAHO)).toEqual({
      title: 'No jurisdiction-specific cinema policies for United States.',
      hint: 'Ordinary platform pricing applies.',
    });
  });

  it('does not say that for a place in a country that has policies', () => {
    const copy = emptyListCopy({ ...clearedFilter('India'), region: 'Telangana' }, INDIA_TG);
    expect(copy.title).toBe('No cinema pricing policy is recorded for Telangana, India.');
    expect(copy.hint).not.toMatch(/Ordinary platform pricing/);
  });

  it('keeps every user-facing line ASCII', () => {
    const lines = [
      ...Object.values(emptyListCopy(clearedFilter('United States'), USA_IDAHO)),
      ...Object.values(emptyListCopy(OPENING_FILTER, INDIA_AP)),
    ];
    for (const line of lines) expect(line).toMatch(/^[\x20-\x7e]*$/);
  });
});
