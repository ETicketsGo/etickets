import React from 'react';
import { render, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getParsed } from '@/services/http';
import { movieKeys, useMovieShows } from '@/features/cinema/movie-api';
import { discoveryKeys, useDiscovery, useEventSearch } from '@/features/discovery/api';

/**
 * What each discovery request asks the API for, by market. A city goes with its own country;
 * no city means the country. Unscoped, a phone showing the United States listed Hyderabad
 * screenings priced in rupees.
 */

jest.mock('@/services/http', () => ({
  getParsed: jest.fn(async () => new Promise(() => {})),
}));

const mockedGet = getParsed as unknown as jest.Mock;

function run(hook: () => unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  function Probe() {
    hook();
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  );
}

beforeEach(() => mockedGet.mockClear());

describe('movie showtimes follow the market', () => {
  it("sends the chosen city and the city's country", async () => {
    run(() => useMovieShows('skyfront', { city: 'Boise', country: 'US', cityCountry: 'US' }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/movies/skyfront/shows', expect.anything(), {
        city: 'Boise',
        country: 'US',
        cityCountry: 'US',
      }),
    );
  });

  it('never sends cityCountry without a city', async () => {
    run(() => useMovieShows('skyfront', { city: null, country: 'IN', cityCountry: 'IN' }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/movies/skyfront/shows', expect.anything(), {
        country: 'IN',
      }),
    );
  });

  it("omits cityCountry when the city's country is unknown", async () => {
    run(() => useMovieShows('skyfront', { city: 'Boise', country: 'US', cityCountry: null }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/movies/skyfront/shows', expect.anything(), {
        city: 'Boise',
        country: 'US',
      }),
    );
  });

  it('sends the country alone when no city is chosen', async () => {
    run(() => useMovieShows('skyfront', { city: null, country: 'IN' }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/movies/skyfront/shows', expect.anything(), {
        country: 'IN',
      }),
    );
  });

  it('waits until the location is known', () => {
    run(() => useMovieShows('skyfront', { country: 'IN' }, false));
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it('keys the cache by place, so switching market never shows the other one', () => {
    expect(movieKeys.shows('x', { country: 'IN' })).not.toEqual(
      movieKeys.shows('x', { country: 'US' }),
    );
    expect(movieKeys.shows('x', { city: 'Hyderabad', country: 'IN' })).not.toEqual(
      movieKeys.shows('x', { city: 'Hyderabad', country: 'US' }),
    );
    expect(movieKeys.shows('x', { city: 'Hyderabad', cityCountry: 'IN' })).not.toEqual(
      movieKeys.shows('x', { city: 'Hyderabad', cityCountry: 'US' }),
    );
  });
});

describe('Home and Explore follow the market', () => {
  it('Home sends a city with its own country as cityCountry (and country)', async () => {
    run(() => useDiscovery({ city: 'Hyderabad', country: null, cityCountry: 'IN' }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/discovery', expect.anything(), {
        city: 'Hyderabad',
        country: 'IN',
        cityCountry: 'IN',
      }),
    );
    expect(discoveryKeys.home({ city: 'Hyderabad', cityCountry: 'IN' })).not.toEqual(
      discoveryKeys.home({ city: 'Hyderabad', cityCountry: 'US' }),
    );
  });

  it('Home sends the city alone when its country is unknown', async () => {
    run(() => useDiscovery({ city: 'Boise', country: 'US', cityCountry: null }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/discovery', expect.anything(), {
        city: 'Boise',
      }),
    );
  });

  it('Home sends the country when no city is chosen', async () => {
    run(() => useDiscovery({ city: null, country: 'US' }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/discovery', expect.anything(), {
        country: 'US',
      }),
    );
  });

  it('Explore sends city + cityCountry, and the scope is in the key', async () => {
    run(() => useEventSearch({ city: 'Meridian', cityCountry: 'US', country: undefined }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/events', expect.anything(), {
        page: 1,
        pageSize: 20,
        city: 'Meridian',
        cityCountry: 'US',
      }),
    );
    expect(discoveryKeys.search({ city: 'Hyderabad', cityCountry: 'IN' })).not.toEqual(
      discoveryKeys.search({ city: 'Hyderabad', cityCountry: 'US' }),
    );
  });

  it('Explore sends the country when no city is chosen', async () => {
    run(() => useEventSearch({ country: 'IN' }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/public/events', expect.anything(), {
        page: 1,
        pageSize: 20,
        country: 'IN',
      }),
    );
  });
});
