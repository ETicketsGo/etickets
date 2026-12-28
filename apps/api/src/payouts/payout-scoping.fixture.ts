import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PayoutsService } from './payouts.service';

/**
 * Shared fixtures for the payout-scoping specs. Not a spec itself.
 *
 * Every world is two organizations with two events each, all finished (so payable with a zero
 * hold), plus one event that has NOT finished (so its money is held). Names carry a unique suffix
 * because the local database is shared with other engineers: a spec creates only its own rows and
 * removes exactly those.
 */
export function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../.env', '../../../../.env']) {
    try {
      const txt = readFileSync(resolve(__dirname, p), 'utf8');
      const m = txt.match(/^DATABASE_URL=(.*)$/m);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
export type Client = InstanceType<typeof PrismaClient>;

export function newClient(url: string): Client {
  return new PrismaClient({ datasources: { db: { url } } });
}

export function payoutsServiceFor(db: Client): PayoutsService {
  return new PayoutsService(
    db as never,
    { assertMember: async () => undefined } as never,
    { record: async () => undefined } as never,
    // Payable the moment a show ends, no minimum: these specs are about WHICH bookings count.
    {
      effectiveFor: async () => ({
        holdDays: 0,
        minPayoutMinor: {},
        source: { holdDays: 'default', minPayoutMinor: 'default' },
      }),
    } as never,
  );
}

export interface World {
  orgA: string;
  orgB: string;
  /** Finished events. */
  a1: string;
  a2: string;
  b1: string;
  b2: string;
  /** Org A's event that has not finished: its money is held. */
  aLive: string;
  sessions: Record<string, string>;
}

export async function makeWorld(db: Client, suffix: string): Promise<World> {
  const sessions: Record<string, string> = {};
  const org = async (tag: string) => {
    const id = (
      await db.organization.create({
        data: { name: `Scope ${tag} ${suffix}`, slug: `scope-${tag}-${suffix}` },
      })
    ).id;
    // Marking a payout paid is held until its bank account is verified (#324), and these worlds
    // mark payouts paid to prove conservation. No maker or checker is recorded, which the
    // constraint allows.
    await db.organizerPayoutAccount.create({
      data: {
        organizationId: id,
        currency: 'INR',
        holderName: 'Fixture',
        bankName: 'Fixture Bank',
        bankCode: 'FIXT0000001',
        accountLast4: '0000',
        accountCipher: 'fixture',
        verifiedAt: new Date(),
      },
    });
    return id;
  };
  const orgA = await org('a');
  const orgB = await org('b');

  const event = async (orgId: string, tag: string, finished: boolean) => {
    const venue = await db.venue.create({
      data: {
        organizationId: orgId,
        name: `V ${tag} ${suffix}`,
        city: 'Bengaluru',
        country: 'India',
      },
    });
    const ev = await db.event.create({
      data: {
        organizationId: orgId,
        venueId: venue.id,
        title: `Scope ${tag} ${suffix}`,
        slug: `scope-${tag}-${suffix}`,
        category: 'Music',
        status: finished ? 'COMPLETED' : 'PUBLISHED',
      },
    });
    const session = await db.eventSession.create({
      data: {
        eventId: ev.id,
        startsAt: new Date(Date.now() + (finished ? -90_000_000 : 86_400_000)),
        endsAt: new Date(Date.now() + (finished ? -86_400_000 : 90_000_000)),
        status: finished ? 'COMPLETED' : 'SCHEDULED',
      },
    });
    sessions[ev.id] = session.id;
    return ev.id;
  };

  return {
    orgA,
    orgB,
    a1: await event(orgA, 'a1', true),
    a2: await event(orgA, 'a2', true),
    aLive: await event(orgA, 'alive', false),
    b1: await event(orgB, 'b1', true),
    b2: await event(orgB, 'b2', true),
    sessions,
  };
}

export async function sell(
  db: Client,
  world: World,
  orgId: string,
  eventId: string,
  amounts: { subtotalMinor: number; discountMinor?: number; organizerFeeMinor?: number },
  /** `false` when the spec writes this booking's payment itself. */
  options: { payment?: boolean } = {},
) {
  const booking = await db.booking.create({
    data: {
      organizationId: orgId,
      eventId,
      eventSessionId: world.sessions[eventId],
      buyerName: 'Asha Rao',
      buyerEmail: `asha+${Math.random().toString(36).slice(2)}@example.test`,
      status: 'CONFIRMED',
      paymentMethod: 'ONLINE',
      currency: 'INR',
      feeMode: 'CUSTOMER_PAYS',
      subtotalMinor: amounts.subtotalMinor,
      bookingFeeMinor: 0,
      paymentFeeMinor: 0,
      discountMinor: amounts.discountMinor ?? 0,
      customerFeeMinor: 0,
      organizerFeeMinor: amounts.organizerFeeMinor ?? 0,
      taxMinor: 0,
      totalMinor: amounts.subtotalMinor,
      holdExpiresAt: new Date(Date.now() - 120_000),
      confirmedAt: new Date(),
    },
  });
  if (options.payment !== false) await settledPayment(db, booking);
  return booking;
}

/** A booking a spec built itself, given its captured and settled payment. */
export async function settledSale<B extends { id: string }>(
  db: Client,
  created: Promise<B>,
): Promise<B> {
  const booking = await created;
  await settledPayment(db, booking);
  return booking;
}

/**
 * The booking's payment, captured by Razorpay and already settled to the platform, with the
 * recorded evidence a payout is prepared and paid against. A sale in these specs is money the
 * platform has; specs about the funds check write their own payments instead.
 */
export async function settledPayment(
  db: Client,
  sale: { id: string },
  provider: 'razorpay' | 'stripe' = 'razorpay',
) {
  // Read back: a spec's own create may have selected only a few columns.
  const booking = await db.booking.findUniqueOrThrow({
    where: { id: sale.id },
    select: { id: true, totalMinor: true, currency: true },
  });
  const payment = await db.payment.create({
    data: {
      bookingId: booking.id,
      provider,
      status: 'SUCCEEDED',
      amountMinor: booking.totalMinor,
      currency: booking.currency,
      providerRef: `${provider === 'stripe' ? 'pi' : 'pay'}_fx_${booking.id}`,
      paidAt: new Date(),
    },
  });
  await db.paymentProviderSettlement.create({
    data: {
      paymentId: payment.id,
      provider,
      settlementRef: 'setl_fixture',
      amountMinor: payment.amountMinor,
      source: provider === 'stripe' ? 'STRIPE_BALANCE' : 'RAZORPAY_RECON',
    },
  });
  return payment;
}

export async function refund(db: Client, orgId: string, bookingId: string, amountMinor: number) {
  return db.refund.create({
    data: {
      bookingId,
      organizationId: orgId,
      amountMinor,
      status: 'COMPLETED',
      reason: 'scoping-itest',
    },
  });
}

/** A provider settlement in a claimed status: the provider path owns this event's money. */
export async function claimWithProvider(db: Client, orgId: string, eventId: string) {
  return db.settlement.create({
    data: {
      organizationId: orgId,
      eventId,
      currency: 'inr',
      status: 'TRANSFERRED',
      provider: 'razorpay',
      grossSalesMinor: 100_000,
      payableMinor: 100_000,
      transferredMinor: 100_000,
      releasedMinor: 100_000,
      providerTransferId: `trf_${Math.random().toString(36).slice(2, 10)}`,
    },
  });
}

/** What the organizer is owed on a booking, by the arithmetic the schema documents. */
export const organizerShare = (b: {
  subtotalMinor: number;
  discountMinor: number;
  organizerFeeMinor: number;
}) => b.subtotalMinor - b.discountMinor - b.organizerFeeMinor;

export async function cleanWorld(db: Client, world: World) {
  const orgs = [world.orgA, world.orgB];
  await db.cancellationProcessingCost.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.refund.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.payout.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.settlement.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.booking.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.eventSession.deleteMany({ where: { event: { organizationId: { in: orgs } } } });
  await db.event.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.venue.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.organizerPayoutAccountVersion.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.organizerPayoutAccount.deleteMany({ where: { organizationId: { in: orgs } } });
  await db.organization.deleteMany({ where: { id: { in: orgs } } });
}

/**
 * A payout as a spec about something else (who may record it, which bank account it goes to)
 * needs one: backed by a finished event's booking whose payment the provider has captured and
 * settled, with the allocation that ties the two. Without that money behind it, recording the
 * payout is refused for provider funds before any other rule is reached.
 */
export async function fundedPayout(
  db: Client,
  data: {
    organizationId: string;
    currency: string;
    netMinor: number;
    grossMinor?: number;
    status?: string;
  },
) {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const venue = await db.venue.create({
    data: {
      organizationId: data.organizationId,
      name: `Funded ${tag}`,
      city: 'Bengaluru',
      country: 'India',
    },
  });
  const event = await db.event.create({
    data: {
      organizationId: data.organizationId,
      venueId: venue.id,
      title: `Funded ${tag}`,
      slug: `funded-${tag}`,
      category: 'Music',
      status: 'COMPLETED',
    },
  });
  const session = await db.eventSession.create({
    data: {
      eventId: event.id,
      startsAt: new Date(Date.now() - 90_000_000),
      endsAt: new Date(Date.now() - 86_400_000),
      status: 'COMPLETED',
    },
  });
  const subtotal = Math.max(data.netMinor, 1);
  const booking = await db.booking.create({
    data: {
      organizationId: data.organizationId,
      eventId: event.id,
      eventSessionId: session.id,
      buyerName: 'Asha Rao',
      buyerEmail: `asha+${tag}@example.test`,
      status: 'CONFIRMED',
      paymentMethod: 'ONLINE',
      currency: data.currency,
      feeMode: 'CUSTOMER_PAYS',
      subtotalMinor: subtotal,
      bookingFeeMinor: 0,
      paymentFeeMinor: 0,
      discountMinor: 0,
      customerFeeMinor: 0,
      organizerFeeMinor: 0,
      taxMinor: 0,
      totalMinor: subtotal,
      holdExpiresAt: new Date(Date.now() - 172_800_000),
      confirmedAt: new Date(Date.now() - 172_800_000),
    },
  });
  await settledPayment(db, booking, data.currency.toUpperCase() === 'INR' ? 'razorpay' : 'stripe');
  const payout = await db.payout.create({
    data: {
      organizationId: data.organizationId,
      currency: data.currency,
      netMinor: data.netMinor,
      grossMinor: data.grossMinor ?? data.netMinor,
      status: data.status ?? 'PENDING',
      allocatedFrom: new Date(),
    },
  });
  await db.payoutAllocation.create({
    data: {
      payoutId: payout.id,
      bookingId: booking.id,
      eventId: event.id,
      currency: data.currency,
      allocatedNetMinor: data.netMinor,
      subtotalMinor: subtotal,
      discountMinor: 0,
      organizerFeeMinor: 0,
      refundShareMinor: 0,
      bookingFeeMinor: 0,
      paymentFeeMinor: 0,
    },
  });
  return payout;
}

/** Removes what `fundedPayout` built, after the payouts themselves are gone. */
export async function removeFundedPayouts(db: Client, organizationIds: string[]) {
  const where = { organizationId: { in: organizationIds } };
  await db.payoutAllocation.deleteMany({ where: { payout: where } });
  await db.payout.deleteMany({ where });
  await db.booking.deleteMany({ where });
  await db.eventSession.deleteMany({ where: { event: where } });
  await db.event.deleteMany({ where });
  await db.venue.deleteMany({ where });
}
