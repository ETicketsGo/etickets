import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { getParsed } from '@/services/http';
import { CityChip, CountryPrompt } from '../city-picker';
import type { CityPreference } from '../api';

/*
  React Native's jest preset mocks Modal lazily: the first <Modal> rendered in a file loads the
  real Modal module and its whole dependency graph (measured 1.5 s of the first test's 2 s,
  every later test about 10 ms). On a loaded CI runner that one-time cost pushed the first
  test past jest's 5 s limit. Importing it here moves the load into the file's setup, where it
  belongs, and leaves every test's own time limit unchanged.
*/
import 'react-native/Libraries/Modal/Modal';

/**
 * The city sheet, rendered. The reported defect: "the location dropdown displays both Indian
 * and US cities together". The sheet now shows one country at a time, with a switch at the top
 * that works from anywhere, and a pick keeps its country.
 */

/** QA's catalogue at the time of the fix. */
const catalogue = [
  { city: 'Hyderabad', country: 'India', countryCode: 'IN', eventCount: 23 },
  { city: 'Meridian', country: 'United States', countryCode: 'US', eventCount: 11 },
  { city: 'Boise', country: 'United States', countryCode: 'US', eventCount: 6 },
  { city: 'Vijayawada', country: 'India', countryCode: 'IN', eventCount: 1 },
];

jest.mock('@/services/http', () => ({
  getParsed: jest.fn(),
}));

const mockedGet = getParsed as unknown as jest.Mock;

function preference(overrides: Partial<CityPreference> = {}): CityPreference {
  return {
    city: null,
    cityCountry: null,
    market: 'IN',
    choice: { kind: 'auto' },
    topCities: [],
    suggestion: null,
    scopeCountry: 'IN',
    label: 'India',
    setCity: jest.fn(),
    setCountry: jest.fn(),
    dismissSuggestion: jest.fn(),
    ready: true,
    needsCountry: false,
    ...overrides,
  };
}

async function openSheet(pref: CityPreference) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 47, left: 0, right: 0, bottom: 34 },
      }}
    >
      <QueryClientProvider client={client}>
        <CityChip preference={pref} />
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
  await act(async () => {
    fireEvent.press(screen.getByLabelText(/City: /));
  });
}

beforeEach(() => {
  mockedGet.mockReset();
  mockedGet.mockImplementation(
    async (
      _path: string,
      schema: { parse: (v: unknown) => unknown },
      params?: { country?: string; q?: string },
    ) =>
      schema.parse(
        catalogue.filter(
          (c) =>
            (!params?.country || c.countryCode === params.country) &&
            (!params?.q || c.city.toLowerCase().startsWith(params.q.toLowerCase())),
        ),
      ),
  );
});

