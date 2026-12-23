import { describe, expect, it } from 'vitest';
import {
  maskPhoneNumber,
  mobileNumberProblem,
  parseInternationalPhone,
  parseMobileNumber,
} from './phone-number';

describe('parseMobileNumber (guest checkout)', () => {
  it.each([
    ['+91 98765 43210', '+919876543210'],
    ['+91 098765 43210', '+919876543210'],
    ['0091 98765-43210', '+919876543210'],
    ['+1 (415) 555-0132', '+14155550132'],
    ['+1 415.555.0132', '+14155550132'],
    ['+44 7700 900123', '+447700900123'],
    ['+65 8123 4567', '+6581234567'],
  ])('accepts %s as %s', (input, e164) => {
    expect(parseMobileNumber(input)).toEqual({ ok: true, e164 });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['9876543210', 'no-country-code'],
    ['4155550132', 'no-country-code'],
    ['+1 123 555 0132', 'invalid'],
    ['+1 415 155 0132', 'invalid'],
    ['+91 58765 43210', 'invalid'],
    ['+91 98765 4321', 'invalid'],
    ['+91 98765 432101', 'invalid'],
    ['+44 123', 'invalid'],
    ['+1234567890123456', 'invalid'],
    ['+91 98765abc43210', 'letters'],
    ['call me', 'letters'],
  ])('refuses %j (%s)', (input, problem) => {
    expect(parseMobileNumber(input)).toEqual({ ok: false, problem });
  });

  it('gives a plain message, or null when fine', () => {
    expect(mobileNumberProblem('+91 98765 43210')).toBeNull();
    expect(mobileNumberProblem('9876543210')).toMatch(/country code/);
    expect(mobileNumberProblem('')).toBe('Enter a mobile number.');
  });
});

describe('parseInternationalPhone (sign-in rule, unchanged)', () => {
  it('keeps the old permissive shape: any +CC with 8-15 digits', () => {
    expect(parseInternationalPhone('+1 123 555 0132')).toEqual({ ok: true, e164: '+11235550132' });
    expect(parseInternationalPhone('+91 090000 12345')).toEqual({
      ok: true,
      e164: '+919000012345',
    });
    expect(parseInternationalPhone('9000012345')).toEqual({
      ok: false,
      problem: 'no-country-code',
    });
  });
});

describe('maskPhoneNumber', () => {
  it('keeps the calling code and the last two digits', () => {
    expect(maskPhoneNumber('+919876543210')).toBe('+91 ********10');
    expect(maskPhoneNumber('+14155550132')).toBe('+1 ********32');
    expect(maskPhoneNumber(null)).toBeNull();
    expect(maskPhoneNumber('nonsense')).toBeNull();
  });
});
