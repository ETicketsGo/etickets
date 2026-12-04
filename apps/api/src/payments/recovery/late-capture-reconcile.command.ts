/* eslint-disable no-console */
/**
 * RECONCILIATION ONLY: record, with the provider's evidence, a refund already made outside the
 * platform for a captured payment no booking applied. Never refunds, never restores, never
 * changes a booking, ticket, inventory or settlement. See `LateCaptureService.reconcileHistorical`.
 *
 * Built for the two historical payments refunded from the Razorpay dashboard (2026-10-06 and
 * 2026-11-25), which predate the late-payment workflow. Run where the API's environment is (the
 * provider keys and database), e.g. inside the API container:
 *
 *   node dist/payments/recovery/late-capture-reconcile.command.js --discrepancy <id> [--booking <id>] [--notify]
 *       -> DRY RUN: prints the provider evidence, writes nothing.
 *   LATE_CAPTURE_RECONCILE_CONFIRM=<discrepancy id> node ... --apply
 *       -> writes: one LateCapture row (REFUND_PROCESSED), the evidence on the finance item
 *          (its earlier notes kept), an audit entry; with --notify, ONE "refund completed"
 *          message to the buyer, deduplicated per payment.
 *
 * Exit codes: 0 done (or dry run / already reconciled), 1 refused (nothing written), 2 usage.
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../app.module';
import { LateCaptureService } from './late-capture.service';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const discrepancyId = arg('discrepancy');
  if (!discrepancyId) {
    console.error('Usage: --discrepancy <id> [--booking <id>] [--notify] [--apply]');
    process.exit(2);
  }
  const apply = process.argv.includes('--apply');
  if (apply && process.env.LATE_CAPTURE_RECONCILE_CONFIRM !== discrepancyId) {
    console.error('Refusing to write: set LATE_CAPTURE_RECONCILE_CONFIRM to the discrepancy id.');
    process.exit(2);
  }
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const result = await app.get(LateCaptureService).reconcileHistorical(discrepancyId, {
      actorUserId: null,
      bookingId: arg('booking'),
      notifyCustomer: process.argv.includes('--notify'),
      dryRun: !apply,
    });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 0;
  } catch (err) {
    console.error(`REFUSED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

void main();
