import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import { automaticPayoutModeFor } from '../payments/settlement/automatic-payout-rules';
import type { AutomaticPayoutProvider } from './payout-setup-status';
import type { AutomaticPayoutSetup } from '@eticketsgo/shared-types';
import { routeSetupFromAccount } from '../payments/razorpay/linked-account-request';

const flag = (config: ConfigService | undefined, key: string) => {
  const raw = config?.get<string | boolean>(key);
  return raw === true || raw === 'true';
};

/**
 * The providers that pay this organization automatically right now, by the same rule a new
 * settlement uses to become AUTOMATIC. Empty whenever the platform switches are off.
 */
export async function automaticPayoutProviders(
  prisma: PrismaService,
  config: ConfigService | undefined,
  organizationId: string,
): Promise<AutomaticPayoutProvider[]> {
  const enabled =
    flag(config, 'PAYOUT_EXECUTION_ENABLED') && flag(config, 'AUTOMATIC_PAYOUTS_ENABLED');
  if (!enabled) return [];
  const routeEnabled = flag(config, 'RAZORPAY_ROUTE_ENABLED');
  const accounts = await prisma.organizerPaymentAccount.findMany({
    where: { organizationId, automaticPayoutsAt: { not: null } },
    select: {
      provider: true,
      providerAccountId: true,
      automaticPayoutsAt: true,
      onboardingStatus: true,
      payoutsEnabled: true,
    },
  });
  return accounts
    .filter(
      (a) =>
        automaticPayoutModeFor({ enabled, provider: a.provider, routeEnabled, account: a }) ===
        'AUTOMATIC',
    )
    .map((a) => ({ provider: a.provider }));
}

/**
 * Where an Indian organization's automatic payout account (Razorpay Route) stands, with the next
 * step, for the checklist's "Payout setup" item. Null when Route is off for the platform or the
 * organization is not registered in India: nothing to set up then.
 */
export async function routePayoutSetup(
  prisma: PrismaService,
  config: ConfigService | undefined,
  organizationId: string,
): Promise<AutomaticPayoutSetup | null> {
  if (!flag(config, 'RAZORPAY_ROUTE_ENABLED')) return null;
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { registeredCountry: true },
  });
  if ((org?.registeredCountry ?? '').toUpperCase() !== 'IN') return null;
  const account = await prisma.organizerPaymentAccount.findUnique({
    where: { organizationId_provider: { organizationId, provider: 'razorpay' } },
    select: {
      providerAccountId: true,
      accountSource: true,
      routeProductId: true,
      routeActivationStatus: true,
      routeRequirements: true,
      routeLastError: true,
      onboardingStatus: true,
    },
  });
  return { provider: 'razorpay', ...routeSetupFromAccount(account) };
}
