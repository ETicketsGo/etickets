import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { FollowPreferencesPanel, GLOBAL_OFF_NOTE } from '../follow-preferences';
import type { FollowPreferences } from '../following';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockPut = jest.fn();
jest.mock('@/services/api-client', () => ({
  apiClient: { put: (...a: unknown[]) => mockPut(...a) },
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));

const base: FollowPreferences = {
  organizationId: 'org1',
  newEvents: true,
  earlyAccess: false,
  offers: false,
  emailUpdates: false,
  cadence: 'INSTANT',
};

async function setup(initial: FollowPreferences, organizationName?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return await render(
    <FollowPreferencesPanel
      organizationId="org1"
      organizationName={organizationName}
      initial={initial}
    />,
    {
      wrapper,
    },
  );
}

describe('FollowPreferencesPanel', () => {
  beforeEach(() => jest.clearAllMocks());

  it('offers Instant and Weekly digest and saves the choice as `cadence`', async () => {
    mockPut.mockResolvedValue({ data: { ...base, cadence: 'WEEKLY_DIGEST' } });
    await setup(base);
    expect(screen.getByLabelText('When it happens').props.accessibilityState.checked).toBe(true);
    await fireEvent.press(screen.getByLabelText('One summary each week'));
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/me/following/org1/preferences', {
        cadence: 'WEEKLY_DIGEST',
      }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText('One summary each week').props.accessibilityState.checked).toBe(
        true,
      ),
    );
  });

  it('puts the choice back when the save fails', async () => {
    mockPut.mockRejectedValue(new Error('no'));
    await setup(base);
    await fireEvent.press(screen.getByLabelText('One summary each week'));
    expect(await screen.findByText('We could not save that. Please try again.')).toBeTruthy();
    expect(screen.getByLabelText('When it happens').props.accessibilityState.checked).toBe(true);
  });

  it('says so when all marketing email is off, and only then', async () => {
    const view = await setup({ ...base, globalMarketingUnsubscribed: true });
    expect(screen.getByText(GLOBAL_OFF_NOTE)).toBeTruthy();
    await view.unmount();
    await setup(base);
    expect(screen.queryByText(GLOBAL_OFF_NOTE)).toBeNull();
  });

  it('offers the app switch for the named organizer, off by default, and saves only a change', async () => {
    const label = 'Notify me in the app about new events from Stitch and Spills';
    mockPut.mockResolvedValue({ data: { ...base, appUpdates: true } });
    await setup({ ...base, emailUpdates: true }, 'Stitch and Spills');
    expect(screen.getByLabelText(label).props.value).toBe(false);
    expect(mockPut).not.toHaveBeenCalled();
    await fireEvent(screen.getByLabelText(label), 'valueChange', true);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/me/following/org1/preferences', { appUpdates: true }),
    );
  });
});
