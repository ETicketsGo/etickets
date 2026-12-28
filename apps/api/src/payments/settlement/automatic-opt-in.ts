import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuditService } from '../../audit/audit.service';
import { shouldOptInAutomatically } from './automatic-payout-rules';

const flag = (config: Pick<ConfigService, 'get'> | undefined, key: string) => {
  const raw = config?.get<string | boolean>(key);
  return raw === true || raw === 'true';
};

/**
 * Switch every eligible verified account to automatic payouts (see `shouldOptInAutomatically`).
 * Called by the automatic payout job each run, and right after a provider tells us an account
 * changed, so a newly verified organizer is automatic within minutes. Does nothing while the
 * platform switches are off (PROD today).
 *
 * The write is conditional on the account still being off and not switched off by a Super Admin,
 * so a Super Admin's OFF that lands at the same moment always wins.
 */
export async function optInVerifiedAccounts(
  prisma: PrismaService,
  config: Pick<ConfigService, 'get'> | undefined,
  audit: Pick<AuditService, 'record'> | undefined,
  scope: { organizationId?: string; limit?: number } = {},
): Promise<number> {
  const enabled =
    flag(config, 'PAYOUT_EXECUTION_ENABLED') && flag(config, 'AUTOMATIC_PAYOUTS_ENABLED');
  if (!enabled) return 0;
  const routeEnabled = flag(config, 'RAZORPAY_ROUTE_ENABLED');
  const candidates = await prisma.organizerPaymentAccount.findMany({
    where: {
      ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
      // Only rows that can qualify, so unsynced Stripe accounts never fill the page.
      OR: [
        { provider: 'stripe', transfersActive: true, chargesEnabled: true, payoutsEnabled: true },
        { provider: 'razorpay', payoutsEnabled: true },
      ],
      providerAccountId: { not: null },
      onboardingStatus: 'ENABLED',
      automaticPayoutsAt: null,
      automaticPayoutsOffAt: null,
      organization: { status: 'APPROVED' },
    },
    select: {
      id: true,
      organizationId: true,
      provider: true,
      providerAccountId: true,
      onboardingStatus: true,
      payoutsEnabled: true,
      chargesEnabled: true,
      transfersActive: true,
      automaticPayoutsAt: true,
      automaticPayoutsOffAt: true,
      organization: { select: { status: true } },
    },
    orderBy: { updatedAt: 'asc' },
    take: scope.limit ?? 100,
  });
  let switched = 0;
  for (const a of candidates) {
    if (
      !shouldOptInAutomatically({
        enabled,
        routeEnabled,
        organizationStatus: a.organization.status,
        provider: a.provider,
        account: a,
      })
    ) {
      continue;
    }
    const done = await prisma.organizerPaymentAccount.updateMany({
      where: { id: a.id, automaticPayoutsAt: null, automaticPayoutsOffAt: null },
      data: { automaticPayoutsAt: new Date(), automaticPayoutsById: null },
    });
    if (done.count !== 1) continue;
    switched += 1;
    await audit
      ?.record({
        organizationId: a.organizationId,
        action: 'AUTOMATIC_PAYOUTS_ENABLED',
        entityType: 'OrganizerPaymentAccount',
        entityId: a.id,
        metadata: { provider: a.provider, source: 'AUTOMATIC_DEFAULT' },
      })
      .catch(() => undefined);
  }
  return switched;
}
