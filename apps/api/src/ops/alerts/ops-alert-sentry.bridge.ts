import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { captureOperationalEvent } from '../../observability/sentry';
import { OpsAlertService, type OpsAlert, type OpsAlertKind } from './ops-alert.service';
import { OPS_ALERT_COPY, opsAlertRecord } from './ops-alert-render';

/**
 * Every operations alert also goes to Sentry, as one issue per kind and key.
 *
 * The ops alerts are the platform's list of money-critical and security failures that are
 * HANDLED - nothing throws to the exception filter, so Sentry never saw them: a webhook whose
 * signature does not verify, a capture that could not be applied, a webhook dead-lettered, a
 * confirmation that failed after payment, a finance discrepancy, a refresh token replayed.
 * The email is throttled; Sentry gets every occurrence and groups them itself
 * (fingerprint = kind + key), so its alert rules can count and page.
 *
 * Sentry is a third party, so it gets the same allowlisted record as the log line
 * (opsAlertRecord): the kind, its fixed title and severity, and the ids and codes that pass the
 * log allowlist. Never the summary or "where" prose an emitter wrote, a name, an address or a
 * fact outside the allowlist; the email to the operations inbox carries those. The event still
 * passes through the same scrub as every other. A no-op without a DSN.
 */
const ERROR_KINDS: ReadonlySet<OpsAlertKind> = new Set<OpsAlertKind>([
  'WEBHOOK_SIGNATURE_REJECTED',
  'CAPTURE_NOT_APPLIED',
  'EXPIRY_FOUND_CAPTURE',
  'CONFIRMATION_FAILED_AFTER_PAYMENT',
  'WEBHOOK_DEAD_LETTERED',
  'FINANCE_DISCREPANCY_OPENED',
  'PILOT_AUTO_PAUSED',
  'AUTH_REFRESH_TOKEN_REUSE',
  'BACKUP_UNHEALTHY',
]);

export function opsAlertToSentry(alert: OpsAlert) {
  const record = opsAlertRecord(alert);
  return {
    message: `[ops] ${alert.kind}: ${OPS_ALERT_COPY[alert.kind].title}`,
    level: ERROR_KINDS.has(alert.kind) ? ('error' as const) : ('warning' as const),
    fingerprint: ['ops-alert', alert.kind, alert.key],
    tags: { alert_kind: alert.kind, area: areaOf(alert.kind) },
    extra: { severity: record.severity, ...record.detail },
  };
}

function areaOf(kind: OpsAlertKind): string {
  if (kind.startsWith('WEBHOOK_')) return 'payments.webhook';
  if (kind === 'CAPTURE_NOT_APPLIED' || kind === 'EXPIRY_FOUND_CAPTURE') return 'payments.capture';
  if (kind === 'CONFIRMATION_FAILED_AFTER_PAYMENT') return 'checkout';
  if (
    kind === 'FINANCE_DISCREPANCY_OPENED' ||
    kind === 'CANCELLATION_COST_PENDING' ||
    kind === 'PLATFORM_PAYOUT_ATTENTION'
  )
    return 'finance';
  if (kind === 'CANCELLATION_REFUND_STALE') return 'refunds';
  if (kind === 'NOTIFICATION_FAILED' || kind === 'OTP_SMS_BUDGET') return 'notifications';
  if (kind === 'BILLING_PRICE_MISMATCH') return 'billing';
  if (kind === 'PILOT_AUTO_PAUSED') return 'pilot';
  if (kind === 'BACKUP_UNHEALTHY' || kind === 'BACKUP_RECOVERED') return 'backups';
  if (kind === 'REDIS_FOREIGN_NAMESPACE') return 'infrastructure';
  return 'security';
}

@Injectable()
export class OpsAlertSentryBridge implements OnModuleInit {
  constructor(@Optional() private readonly alerts?: OpsAlertService) {}

  onModuleInit(): void {
    this.alerts?.subscribe((alert) => captureOperationalEvent(opsAlertToSentry(alert)));
  }
}
