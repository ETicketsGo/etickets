import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { RazorpayLinkedAccountService } from './razorpay-linked-account.service';
import { encryptAccountNumber } from '../../payouts/bank-secret';
import { pauseRouteForBankChange } from './route-bank-change';

/**
 * integration-real-postgres - Razorpay Route linked accounts created through the API from the
 * organizer's saved details (docs/finance/AUTOMATED-PAYOUTS.md).
 *
 * Razorpay is a FAKE here that follows the documented v2 API (account -> stakeholder -> product
 * -> settlements; activation_status requested -> needs_clarification -> activated; "already
 * exists" naming the account). Route is not enabled on our test account, so nothing here is
 * evidence of Razorpay's behaviour; it is evidence that OUR steps are recorded, resumable,
 * never duplicated, keep no PAN or account number, and switch automatic payouts on.
 *
 * Skips (never fabricates a pass) when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const p of ['../../../../../.env', '../../../../../../.env']) {
    try {
      const m = readFileSync(resolve(__dirname, p), 'utf8').match(/^DATABASE_URL=(.*)$/m);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');

const KEY_B64 = randomBytes(32).toString('base64');
const PAN = 'AAJFS1234K';
const OWNER_PAN = 'ABCPE1234F';
const ACCOUNT_NUMBER = '50100123456789';

/** A Razorpay that behaves as the v2 docs say, with switches to fail one step. */
function fakeRazorpay() {
  const accounts = new Map<string, { email: string; body: Record<string, unknown> }>();
  const products = new Map<
    string,
    { accountId: string; activation: string; requirements: unknown[] }
  >();
  const calls: Array<{ op: string; body?: unknown }> = [];
  let n = 0;
  // Unique per fake: ids are global in the database, like Razorpay's.
  const prefix = randomBytes(4).toString('hex').toUpperCase();
  const fail: Record<string, unknown> = {};
  const product = (id: string) => {
    const p = products.get(id)!;
    return { id, activationStatus: p.activation, requirements: p.requirements };
  };
  const api = {
    createLinkedAccount: jest.fn(async (body: Record<string, unknown>) => {
      calls.push({ op: 'createLinkedAccount', body });
      const existing = [...accounts.entries()].find(([, a]) => a.email === body.email);
      if (existing) {
        throw {
          statusCode: 400,
          error: { description: `Merchant email already exists for account - ${existing[0]}` },
        };
      }
      n += 1;
      const id = `acc_F${prefix}${String(n).padStart(4, '0')}`;
      accounts.set(id, { email: String(body.email), body });
      if (fail.createLost) {
        delete fail.createLost;
        throw { error: { code: 'NO_ANSWER_TIMEOUT', description: 'No answer from Razorpay.' } };
      }
      return { id, status: 'created' };
    }),
    getLinkedAccountReference: jest.fn(async (id: string) =>
      String(accounts.get(id)?.body.reference_id ?? ''),
    ),
    editLinkedAccount: jest.fn(async (id: string, body: Record<string, unknown>) => {
      calls.push({ op: 'editLinkedAccount', body });
      return { id, status: 'created' };
    }),
    createStakeholder: jest.fn(async (accountId: string, body: Record<string, unknown>) => {
      calls.push({ op: 'createStakeholder', body });
      if (fail.stakeholder) {
        delete fail.stakeholder;
        throw { statusCode: 400, error: { description: `The pan ${OWNER_PAN} is invalid` } };
      }
      return { id: `sth_${accountId}` };
    }),
    editStakeholder: jest.fn(async (_a: string, id: string, body: Record<string, unknown>) => {
      calls.push({ op: 'editStakeholder', body });
      return { id };
    }),
    requestRouteProduct: jest.fn(async (accountId: string) => {
      calls.push({ op: 'requestRouteProduct' });
      const id = `acc_prd_${accountId}`;
      products.set(id, {
        accountId,
        activation: 'needs_clarification',
        requirements: [
          { field_reference: 'settlements', reason_code: 'field_missing', resolution_url: '/x' },
        ],
      });
      return product(id);
    }),
    updateRouteProduct: jest.fn(async (_a: string, id: string, body: Record<string, unknown>) => {
      calls.push({ op: 'updateRouteProduct', body });
      const p = products.get(id)!;
      p.activation = 'under_review';
      p.requirements = [];
      return product(id);
    }),
    getRouteProduct: jest.fn(async (_a: string, id: string) => {
      calls.push({ op: 'getRouteProduct' });
      return product(id);
    }),
  };
  return { api, calls, fail, products, accounts };
}

