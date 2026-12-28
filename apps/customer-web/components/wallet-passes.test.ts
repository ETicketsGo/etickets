import { describe, it, expect } from 'vitest';
import { walletProviderForDevice } from './wallet-passes';

describe('walletProviderForDevice', () => {
  it('gives Apple devices Apple Wallet', () => {
    expect(
      walletProviderForDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari'),
    ).toBe('apple');
    expect(walletProviderForDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari')).toBe(
      'apple',
    );
  });
  it('gives Android and everything else Google Wallet', () => {
    expect(walletProviderForDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120')).toBe(
      'google',
    );
    expect(walletProviderForDevice('Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/120')).toBe(
      'google',
    );
  });
});
