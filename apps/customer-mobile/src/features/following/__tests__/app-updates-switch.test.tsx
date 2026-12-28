import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppUpdatesSwitch } from '../app-updates-switch';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock('@/services/api-client', () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    put: (...a: unknown[]) => mockPut(...a),
  },
}));
let mockSignedIn = true;
jest.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ isAuthenticated: mockSignedIn }) }));

const LABEL = 'Notify me in the app about new events from Stitch and Spills';
const prefs = (appUpdates?: boolean) => ({
  organizationId: 'org1',
  newEvents: true,
  earlyAccess: false,
  offers: false,
  emailUpdates: true,
  cadence: 'INSTANT',
  ...(appUpdates === undefined ? {} : { appUpdates }),
});

function serve(following: boolean, appUpdates?: boolean) {
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.endsWith('/preferences')
        ? prefs(appUpdates)
        : { organizationId: 'org1', following },
    }),
  );
}

async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return await render(
    <AppUpdatesSwitch organizationId="org1" organizationName="Stitch and Spills" />,
    {
      wrapper,
    },
  );
}

describe('AppUpdatesSwitch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
  });

  it('is OFF for a follower who never turned it on, even with email on, and saves nothing', async () => {
    serve(true, false);
    await setup();
    const sw = await screen.findByLabelText(LABEL);
    expect(sw.props.value).toBe(false);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('is OFF when the server does not say (never preselected)', async () => {
    serve(true, undefined);
    await setup();
    expect((await screen.findByLabelText(LABEL)).props.value).toBe(false);
  });

  it('records a grant only when turned on, and a stop when turned off', async () => {
    serve(true, false);
    mockPut.mockResolvedValueOnce({ data: prefs(true) });
    await setup();
    await fireEvent(await screen.findByLabelText(LABEL), 'valueChange', true);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/me/following/org1/preferences', { appUpdates: true }),
    );
    await waitFor(() => expect(screen.getByLabelText(LABEL).props.value).toBe(true));
    mockPut.mockResolvedValueOnce({ data: prefs(false) });
    await fireEvent(screen.getByLabelText(LABEL), 'valueChange', false);
    await waitFor(() =>
      expect(mockPut).toHaveBeenLastCalledWith('/me/following/org1/preferences', {
        appUpdates: false,
      }),
    );
  });

  it('is not shown to someone who does not follow, or is signed out', async () => {
    serve(false);
    const view = await setup();
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(screen.queryByLabelText(LABEL)).toBeNull();
    await view.unmount();
    mockSignedIn = false;
    mockGet.mockClear();
    await setup();
    expect(screen.queryByLabelText(LABEL)).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });
});
