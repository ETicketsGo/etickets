import { emptyHomeCopy } from '../home-copy';

describe('emptyHomeCopy', () => {
  it('names the chosen city and points at the city button', () => {
    expect(emptyHomeCopy({ city: 'Boise', country: 'US' })).toEqual({
      title: 'Nothing on sale in Boise yet',
      message: 'Pick another city or country from the button at the top.',
    });
  });

  it('names the country when Home is scoped to it, instead of claiming nothing is on sale', () => {
    // A visitor in the US with no city chosen, while only India has events.
    expect(emptyHomeCopy({ city: null, country: 'us' })).toEqual({
      title: 'Nothing on sale in the United States yet',
      message: 'Pick another city or country from the button at the top.',
    });
    expect(emptyHomeCopy({ country: 'IN' }).title).toBe('Nothing on sale in India yet');
  });

  it('says nothing is on sale only when Home is not scoped at all', () => {
    expect(emptyHomeCopy({})).toEqual({
      title: 'No events are on sale yet',
      message: 'Check back soon.',
    });
    // An unknown country code cannot be named, so it falls back the same way.
    expect(emptyHomeCopy({ country: 'ZZ' }).title).toBe('No events are on sale yet');
  });
});
