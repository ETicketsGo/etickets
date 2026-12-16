/// <reference types="node" />
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  SMS_CONSENT_STATEMENT,
  canToggleSmsConsent,
  shouldAskSmsConsent,
  shouldShowDisabledSmsConsent,
  smsConsentFields,
  smsConsentRecord,
} from '../sms-consent';

describe('SMS consent wording', () => {
  it("is the website's registered text, word for word", () => {
    const web = readFileSync(
      join(__dirname, '../../../../../customer-web/components/sms-consent-text.tsx'),
      'utf8',
    );
    // Collapse JSX whitespace and tags to compare the visible sentence.
    const visible = web
      .slice(web.indexOf('<>'), web.indexOf('</>'))
      .replace(/\{' '\}/g, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .replace('<>', '')
      .trim();
    expect(visible).toBe(SMS_CONSENT_STATEMENT);
  });
});

describe('when the sign-up agreement applies', () => {
  const base = { signUp: true, country: 'US', noSms: false };
  it('asks only at sign-up, for a US number, while texting works', () => {
    expect(shouldAskSmsConsent(base)).toBe(true);
    expect(shouldAskSmsConsent({ ...base, signUp: false })).toBe(false);
    expect(shouldAskSmsConsent({ ...base, country: 'IN' })).toBe(false);
    expect(shouldAskSmsConsent({ ...base, country: 'CA' })).toBe(false);
    expect(shouldAskSmsConsent({ ...base, country: null })).toBe(false);
    expect(shouldAskSmsConsent({ ...base, noSms: true })).toBe(false);
  });

  it('shows the disclosure, disabled, for a US number while texting is off', () => {
    expect(shouldShowDisabledSmsConsent({ ...base, noSms: true })).toBe(true);
    expect(shouldShowDisabledSmsConsent(base)).toBe(false);
    expect(shouldShowDisabledSmsConsent({ ...base, noSms: true, country: 'IN' })).toBe(false);
    expect(shouldShowDisabledSmsConsent({ ...base, noSms: true, signUp: false })).toBe(false);
  });

  it('sends nothing unless the box was asked AND ticked', () => {
    expect(smsConsentFields(true, true)).toEqual({ smsConsent: true, country: 'US' });
    expect(smsConsentFields(true, false)).toEqual({});
    expect(smsConsentFields(false, true)).toEqual({});
  });
});

describe('the notification-settings switch', () => {
  it('records the channel, the choice and the US disclosure version', () => {
    expect(smsConsentRecord(true)).toEqual({
      channel: 'sms:transactional',
      granted: true,
      country: 'US',
    });
    expect(smsConsentRecord(false).granted).toBe(false);
  });

  it('cannot be turned on until the number is verified', () => {
    expect(canToggleSmsConsent(false, false)).toBe(false);
    expect(canToggleSmsConsent(true, false)).toBe(true);
    expect(canToggleSmsConsent(true, true)).toBe(false);
  });
});