describe('the city sheet', () => {
  it("opens on the applied market and lists only that country's cities", async () => {
    await openSheet(preference());

    await waitFor(() => expect(screen.getByText('Hyderabad')).toBeTruthy());
    expect(screen.getByText('Vijayawada')).toBeTruthy();
    expect(screen.queryByText('Meridian')).toBeNull();
    expect(screen.queryByText('Boise')).toBeNull();
    expect(mockedGet).toHaveBeenCalledWith('/public/location/cities', expect.anything(), {
      country: 'IN',
      limit: 50,
    });
    // First row: the whole country, ticked because it is what is applied.
    expect(screen.getByLabelText('All of India, 24 events').props.accessibilityState).toEqual({
      selected: true,
    });
  });

  it('switching country lists the other market only (manual, wherever the phone is)', async () => {
    await openSheet(preference());
    await waitFor(() => expect(screen.getByText('Hyderabad')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByLabelText('United States'));
    });

    await waitFor(() => expect(screen.getByText('Meridian')).toBeTruthy());
    expect(screen.getByText('Boise')).toBeTruthy();
    expect(screen.queryByText('Hyderabad')).toBeNull();
    expect(screen.queryByText('Vijayawada')).toBeNull();
    expect(mockedGet).toHaveBeenLastCalledWith('/public/location/cities', expect.anything(), {
      country: 'US',
      limit: 50,
    });
    // Not applied yet: only browsing the other country's list.
    expect(
      screen.getByLabelText('All of the United States, 17 events').props.accessibilityState,
    ).toEqual({ selected: false });
  });

  it('a picked city is committed with its country', async () => {
    const pref = preference();
    await openSheet(pref);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('United States'));
    });
    await waitFor(() => expect(screen.getByText('Boise')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByText('Boise'));
    });
    expect(pref.setCity).toHaveBeenCalledWith('Boise', 'US');
  });

  it('"All of <country>" commits the whole selected country', async () => {
    const pref = preference();
    await openSheet(pref);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('United States'));
    });
    await waitFor(() => expect(screen.getByText('Meridian')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByText('All of the United States'));
    });
    expect(pref.setCountry).toHaveBeenCalledWith('US');
    expect(pref.setCity).not.toHaveBeenCalled();
  });

  it('search stays inside the selected country', async () => {
    await openSheet(preference({ market: 'US', scopeCountry: 'US', label: 'United States' }));
    await waitFor(() => expect(screen.getByText('Meridian')).toBeTruthy());

    // The search waits for typing to pause (250 ms). Step over that pause on a fake clock
    // instead of waiting for it in real time, so the test does not depend on how busy the
    // machine is.
    jest.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.changeText(screen.getByPlaceholderText('City name'), 'Hy');
      });
      await act(async () => {
        jest.advanceTimersByTime(300);
      });
      // waitFor advances the fake clock itself, so the query's own scheduling settles too.
      await waitFor(() =>
        expect(mockedGet).toHaveBeenLastCalledWith('/public/location/cities', expect.anything(), {
          country: 'US',
          limit: 50,
          q: 'Hy',
        }),
      );
      // Hyderabad is in India, so a US search does not list it.
      await waitFor(() =>
        expect(screen.getByText(/No city with events on sale matches/)).toBeTruthy(),
      );
      expect(screen.queryByText('Hyderabad')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a chosen city is ticked only under its own country', async () => {
    await openSheet(
      preference({
        city: 'Meridian',
        cityCountry: 'US',
        market: 'US',
        scopeCountry: null,
        label: 'Meridian',
      }),
    );
    // The chip says "Meridian" too, so wait for the row itself.
    await waitFor(() => expect(screen.getByLabelText('Meridian, 11 events')).toBeTruthy());
    expect(screen.getByLabelText('Meridian, 11 events').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(
      screen.getByLabelText('All of the United States, 17 events').props.accessibilityState,
    ).toEqual({ selected: false });
  });

  it('"Near you" shows only the selected country\'s guesses', async () => {
    await openSheet(
      preference({
        topCities: [{ city: 'Hyderabad', country: 'India', countryCode: 'IN', eventCount: 23 }],
      }),
    );
    await waitFor(() => expect(screen.getByText(/near you/i)).toBeTruthy());
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Canada'));
    });
    await waitFor(() => expect(screen.queryByText(/near you/i)).toBeNull());
    expect(screen.queryByText('Hyderabad')).toBeNull();
  });

  it('with no market known, the sheet asks for a country before listing any city', async () => {
    const pref = preference({
      market: null,
      needsCountry: true,
      scopeCountry: null,
      label: 'Choose country',
    });
    await openSheet(pref);
    expect(screen.getByText(/Pick the country you are shopping in/)).toBeTruthy();
    // No country, so no list and no request for one.
    expect(screen.queryByText('Hyderabad')).toBeNull();
    expect(screen.queryByText('Meridian')).toBeNull();
    expect(mockedGet).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Canada'));
    });
    await waitFor(() => expect(screen.getByText('All of Canada')).toBeTruthy());
    expect(mockedGet).toHaveBeenLastCalledWith('/public/location/cities', expect.anything(), {
      country: 'CA',
      limit: 50,
    });
  });
});

describe('the country prompt', () => {
  it('offers the three markets and applies the one picked', async () => {
    const pref = preference({ market: null, needsCountry: true, scopeCountry: null });
    await render(<CountryPrompt preference={pref} />);
    expect(screen.getByText('Choose your country')).toBeTruthy();
    for (const name of ['India', 'United States', 'Canada']) {
      expect(screen.getByLabelText(name)).toBeTruthy();
    }
    await act(async () => {
      fireEvent.press(screen.getByLabelText('India'));
    });
    expect(pref.setCountry).toHaveBeenCalledWith('IN');
  });
});
