/**
 * What each recorded customer message about a late payment was, in words.
 *
 * A restored booking used to read "Customer told: Not yet" although the buyer had been sent the
 * ordinary booking confirmation with their tickets - the panel only knew the late-payment
 * messages. The workflow now records that confirmation too, and says so here.
 */
const NOTICE_LABEL: Record<string, string> = {
  RECEIVED: 'payment received',
  REFUND_INITIATED: 'refund started',
  REFUND_COMPLETED: 'refund completed',
  REFUND_DELAYED: 'refund delayed',
  BOOKING_CONFIRMED: 'booking confirmation with tickets',
  NOTICES_SUPPRESSED: 'not messaged (reconciled after the fact)',
};

export function customerToldText(stages: readonly string[]): string {
  return stages.length
    ? stages.map((s) => NOTICE_LABEL[s] ?? s.toLowerCase().replace(/_/g, ' ')).join(', ')
    : 'Not yet';
}
