import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { savedKeys, useToggleSaved } from '../api';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockPut = jest.fn();
const mockDel = jest.fn();
jest.mock('@/services/api-client', () => ({
  apiClient: {
    put: (...a: unknown[]) => mockPut(...a),
    delete: (...a: unknown[]) => mockDel(...a),
  },
}));
jest.mock('@/services/http', () => ({ getParsed: jest.fn() }));
jest.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ isAuthenticated: true }) }));

const list = (...ids: string[]) => ({
  data: ids.map((eventId) => ({ eventId, savedAt: '2026-12-15T00:00:00.000Z' })),
});

function setup(initial: string[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(savedKeys.ids(), list(...initial));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

const idsOf = (client: QueryClient) =>
  (client.getQueryData(savedKeys.ids()) as ReturnType<typeof list>).data.map((e) => e.eventId);

describe('useToggleSaved', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('saves with PUT and shows the heart at once', async () => {
    let release: () => void = () => undefined;
    mockPut.mockReturnValue(new Promise<void>((r) => (release = r)));
    const { client, wrapper } = setup(['a']);
    const { result } = await renderHook(() => useToggleSaved(), { wrapper });

    await act(async () => {
      result.current.mutate({ eventId: 'b', save: true });
    });
    await waitFor(() => expect(idsOf(client)).toEqual(['b', 'a']));
    expect(mockPut).toHaveBeenCalledWith('/users/me/saved-events/b');
    await act(async () => release());
  });

  it('removes with DELETE', async () => {
    mockDel.mockResolvedValue({});
    const { client, wrapper } = setup(['a', 'b']);
    const { result } = await renderHook(() => useToggleSaved(), { wrapper });
    await act(async () => {
      result.current.mutate({ eventId: 'a', save: false });
    });
    await waitFor(() => expect(mockDel).toHaveBeenCalledWith('/users/me/saved-events/a'));
    expect(idsOf(client)).toEqual(['b']);
  });

  it('puts the heart back when the account refuses', async () => {
    mockPut.mockRejectedValue(new Error('full'));
    const { client, wrapper } = setup(['a']);
    const { result } = await renderHook(() => useToggleSaved(), { wrapper });
    await act(async () => {
      result.current.mutate({ eventId: 'b', save: true });
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(idsOf(client)).toEqual(['a']);
  });
});
