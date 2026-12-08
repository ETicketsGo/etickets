import {
  PAYMENT_OUTCOME_HINTS,
  PAYMENT_OUTCOME_LABELS,
  outcomeNeedsExplaining,
  type PaymentOutcome,
} from '@eticketsgo/shared-types';

/**
 * What a payment's status means, shown under its pill when the status alone misleads.
 *
 * ADR-055: FAILED also means "nobody paid" (an abandoned or cancelled checkout) and "paid late,
 * refunded". So beside FAILED, and beside a payment still open on a booking that ended, this says
 * which it was in plain words, with the stored reason code and the provider's own status.
 */
export function PaymentOutcomeNote({
  status,
  outcome,
  failureCode,
  providerStatus,
}: {
  status: string;
  outcome?: PaymentOutcome | null;
  failureCode?: string | null;
  providerStatus?: string | null;
}) {
  if (!outcome || !outcomeNeedsExplaining(status, outcome)) return null;
  const facts = [failureCode, providerStatus ? `provider: ${providerStatus}` : null].filter(
    Boolean,
  );
  return (
    <p className="text-brand-meta text-text-secondary" title={PAYMENT_OUTCOME_HINTS[outcome]}>
      <span className="font-medium text-text-primary">{PAYMENT_OUTCOME_LABELS[outcome]}</span>
      {facts.length > 0 && (
        <span className="break-all font-mono text-text-muted"> ({facts.join(', ')})</span>
      )}
    </p>
  );
}
