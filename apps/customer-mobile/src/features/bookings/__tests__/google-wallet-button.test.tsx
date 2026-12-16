import React from 'react';
import { Platform } from 'react-native';
import { render, screen } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { GoogleWalletButton, googleWalletConfigured } from '../google-wallet-button';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
jest.setTimeout(20_000);

const mockGet = jest.fn();
jest.mock('@/services/http', () => ({ getParsed: (...a: unknown[]) => mockGet(...a) }));
beforeAll(() => {
  Platform.OS = 'android';
});

function renderButton(active = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <>
      <QueryClientProvider client={client}>
        <GoogleWalletButton ticketId="t1" active={active} />
      </QueryClientProvider>
    </>,
  );
}

describe('googleWalletConfigured', () => {
  it('is true only for a configured google provider', () => {
    expect(googleWalletConfigured(undefined)).toBe(false);
    expect(
      googleWalletConfigured({ providers: [{ provider: 'google', status: 'unavailable' }] }),
    ).toBe(false);
    expect(
      googleWalletConfigured({ providers: [{ provider: 'google', status: 'configured' }] }),
    ).toBe(true);
  });
});

describe('GoogleWalletButton', () => {
  beforeEach(() => mockGet.mockReset());

  it('is hidden when Google Wallet is not configured', async () => {
    mockGet.mockResolvedValue({ providers: [{ provider: 'google', status: 'unavailable' }] });
    await renderButton();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Save to Google Wallet')).toBeNull();
  });

  it('is shown when configured', async () => {
    mockGet.mockResolvedValue({ providers: [{ provider: 'google', status: 'configured' }] });
    await renderButton();
    expect(await screen.findByText('Save to Google Wallet')).toBeTruthy();
  });

  it('is hidden for a ticket that is not active', async () => {
    mockGet.mockResolvedValue({ providers: [{ provider: 'google', status: 'configured' }] });
    await renderButton(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Save to Google Wallet')).toBeNull();
  });
});
