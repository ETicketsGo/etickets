import { describe, expect, it } from 'vitest';
import { joinUrlError } from './online-join-settings';

/* The console's copy of the API's join link rule: https, a real host, no credentials. */
describe('joinUrlError', () => {
  it.each(['', 'https://zoom.us/j/123', ' https://meet.google.com/abc-defg-hij '])(
    'accepts %j',
    (v) => expect(joinUrlError(v)).toBeNull(),
  );
  it.each([
    'http://zoom.us/j/123',
    'javascript:alert(1)',
    'zoom.us/j/123',
    'https://localhost/x',
    'https://user:pw@example.org/x',
  ])('refuses %j', (v) => expect(joinUrlError(v)).not.toBeNull());
});
