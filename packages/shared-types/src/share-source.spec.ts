import { describe, expect, it } from 'vitest';
import {
  SHARE_SOURCES,
  SHARE_SOURCE_LABELS,
  TRACKED_SOURCES,
  parseShareSource,
  withShareSource,
} from './share-source';

describe('share source allow-list', () => {
  it('accepts every listed channel, in any case', () => {
    for (const s of SHARE_SOURCES) expect(parseShareSource(s.toUpperCase())).toBe(s);
  });
  it('accepts push (the tap on a follower push), but the organizer is never offered it as a link', () => {
    expect(parseShareSource('push')).toBe('push');
    expect(parseShareSource(' PUSH ')).toBe('push');
    expect(TRACKED_SOURCES).toContain('push');
    expect(SHARE_SOURCES as readonly string[]).not.toContain('push');
    expect(SHARE_SOURCE_LABELS.push).toBe('Push to followers');
  });
  it('drops anything else', () => {
    for (const bad of [
      '',
      'tiktok',
      '<script>',
      'qr;drop',
      'whatsapp2',
      'push2',
      'pushes',
      5,
      null,
      undefined,
      {},
    ]) {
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
