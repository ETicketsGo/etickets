import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  FingerprintConfigError,
  KEYED_PREFIX,
  canonicalFingerprint,
  destinationVariants,
  fingerprint,
  fingerprintVariants,
  keyedFromLegacy,
  legacyFingerprint,
  parseFingerprintConfig,
  type FingerprintConfig,
} from './recipient-fingerprint';
import { rekeyReceiptPayload } from './rekey-recipient-fingerprints';
import { SUPPRESSING_STATES, parseReceiptRetentionConfig } from './receipt-retention.service';

const KEY = randomBytes(32);
const LEGACY: FingerprintConfig = { key: null, write: 'legacy' };
const DUAL: FingerprintConfig = { key: KEY, write: 'legacy' };
const KEYED: FingerprintConfig = { key: KEY, write: 'keyed' };

describe('recipient fingerprints', () => {
  it('the old form is unchanged: sha256 of channel:normalized', () => {
    const expected = createHash('sha256').update('sms:919876543210').digest('hex');
    expect(legacyFingerprint('sms', '+91 98765 43210')).toBe(expected);
    expect(legacyFingerprint('email', '  Ar@Example.TEST ')).toBe(
      createHash('sha256').update('email:ar@example.test').digest('hex'),
    );
  });

  it('the keyed form is HMAC-SHA256(key, old form), prefixed', () => {
    const legacy = legacyFingerprint('sms', '+15551234567');
    const keyed = keyedFromLegacy(legacy, KEY);
    expect(keyed).toBe(KEYED_PREFIX + createHmac('sha256', KEY).update(legacy).digest('hex'));
    // A different key gives an unrelated value: a guess cannot be checked without the key.
    expect(keyedFromLegacy(legacy, randomBytes(32))).not.toBe(keyed);
  });

  it('writes the old form until WRITE=keyed, whatever the key', () => {
    expect(fingerprint('sms', '+15551234567', LEGACY)).toBe(
      legacyFingerprint('sms', '+15551234567'),
    );
    expect(fingerprint('sms', '+15551234567', DUAL)).toBe(legacyFingerprint('sms', '+15551234567'));
    expect(fingerprint('sms', '+15551234567', KEYED).startsWith(KEYED_PREFIX)).toBe(true);
  });

  it('matches both forms as soon as a key is present, and only the old one without', () => {
    const legacy = legacyFingerprint('email', 'ar@example.test');
    expect(destinationVariants('email', 'ar@example.test', LEGACY)).toEqual([legacy]);
    expect(destinationVariants('email', 'ar@example.test', DUAL)).toEqual([
      legacy,
      keyedFromLegacy(legacy, KEY),
    ]);
    expect(destinationVariants('email', 'ar@example.test', KEYED)).toEqual([
      legacy,
      keyedFromLegacy(legacy, KEY),
    ]);
  });

  it('a stored keyed value cannot be turned back into the old one', () => {
    const keyed = keyedFromLegacy(legacyFingerprint('sms', '+15551234567'), KEY);
    expect(fingerprintVariants(keyed, KEYED)).toEqual([keyed]);
    expect(canonicalFingerprint(keyed, KEYED)).toBe(keyed);
    expect(canonicalFingerprint(keyed, DUAL)).toBe(keyed);
  });

  it('canonical upgrades a stored old value only when writing keyed', () => {
    const legacy = legacyFingerprint('sms', '+15551234567');
    expect(canonicalFingerprint(legacy, DUAL)).toBe(legacy);
    expect(canonicalFingerprint(legacy, KEYED)).toBe(keyedFromLegacy(legacy, KEY));
  });

  describe('configuration', () => {
    it('defaults to the old behaviour', () => {
      expect(parseFingerprintConfig({})).toEqual({ key: null, write: 'legacy' });
    });
    it('accepts a 32-byte hex or base64 key', () => {
      expect(
        parseFingerprintConfig({ RECIPIENT_FINGERPRINT_KEY: KEY.toString('hex') }).key,
      ).toEqual(KEY);
      expect(
        parseFingerprintConfig({ RECIPIENT_FINGERPRINT_KEY: KEY.toString('base64') }).key,
      ).toEqual(KEY);
    });
    it('refuses WRITE=keyed without a key, a short key, or an unknown mode - without echoing the key', () => {
      expect(() => parseFingerprintConfig({ RECIPIENT_FINGERPRINT_WRITE: 'keyed' })).toThrow(
        FingerprintConfigError,
      );
      const short = randomBytes(8).toString('hex');
      try {
        parseFingerprintConfig({ RECIPIENT_FINGERPRINT_KEY: short });
        throw new Error('accepted a short key');
      } catch (e) {
        expect(e).toBeInstanceOf(FingerprintConfigError);
        expect((e as Error).message).not.toContain(short);
      }
      expect(() =>
        parseFingerprintConfig({
          RECIPIENT_FINGERPRINT_KEY: KEY.toString('hex'),
          RECIPIENT_FINGERPRINT_WRITE: 'both',
        }),
      ).toThrow(FingerprintConfigError);
    });
  });

  describe('receipt payload rekey', () => {
    it('keys every old-form hash and keeps everything else', () => {
      const legacy = legacyFingerprint('sms', '+15551234567');
      const payload = {
        state: 'DELIVERED',
        providerMessageId: 'SM1',
        destinationRef: { mask: '******4567', hashes: { sms: legacy, whatsapp: legacy } },
      };
      const out = rekeyReceiptPayload(payload, KEY)!;
      expect(out).toEqual({
        state: 'DELIVERED',
        providerMessageId: 'SM1',
        destinationRef: {
          mask: '******4567',
          hashes: { sms: keyedFromLegacy(legacy, KEY), whatsapp: keyedFromLegacy(legacy, KEY) },
        },
      });
      // Idempotent: a second pass changes nothing.
      expect(rekeyReceiptPayload(out, KEY)).toBeNull();
    });
    it('leaves a receipt without a recipient alone (MSG91 with no destination)', () => {
      expect(rekeyReceiptPayload({ state: 'FAILED', destinationRef: null }, KEY)).toBeNull();
      expect(rekeyReceiptPayload(null, KEY)).toBeNull();
    });
  });
});

