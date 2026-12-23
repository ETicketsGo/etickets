import { describe, expect, it } from 'vitest';
import { SHARE_SOURCES, parseShareSource, withShareSource } from './share-source';

describe('share source allow-list', () => {
  it('accepts every listed channel, in any case', () => {
    for (const s of SHARE_SOURCES) expect(parseShareSource(s.toUpperCase())).toBe(s);
  });
  it('drops anything else', () => {
    for (const bad of ['', 'tiktok', '<script>', 'qr;drop', 'whatsapp2', 5, null, undefined, {}]) {
      expect(parseShareSource(bad)).toBeNull();
    }
  });
  it('adds src to an event URL and keeps other parameters', () => {
    expect(withShareSource('https://e.test/events/a', 'qr')).toBe('https://e.test/events/a?src=qr');
    expect(withShareSource('https://e.test/events/a?x=1&src=old', 'x')).toBe(
      'https://e.test/events/a?x=1&src=x',
    );
  });
});
