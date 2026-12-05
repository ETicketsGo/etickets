import { describe, expect, it } from 'vitest';
import { appReturnUrl, schemeFor } from './app-return';

const q = (s: string) => new URLSearchParams(s);

const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 12; moto g31) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const SAFARI_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

describe('schemeFor', () => {
  const both = { ios: 'etgnative-qa', android: 'etickets' };

  it('sends an Android browser to the Android app and every other browser to the iOS app', () => {
    expect(schemeFor({ ...both, userAgent: CHROME_ANDROID })).toBe('etickets');
    expect(schemeFor({ ...both, userAgent: SAFARI_IOS })).toBe('etgnative-qa');
    expect(schemeFor({ ...both, userAgent: undefined })).toBe('etgnative-qa');
  });

  it('never hands an Android browser the iOS scheme', () => {
    expect(schemeFor({ ios: 'etgnative', userAgent: CHROME_ANDROID })).toBeUndefined();
  });

  it('leaves iOS exactly as before when only the iOS scheme is set', () => {
    expect(schemeFor({ ios: 'etgnative', userAgent: SAFARI_IOS })).toBe('etgnative');
  });
});

describe('appReturnUrl for the Android app', () => {
  it('builds the Android app link, carrying only the booking id', () => {
    expect(appReturnUrl(q('booking=bk_123&via=app&session_id=cs_1'), 'return', 'etickets')).toBe(
      'etickets://checkout/return?booking=bk_123',
    );
    expect(appReturnUrl(q('booking=bk_123&via=app'), 'cancel', 'etickets')).toBe(
      'etickets://checkout/cancel?booking=bk_123',
    );
  });
});

describe('appReturnUrl', () => {
  it('hands an app checkout back to the app scheme', () => {
    expect(
      appReturnUrl(q('booking=bk_123&via=app&session_id=cs_1'), 'return', 'etgnative-qa'),
    ).toBe('etgnative-qa://checkout/return?booking=bk_123');
    expect(appReturnUrl(q('booking=bk_123&via=app'), 'cancel', 'etgnative')).toBe(
      'etgnative://checkout/cancel?booking=bk_123',
    );
  });

  it('does nothing for a web checkout or when no scheme is configured', () => {
    expect(appReturnUrl(q('booking=bk_123'), 'return', 'etgnative')).toBeNull();
    expect(appReturnUrl(q('booking=bk_123&via=app'), 'return', undefined)).toBeNull();
  });

  it('refuses any scheme that is not the app, and any odd booking id', () => {
    expect(appReturnUrl(q('booking=bk_1&via=app'), 'return', 'javascript')).toBeNull();
    expect(appReturnUrl(q('booking=bk_1&via=app'), 'return', 'https')).toBeNull();
    expect(appReturnUrl(q('booking=a/../b&via=app'), 'return', 'etgnative')).toBeNull();
    expect(appReturnUrl(q('booking=x%26evil%3D1&via=app'), 'return', 'etgnative')).toBeNull();
    expect(appReturnUrl(q(`booking=${'a'.repeat(65)}&via=app`), 'return', 'etgnative')).toBeNull();
  });
});