describe('receipt retention configuration', () => {
  it('treats bounces, complaints and provider rejections as suppression evidence', () => {
    expect([...SUPPRESSING_STATES].sort()).toEqual(['BOUNCED', 'COMPLAINED', 'REJECTED']);
  });
  it('is a dry run with the proposed periods by default', () => {
    expect(parseReceiptRetentionConfig({})).toEqual({
      redactEnabled: false,
      deleteEnabled: false,
      matchedRedactDays: 30,
      unmatchedRedactDays: 7,
      deleteDays: 365,
      batchSize: 500,
    });
  });
  it('only the exact word "true" enables a destructive step, and the auth-record switch does nothing here', () => {
    expect(
      parseReceiptRetentionConfig({ NOTIFICATION_RECEIPT_REDACTION_ENABLED: 'yes' }).redactEnabled,
    ).toBe(false);
    expect(parseReceiptRetentionConfig({ RETENTION_PURGE_ENABLED: 'true' })).toMatchObject({
      redactEnabled: false,
      deleteEnabled: false,
    });
    expect(
      parseReceiptRetentionConfig({ NOTIFICATION_RECEIPT_DELETE_ENABLED: 'TRUE' }).deleteEnabled,
    ).toBe(true);
  });
  it('rejects nonsense periods and never deletes before redaction would', () => {
    const c = parseReceiptRetentionConfig({
      NOTIFICATION_RECEIPT_MATCHED_REDACT_DAYS: '-3',
      NOTIFICATION_RECEIPT_UNMATCHED_REDACT_DAYS: '1.5',
      NOTIFICATION_RECEIPT_DELETE_DAYS: '10',
    });
    expect(c.matchedRedactDays).toBe(30);
    expect(c.unmatchedRedactDays).toBe(7);
    expect(c.deleteDays).toBe(30);
  });
});
