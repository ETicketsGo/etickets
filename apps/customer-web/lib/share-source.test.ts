import { beforeEach, describe, expect, it, vi } from 'vitest';
import { captureShareSource, currentShareSource, withVisitSource } from './share-source';

function fakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

describe('tracked share link on the storefront', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { sessionStorage: fakeStorage() });
  });

  it('keeps a listed channel for the visit', () => {
    expect(captureShareSource('?src=whatsapp')).toBe('whatsapp');
    expect(currentShareSource()).toBe('whatsapp');
  });

  it('keeps push, the tag on a follower push link, so the booking counts for it', () => {
    expect(captureShareSource('?src=push')).toBe('push');
    expect(currentShareSource()).toBe('push');
  });

  it('ignores anything not on the allow-list, and keeps what it already had', () => {
    captureShareSource('?src=qr');
    for (const bad of ['?src=tiktok', '?src=<script>', '?src=', '?x=1', '']) {
      expect(captureShareSource(bad)).toBeNull();
    }
    expect(currentShareSource()).toBe('qr');
  });

  it('a later listed link replaces the earlier one', () => {
    captureShareSource('?src=email');
    captureShareSource('?src=facebook');
    expect(currentShareSource()).toBe('facebook');
  });

  it('adds source to a booking body only when there is one', () => {
    const body = { eventSessionId: 's' };
    expect(withVisitSource(body)).toEqual({ eventSessionId: 's' });
    captureShareSource('?src=x');
    expect(withVisitSource(body)).toEqual({ eventSessionId: 's', source: 'x' });
  });

  it('never throws when storage is blocked', () => {
    vi.stubGlobal('window', {
      get sessionStorage(): never {
        throw new Error('blocked');
      },
    });
    expect(captureShareSource('?src=qr')).toBe('qr');
    expect(currentShareSource()).toBeNull();
  });
});
