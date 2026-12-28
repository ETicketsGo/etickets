import type { Prisma } from '@prisma/client';

/**
 * The organizer saved new rupee bank details or disputed them. Razorpay still pays into the bank
 * we sent it, so automatic Route payouts are PAUSED (RESTRICTED: the automatic release and the
 * opt-in both need ENABLED) until the organizer sends the form again with the new, verified
 * account. Only accounts ETicketsGo created (accountSource API) carry a bank we sent.
 */
export async function pauseRouteForBankChange(
  db: Pick<Prisma.TransactionClient, 'organizerPaymentAccount'>,
  organizationId: string,
  currency: string,
): Promise<void> {
  if (currency.toUpperCase() !== 'INR') return;
  await db.organizerPaymentAccount.updateMany({
    where: {
      organizationId,
      provider: 'razorpay',
      accountSource: 'API',
      routeBankAccountId: { not: null },
    },
    data: { onboardingStatus: 'RESTRICTED', payoutsEnabled: false, chargesEnabled: false },
  });
}
