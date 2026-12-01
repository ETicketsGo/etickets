import { createHash } from 'node:crypto';

/*
  ── RECORDING A PAYMENT THAT HAS ALREADY BEEN MADE ───────────────────────────────────────
  Sometimes the organizer is paid before the ledger would prepare a payout: the owner sends the
  money by UPI or PhonePe because the organizer needs it now, while Razorpay has not yet paid the
  platform. The money has left. The ledger must say so, or the same bookings are paid a second
  time by the next prepared payout or the automatic run.

  So a Super Admin RECORDS the payment: what was sent, over which rail, with which reference, on
  which date, from whose money, to whom, why, and the receipt. It is written as a PAID payout with
  allocations to the bookings it covered (origin EXTERNAL), plus an immutable evidence row. It is
  never a way to send money, and it never says the provider has settled anything.
*/

export const EXTERNAL_PAYOUT_METHODS = [
  'UPI',
  'PHONEPE',
  'NEFT',
  'IMPS',
  'RTGS',
  'BANK_TRANSFER',
  'OTHER',
] as const;
export type ExternalPayoutMethodCode = (typeof EXTERNAL_PAYOUT_METHODS)[number];

export const EXTERNAL_PAYOUT_FUNDING = ['COMPANY', 'OWNER_FUNDED'] as const;
export type ExternalPayoutFundingCode = (typeof EXTERNAL_PAYOUT_FUNDING)[number];

/** In words, for screens, statements and notices. */
export const EXTERNAL_METHOD_LABEL: Record<ExternalPayoutMethodCode, string> = {
  UPI: 'UPI',
  PHONEPE: 'PhonePe',
  NEFT: 'NEFT',
  IMPS: 'IMPS',
  RTGS: 'RTGS',
  BANK_TRANSFER: 'Bank transfer',
  OTHER: 'Other',
};

/** What the console sends to record one. Amounts in minor units. */
export interface ExternalPayoutInput {
  currency: string;
  /** The bookings the payment was for. Their outstanding amount must equal `amountMinor`. */
  bookingIds: string[];
  amountMinor: number;
  method: ExternalPayoutMethodCode;
  methodDetail?: string | null;
  reference: string;
  /** When the money actually left (the payer's statement), ISO date or date-time. */
  paidAt: string;
  fundingSource: ExternalPayoutFundingCode;
  beneficiaryName: string;
  beneficiaryAccount: string;
  reason: string;
  receiptId: string;
  /** "This payment has already been made; I am recording it, not sending it." */
  attestation: true;
}

/**
 * One reference records one payment: upper case, without spaces, dashes, dots or slashes, so
 * "T2411 2914-5532" and "t24112914 5532" are the same transaction.
 */
export function referenceKey(reference: string): string {
  return reference.toUpperCase().replace(/[\s\-./_]+/g, '');
}

export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

/** The receipt's type from its own bytes. Only a PDF or a picture is a receipt. */
export function detectReceiptType(bytes: Buffer): string | null {
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A file name safe to store and to send back in Content-Disposition. */
export function safeFileName(name: string | undefined, contentType: string): string {
  const ext =
    contentType === 'application/pdf'
      ? 'pdf'
      : contentType === 'image/png'
        ? 'png'
        : contentType === 'image/webp'
          ? 'webp'
          : 'jpg';
  const base = (name ?? 'receipt')
    .replace(/\.[^.]*$/, '')
    .replace(/[^A-Za-z0-9 _-]+/g, '')
    .trim()
    .slice(0, 80);
  return `${base || 'receipt'}.${ext}`;
}

/**
 * The beneficiary account as it may be shown: a UPI id or name as typed, but a long run of digits
 * (an account or phone number) masked to its last four.
 */
export function maskBeneficiaryAccount(value: string): string {
  return value.replace(/\d{5,}/g, (digits) => `${'x'.repeat(4)}${digits.slice(-4)}`);
}
