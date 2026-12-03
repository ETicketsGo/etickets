import { describe, expect, it } from 'vitest';
import { customerToldText } from './late-payment-labels';

describe('what the customer was told about a late payment', () => {
  it('a restored booking says the buyer got their booking confirmation', () => {
    expect(customerToldText(['BOOKING_CONFIRMED'])).toBe('booking confirmation with tickets');
  });
  it('a refund lists each stage in words', () => {
    expect(customerToldText(['REFUND_INITIATED', 'REFUND_COMPLETED'])).toBe(
      'refund started, refund completed',
    );
  });
  it('a reconciled historical payment says it was not messaged', () => {
    expect(customerToldText(['NOTICES_SUPPRESSED'])).toMatch(/not messaged/);
  });
  it('nothing yet is said plainly', () => {
    expect(customerToldText([])).toBe('Not yet');
  });
});