describe('integration-real-postgres: Razorpay linked accounts created from saved details', () => {
  const url = loadDatabaseUrl();
  let db: InstanceType<typeof PrismaClient> | null = null;
  let available = false;
  const orgIds: string[] = [];
  const stamp = Date.now();
  let seq = 0;
  const owner = { id: `la-owner-${stamp}`, email: 'owner@la.test', roles: [] } as never;
  const audits: Array<{ action: string; metadata?: Record<string, unknown> }> = [];

  beforeAll(async () => {
    if (!url) return;
    try {
      db = new PrismaClient({ datasources: { db: { url } } });
      await db!.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      return;
    }
  });

  afterAll(async () => {
    if (!db) return;
    await db.organizerPaymentAccount.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.organizerPayoutAccount.deleteMany({ where: { organizationId: { in: orgIds } } });
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await db.$disconnect();
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) {
          console.warn(`SKIPPED (no database): ${name}`);
          return;
        }
        await fn();
      },
      60_000,
    );

  async function indianOrg(
    over: Record<string, unknown> = {},
    bank: 'verified' | 'unverified' | 'none' = 'verified',
  ) {
    seq += 1;
    const o = await db!.organization.create({
      data: {
        name: `Route Org ${stamp}-${seq}`,
        slug: `route-org-${stamp}-${seq}`,
        status: 'APPROVED',
        legalName: 'Stitch and Spills LLP',
        legalEntityType: 'LLP',
        taxRegistrationKind: 'GSTIN',
        taxRegistrationNumber: '36AAJFS1234K1Z5',
        registeredAddressLine1: '12 Road No 3',
        registeredAddressLine2: 'Banjara Hills',
        registeredCity: 'Hyderabad',
        registeredRegion: 'Telangana',
        registeredPostalCode: '500034',
        registeredCountry: 'IN',
        financeContactName: 'Asha Rao',
        financeContactEmail: `money-${stamp}-${seq}@la.test`,
        financeContactPhone: '+91 98765 43210',
        ...over,
      },
    });
    orgIds.push(o.id);
    if (bank !== 'none') {
      await db!.organizerPayoutAccount.create({
        data: {
          organizationId: o.id,
          currency: 'INR',
          holderName: 'Stitch and Spills LLP',
          bankName: 'HDFC Bank',
          bankCode: 'HDFC0001234',
          accountLast4: '6789',
          accountCipher: encryptAccountNumber(ACCOUNT_NUMBER, Buffer.from(KEY_B64, 'base64')),
          verifiedAt: bank === 'verified' ? new Date() : null,
        },
      });
    }
    return o.id;
  }

  function service(fake = fakeRazorpay(), flags: Record<string, unknown> = {}) {
    const all: Record<string, unknown> = {
      RAZORPAY_ROUTE_ENABLED: 'true',
      PAYOUT_EXECUTION_ENABLED: 'true',
      AUTOMATIC_PAYOUTS_ENABLED: 'true',
      PAYOUT_BANK_ENCRYPTION_KEY: KEY_B64,
      ...flags,
    };
    const svc = new RazorpayLinkedAccountService(
      db as never,
      { assertMember: async () => undefined } as never,
      { get: () => fake.api } as never,
      { get: (k: string) => all[k] } as never,
      { record: async (e: never) => void audits.push(e) } as never,
    );
    return { svc, fake };
  }

  const form = {
    category: 'media_and_entertainment',
    subcategory: 'ticketing',
    stakeholderName: 'Asha Rao',
    stakeholderEmail: 'asha@la.test',
    stakeholderPan: OWNER_PAN,
    acceptTerms: true,
  };
  const row = (orgId: string) =>
    db!.organizerPaymentAccount.findUniqueOrThrow({
      where: { organizationId_provider: { organizationId: orgId, provider: 'razorpay' } },
    });

  maybe(
    'one form creates account, stakeholder, Route product and settlement bank from saved details; no PAN or account number is stored',
    async () => {
      const { svc, fake } = service();
      const o = await indianOrg();
      const view = await svc.submit(owner, o, form);

      expect(fake.calls.map((c) => c.op)).toEqual([
        'createLinkedAccount',
        'createStakeholder',
        'requestRouteProduct',
        'updateRouteProduct',
      ]);
      // Saved details reused: legal name, business PAN from the GSTIN, decrypted bank account.
      expect(fake.calls[0].body).toMatchObject({
        legal_business_name: 'Stitch and Spills LLP',
        business_type: 'llp',
        legal_info: { pan: PAN, gst: '36AAJFS1234K1Z5' },
      });
      expect(fake.calls[3].body).toEqual({
        settlements: {
          account_number: ACCOUNT_NUMBER,
          ifsc_code: 'HDFC0001234',
          beneficiary_name: 'Stitch and Spills LLP',
        },
        tnc_accepted: true,
      });

      const r = await row(o);
      expect(r.providerAccountId).toMatch(/^acc_F/);
      expect(r.accountSource).toBe('API');
      expect(r.routeStakeholderId).toBe(`sth_${r.providerAccountId}`);
      expect(r.routeActivationStatus).toBe('under_review');
      expect(r.onboardingStatus).toBe('PENDING_VERIFICATION');
      expect(r.routeSubmittingAt).toBeNull();
      expect(r.automaticPayoutsAt).toBeNull();
      const stored = JSON.stringify(r);
      for (const secret of [PAN, OWNER_PAN, ACCOUNT_NUMBER]) expect(stored).not.toContain(secret);
      const auditText = JSON.stringify(audits);
      for (const secret of [PAN, OWNER_PAN, ACCOUNT_NUMBER])
        expect(auditText).not.toContain(secret);

      expect(view.setup).toMatchObject({ state: 'IN_PROGRESS' });
      expect(view.prefill.bank).toBe('HDFC Bank ending 6789');
      expect(JSON.stringify(view)).not.toContain(ACCOUNT_NUMBER);
    },
  );

  maybe(
    'needs_clarification shows Razorpay reasons in plain words; resubmitting corrects, never re-creates; activation switches automatic payouts on',
    async () => {
      const { svc, fake } = service();
      const o = await indianOrg();
      await svc.submit(owner, o, form);
      const r1 = await row(o);
      const p = fake.products.get(r1.routeProductId!)!;
      p.activation = 'needs_clarification';
      p.requirements = [{ field_reference: 'legal_info.pan', reason_code: 'needs_clarification' }];
      const v = await svc.view(owner, o);
      expect(v.setup.state).toBe('ACTION_REQUIRED');
      expect(v.setup.nextAction).toBe(
        "Razorpay asked us to correct your business's PAN. Check it and send the form again.",
      );
      expect(v.canSubmit).toBe(true);

      fake.calls.length = 0;
      await svc.submit(owner, o, form);
      expect(fake.calls.map((c) => c.op)).toEqual([
        'editLinkedAccount',
        'editStakeholder',
        'updateRouteProduct',
      ]);
      expect(fake.api.createLinkedAccount).toHaveBeenCalledTimes(1);

      // Razorpay activates it; the webhook names the account, the state is read back.
      p.activation = 'activated';
      p.requirements = [];
      expect(await svc.onAccountEvent(r1.providerAccountId!)).toBe(true);
      const r2 = await row(o);
      expect(r2.onboardingStatus).toBe('ENABLED');
      expect(r2.payoutsEnabled).toBe(true);
      expect(r2.automaticPayoutsAt).not.toBeNull();
      expect((await svc.view(owner, o)).setup).toEqual({
        state: 'VERIFIED',
        summary: 'Verified by Razorpay',
        nextAction: null,
      });
      // A webhook for an account that is not ours does nothing.
      expect(await svc.onAccountEvent('acc_NOTOURS00000')).toBe(false);
    },
  );

  maybe('a lost answer on account creation is recovered, never a second account', async () => {
    const { svc, fake } = service();
    const o = await indianOrg();
    fake.fail.createLost = true;
    await expect(svc.submit(owner, o, form)).rejects.toMatchObject({ status: 503 });
    expect((await row(o)).providerAccountId).toBeNull();
    await svc.submit(owner, o, form);
    const r = await row(o);
    // Adopted the account the lost call made (Razorpay named it when refusing the duplicate).
    expect(r.providerAccountId).toBe([...fake.accounts.keys()][0]);
    expect(fake.accounts.size).toBe(1);
    expect(fake.api.createLinkedAccount).toHaveBeenCalledTimes(2);
    expect(fake.api.createStakeholder).toHaveBeenCalledTimes(1);
  });

  maybe("another organization's account is never adopted", async () => {
    const fake = fakeRazorpay();
    const { svc } = service(fake);
    const a = await indianOrg({ financeContactEmail: `shared-${stamp}@la.test` });
    const b = await indianOrg({ financeContactEmail: `shared-${stamp}@la.test` });
    await svc.submit(owner, a, form);
    await expect(svc.submit(owner, b, form)).rejects.toMatchObject({ status: 409 });
    expect((await row(b)).providerAccountId).toBeNull();
  });

  maybe(
    'a Razorpay refusal is stored in plain words without the value; the next submit continues from the step that failed',
    async () => {
      const { svc, fake } = service();
      const o = await indianOrg();
      fake.fail.stakeholder = true;
      await expect(svc.submit(owner, o, form)).rejects.toMatchObject({ status: 422 });
      const r = await row(o);
      expect(r.providerAccountId).not.toBeNull();
      expect(r.routeStakeholderId).toBeNull();
      expect(r.routeLastError).toBe('Razorpay said: The pan [PAN] is invalid');
      expect(r.routeSubmittingAt).toBeNull();
      expect((await svc.view(owner, o)).setup.state).toBe('ACTION_REQUIRED');
      await svc.submit(owner, o, form);
      expect(fake.api.createLinkedAccount).toHaveBeenCalledTimes(1);
      expect(fake.api.createStakeholder).toHaveBeenCalledTimes(2);
      expect((await row(o)).routeLastError).toBeNull();
    },
  );

  maybe(
    'refuses before calling Razorpay when saved details are missing or Route is off',
    async () => {
      const { svc, fake } = service();
      const noBank = await indianOrg({}, 'unverified');
      await expect(svc.submit(owner, noBank, form)).rejects.toMatchObject({ status: 409 });
      const view = await svc.view(owner, noBank);
      expect(view.missing.map((m) => m.key)).toEqual(['bank']);
      expect(view.canSubmit).toBe(false);
      const pending = await indianOrg({ status: 'PENDING' });
      await expect(svc.submit(owner, pending, form)).rejects.toMatchObject({ status: 409 });
      const { svc: off } = service(fake, { RAZORPAY_ROUTE_ENABLED: undefined });
      await expect(off.submit(owner, await indianOrg(), form)).rejects.toMatchObject({
        status: 503,
      });
      expect(fake.api.createLinkedAccount).not.toHaveBeenCalled();
    },
  );

  maybe(
    'Route not enabled on our Razorpay account (403, as probed on QA) is our setup, not the organizer input',
    async () => {
      const { svc, fake } = service();
      fake.api.createLinkedAccount.mockRejectedValueOnce({
        statusCode: 403,
        error: { description: 'Access is forbidden' },
      });
      const o = await indianOrg();
      await expect(svc.submit(owner, o, form)).rejects.toMatchObject({
        status: 503,
        code: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
      });
      const r = await row(o);
      expect(r.providerAccountId).toBeNull();
      expect(r.routeLastError).toBeNull();
      expect(r.routeSubmittingAt).toBeNull();
    },
  );

  maybe(
    'a bank change after activation pauses automatic payouts until the new verified bank is sent to Razorpay',
    async () => {
      const { svc, fake } = service();
      const o = await indianOrg();
      await svc.submit(owner, o, form);
      const r1 = await row(o);
      fake.products.get(r1.routeProductId!)!.activation = 'activated';
      await svc.refresh(o);
      expect((await row(o)).onboardingStatus).toBe('ENABLED');

      // The organizer saves new bank details (what PayoutAccountsService.save does).
      const bank = await db!.organizerPayoutAccount.findFirstOrThrow({
        where: { organizationId: o },
      });
      await db!.organizerPayoutAccount.update({
        where: { id: bank.id },
        data: { version: { increment: 1 }, verifiedAt: null },
      });
      await pauseRouteForBankChange(db as never, o, 'INR');
      let r = await row(o);
      expect(r.onboardingStatus).toBe('RESTRICTED');
      expect(r.payoutsEnabled).toBe(false);
      // Razorpay still says activated: reading it back must not un-pause.
      await svc.refresh(o);
      r = await row(o);
      expect(r.onboardingStatus).toBe('RESTRICTED');
      const v = await svc.view(owner, o);
      expect(v.setup.state).toBe('ACTION_REQUIRED');
      expect(v.canSubmit).toBe(false); // the new bank is not verified yet

      await db!.organizerPayoutAccount.update({
        where: { id: bank.id },
        data: { verifiedAt: new Date() },
      });
      expect((await svc.view(owner, o)).canSubmit).toBe(true);
      fake.calls.length = 0;
      await svc.submit(owner, o, form);
      expect(fake.calls.map((c) => c.op)).toEqual(['updateRouteProduct']);
      // The fake moves the product back to under_review on a bank change, like a new penny test.
      fake.products.get(r1.routeProductId!)!.activation = 'activated';
      await svc.refresh(o);
      r = await row(o);
      expect(r.onboardingStatus).toBe('ENABLED');
      expect(r.routeBankVersion).toBe(bank.version + 1);
    },
  );

  maybe(
    'an existing Razorpay account with the same email that we did not create is not adopted',
    async () => {
      const { svc, fake } = service();
      const o = await indianOrg();
      // Made by hand in the dashboard with the same email: no reference_id of ours.
      await fake.api.createLinkedAccount({
        email: (await db!.organization.findUniqueOrThrow({ where: { id: o } })).financeContactEmail,
        reference_id: 'dashboard',
      });
      await expect(svc.submit(owner, o, form)).rejects.toMatchObject({ status: 409 });
      expect((await row(o)).providerAccountId).toBeNull();
    },
  );

  maybe('two clicks at once create one account', async () => {
    const { svc, fake } = service();
    const o = await indianOrg();
    const results = await Promise.allSettled([
      svc.submit(owner, o, form),
      svc.submit(owner, o, form),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    expect(fake.api.createLinkedAccount).toHaveBeenCalledTimes(1);
  });
  maybe(
    'with Route off, a page view or account webhook never calls Razorpay or rewrites a dashboard-linked account',
    async () => {
      const fake = fakeRazorpay();
      const getConnectedAccount = jest.fn();
      (fake.api as Record<string, unknown>).getConnectedAccount = getConnectedAccount;
      const { svc } = service(fake, { RAZORPAY_ROUTE_ENABLED: undefined });
      const o = await indianOrg();
      const accId = `acc_DASH${String(stamp).slice(-10)}`;
      await db!.organizerPaymentAccount.create({
        data: {
          organizationId: o,
          provider: 'razorpay',
          providerAccountId: accId,
          accountSource: 'ADMIN',
          onboardingStatus: 'ENABLED',
          chargesEnabled: true,
          payoutsEnabled: true,
        },
      });
      const before = await row(o);
      await svc.view(owner, o);
      expect(await svc.onAccountEvent(accId)).toBe(false);
      expect(getConnectedAccount).not.toHaveBeenCalled();
      expect(fake.calls).toEqual([]);
      const after = await row(o);
      expect(after.updatedAt).toEqual(before.updatedAt);
      expect(after.onboardingStatus).toBe('ENABLED');
      expect(after.payoutsEnabled).toBe(true);
    },
  );
});
