import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AdminPermission } from '@eticketsgo/shared-types';

/**
 * integration-real-postgres - the super admin's test-event tool: mark, report, archive, delete.
 *
 * Through HTTP on the real application, so the guards (SUPER_ADMIN, EVENT_REVIEW, the step-up
 * decorator), the validation and the transaction are the real ones. Every fixture carries this
 * run's suffix and is removed afterwards.
 *
 * What it proves:
 *  - the verdict: DELETABLE with nothing attached, ARCHIVE_ONLY (with reasons) with anything;
 *  - only SUPER_ADMIN reaches the tool: an admin with EVENT_REVIEW + AUDIT_READ and an organizer
 *    owner get 403 on every route;
 *  - both actions need the test flag, the exact event name and a reason of 10+ characters;
 *  - archive works for an event with bookings, payments, refunds and payouts, is refused while
 *    anything is in flight, writes one audit row (actor, reason, before/after) that the history
 *    shows, and a retry writes nothing more;
 *  - archiving changes no money figure the organizer or finance reads (payout summary, finance
 *    records, the event report and its CSV, receipts, the admin payout view);
 *  - an archived event leaves the storefront (search and event page) and the admin "All" list;
 *  - permanent delete is refused with ANY dependency and, for a DELETABLE event, keeps the whole
 *    event in the audit row, removes the row, and answers a retry the same way.
 *
 * Skips (never fabricates a pass) when no database is reachable: each test that runs makes real
 * HTTP calls, so a run of a few milliseconds per test means it skipped.
 */
function loadEnvValue(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  for (const p of ['../../../.env', '../../../../.env']) {
    try {
      const m = readFileSync(resolve(__dirname, p), 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'));
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch {
      /* try next */
    }
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PrismaClient } = require('@prisma/client');
type Client = InstanceType<typeof PrismaClient>;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const REASON = 'QA rehearsal listing, not a real show';

describe('integration-real-postgres: super admin test-event archive and delete', () => {
  const url = loadEnvValue('DATABASE_URL');
  let db: Client | undefined;
  let app: INestApplication | undefined;
  let base = '';
  let available = false;
  const savedEnv = { ...process.env };
  const suffix = `tev-${Date.now()}`;
  const ids: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  let orgId = '';
  let venueId = '';
  let receiptSeq = 0;

  async function http(method: string, path: string, token?: string, body?: unknown) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j = json as any;
    return { status: res.status, json: j?.data ?? j, text };
  }

  async function makeEvent(
    label: string,
    opts: { status?: string; past?: boolean; sessionStatus?: string; test?: boolean } = {},
  ) {
    const status = opts.status ?? 'COMPLETED';
    const title = `${label} ${suffix}`;
    const event = await db!.event.create({
      data: {
        organizationId: orgId,
        venueId,
        title,
        slug: `${label.toLowerCase().replace(/\W+/g, '-')}-${suffix}`,
        category: 'Workshop',
        status,
        publishedAt: status === 'DRAFT' ? null : new Date(Date.now() - 20 * DAY),
        ...(opts.test
          ? { testMarkedAt: new Date(), testMarkedByUserId: ids.super, testReason: REASON }
          : {}),
      },
    });
    const past = opts.past ?? status === 'COMPLETED';
    const startsAt = new Date(Date.now() + (past ? -3 * DAY : 10 * DAY));
    const session = await db!.eventSession.create({
      data: {
        eventId: event.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 2 * HOUR),
        status: opts.sessionStatus ?? (past ? 'COMPLETED' : 'SCHEDULED'),
      },
    });
    const ticketType = await db!.ticketType.create({
      data: {
        eventSessionId: session.id,
        name: 'General',
        priceMinor: 50_000,
        currency: 'INR',
        quantityTotal: 100,
        inventory: { create: { quantityTotal: 100 } },
      },
    });
    return {
      id: event.id as string,
      title,
      slug: event.slug as string,
      sessionId: session.id as string,
      ticketTypeId: ticketType.id as string,
    };
  }

  type Ev = Awaited<ReturnType<typeof makeEvent>>;

  /** A booking on the event; paid unless `status` says otherwise. */
  async function book(
    ev: Ev,
    opts: { status?: string; payment?: string | null; amountMinor?: number } = {},
  ) {
    const amount = opts.amountMinor ?? 50_000;
    const booking = await db!.booking.create({
      data: {
        organizationId: orgId,
        eventId: ev.id,
        eventSessionId: ev.sessionId,
        buyerName: 'Asha Rao',
        buyerEmail: `asha+${Math.random().toString(36).slice(2)}@example.test`,
        status: opts.status ?? 'CONFIRMED',
        paymentMethod: 'ONLINE',
        currency: 'INR',
        feeMode: 'CUSTOMER_PAYS',
        subtotalMinor: amount,
        bookingFeeMinor: 0,
        paymentFeeMinor: 0,
        discountMinor: 0,
        customerFeeMinor: 0,
        organizerFeeMinor: 0,
        taxMinor: 0,
        totalMinor: amount,
        holdExpiresAt: new Date(Date.now() - 120_000),
        confirmedAt: opts.status === 'PENDING_PAYMENT' ? null : new Date(),
      },
    });
    const paymentStatus = opts.payment === undefined ? 'SUCCEEDED' : opts.payment;
    if (paymentStatus) {
      await db!.payment.create({
        data: {
          bookingId: booking.id,
          provider: 'razorpay',
          status: paymentStatus,
          amountMinor: amount,
          currency: 'INR',
          providerRef: `pay_tev_${booking.id}`,
          paidAt: paymentStatus === 'SUCCEEDED' ? new Date() : null,
        },
      });
    }
    return booking as { id: string; totalMinor: number };
  }

  async function receipt(bookingId: string, kind: 'RECEIPT' | 'CREDIT_NOTE', totalMinor: number) {
    receiptSeq += 1;
    return db!.receipt.create({
      data: {
        number: `TEV-${suffix}-${receiptSeq}`,
        kind,
        organizationId: orgId,
        bookingId,
        currency: 'INR',
        subtotalMinor: totalMinor,
        discountMinor: 0,
        feeMinor: 0,
        taxMinor: 0,
        totalMinor,
        documentJson: {},
        ...(kind === 'RECEIPT' ? { saleForBookingId: bookingId } : {}),
      },
    });
  }

  const report = (eventId: string, token = tokens.super) =>
    http('GET', `/admin/events/${eventId}/test-tools`, token);
  const archive = (eventId: string, body: unknown, token = tokens.super) =>
    http('POST', `/admin/events/${eventId}/test-archive`, token, body);
  const remove = (eventId: string, body: unknown, token = tokens.super) =>
    http('POST', `/admin/events/${eventId}/test-delete`, token, body);
  const ok = (ev: Ev) => ({ confirmTitle: ev.title, reason: REASON });

  beforeAll(async () => {
    if (!url) {
      console.warn('[integration-real-postgres] SKIPPED -- no DATABASE_URL');
      return;
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db!.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      console.warn('[integration-real-postgres] SKIPPED -- DB unavailable');
      return;
    }
    process.env.DATABASE_URL = url;
    process.env.APP_ENV = 'LOCAL';
    process.env.THROTTLE_LIMIT = '100000';
    process.env.AUTH_THROTTLE_LIMIT = '100000';
    process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-for-tev-spec-0123456789abcdef';
    process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-for-tev-spec-0123456789';
    process.env.QR_SIGNING_SECRET ??= 'test-qr-secret-for-tev-spec-0123456789';
    process.env.PAYMENT_WEBHOOK_SECRET ??= 'test-webhook-secret-for-tev-spec-0123456789';

    const { AppModule } = await import('../app.module');
    const { AllExceptionsFilter } = await import('../common/all-exceptions.filter');
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jwt = new JwtService({
      secret: app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET'),
    });

    const make = async (key: string, fullName: string, roles: string[], grants: string[] = []) => {
      const user = await db!.user.create({
        data: { email: `${key}-${suffix}@test.invalid`, fullName, passwordHash: 'x', roles },
      });
      for (const permission of grants) {
        await db!.adminGrant.create({ data: { userId: user.id, permission } });
      }
      ids[key] = user.id;
      tokens[key] = jwt.sign(
        { sub: user.id, email: user.email, name: fullName, roles },
        { expiresIn: '30m' },
      );
    };
    await make('owner', 'Lakshmi Prasanna', ['ORGANIZER_OWNER']);
    await make(
      'admin',
      'Asha Reviewer',
      ['ADMIN'],
      [
        AdminPermission.EVENT_REVIEW,
        AdminPermission.AUDIT_READ,
        AdminPermission.FINANCE_READ,
        AdminPermission.PAYOUT_MANAGE,
      ],
    );
    await make('super', 'Sam Super', ['ADMIN', 'SUPER_ADMIN']);
    await make('buyer', 'Ravi Buyer', ['CUSTOMER']);

    const org = await db!.organization.create({
      data: {
        name: `Kalastudio ${suffix}`,
        slug: `kalastudio-${suffix}`,
        status: 'APPROVED',
        registeredCountry: 'India',
      },
    });
    orgId = org.id;
    await db!.organizationMember.create({
      data: { organizationId: orgId, userId: ids.owner, role: 'ORGANIZER_OWNER', status: 'ACTIVE' },
    });
    venueId = (
      await db!.venue.create({
        data: {
          organizationId: orgId,
          name: 'Siddhartha Hall',
          city: 'Vijayawada',
          country: 'IN',
          timezone: 'Asia/Kolkata',
        },
      })
    ).id;
  }, 180_000);

  afterAll(async () => {
    if (db && available) {
      const userIds = Object.values(ids);
      const events = await db.event.findMany({
        where: { organizationId: orgId },
        select: { id: true },
      });
      const eventIds = events.map((e: { id: string }) => e.id);
      await db.auditLog.deleteMany({
        where: {
          OR: [
            { organizationId: orgId },
            { actorUserId: { in: userIds } },
            { entityId: { in: eventIds } },
          ],
        },
      });
      await db.payoutAllocation.deleteMany({ where: { eventId: { in: eventIds } } });
      await db.offlineDrillRun.deleteMany({ where: { organizationId: orgId } });
      await db.offlineAlertAck.deleteMany({ where: { organizationId: orgId } });
      await db.payout.deleteMany({ where: { organizationId: orgId } });
      await db.settlement.deleteMany({ where: { organizationId: orgId } });
      await db.receipt.deleteMany({ where: { organizationId: orgId } });
      await db.refund.deleteMany({ where: { organizationId: orgId } });
      await db.review.deleteMany({ where: { eventId: { in: eventIds } } });
      await db.campaign.deleteMany({ where: { organizationId: orgId } }).catch(() => undefined);
      await db.booking.deleteMany({ where: { organizationId: orgId } });
      await db.eventSession.deleteMany({ where: { event: { organizationId: orgId } } });
      await db.event.deleteMany({ where: { organizationId: orgId } });
      await db.venue.deleteMany({ where: { organizationId: orgId } });
      await db.organizationMember.deleteMany({ where: { organizationId: orgId } });
      await db.organization.deleteMany({ where: { id: orgId } }).catch(() => undefined);
      await db.adminGrant.deleteMany({ where: { userId: { in: userIds } } });
      await db.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
      await db.$disconnect();
    }
    if (app) await app.close();
    process.env = savedEnv;
  }, 120_000);

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      120_000,
    );

  // ── Verdicts ─────────────────────────────────────────────────────────────────────────

  maybe(
    'an event with nothing attached is DELETABLE; one booking makes it ARCHIVE_ONLY',
    async () => {
      const empty = await makeEvent('Empty Rehearsal', { status: 'DRAFT', test: true });
      const r1 = await report(empty.id);
      expect(r1.status).toBe(200);
      expect(r1.json.verdict).toBe('DELETABLE');
      expect(r1.json.reasons).toEqual([]);
      expect(r1.json.canDelete).toBe(true);
      expect(r1.json.counts.bookings).toBe(0);

      const used = await makeEvent('Used Rehearsal', { test: true });
      const b = await book(used);
      await receipt(b.id, 'RECEIPT', b.totalMinor);
      const r2 = await report(used.id);
      expect(r2.json.verdict).toBe('ARCHIVE_ONLY');
      expect(r2.json.canDelete).toBe(false);
      expect(r2.json.counts).toMatchObject({ bookings: 1, payments: 1, receipts: 1 });
      expect(r2.json.reasons).toEqual(
        expect.arrayContaining([
          'Bookings (any status, holds included): 1',
          'Payments: 1',
          'Receipts and tax invoices: 1',
        ]),
      );
      expect(r2.json.canArchive).toBe(true);
    },
  );

  // ── Who may use it ───────────────────────────────────────────────────────────────────

  maybe('only a super admin reaches the tool: admin and organizer get 403 everywhere', async () => {
    const ev = await makeEvent('Guarded Rehearsal', { status: 'DRAFT', test: true });
    for (const who of ['admin', 'owner', 'buyer']) {
      expect((await report(ev.id, tokens[who])).status).toBe(403);
      expect(
        (
          await http('POST', `/admin/events/${ev.id}/test-mark`, tokens[who], {
            marked: false,
            reason: REASON,
          })
        ).status,
      ).toBe(403);
      expect((await archive(ev.id, ok(ev), tokens[who])).status).toBe(403);
      expect((await remove(ev.id, ok(ev), tokens[who])).status).toBe(403);
    }
    // Nothing happened to it.
    const row = await db!.event.findUnique({ where: { id: ev.id } });
    expect(row?.status).toBe('DRAFT');
    expect(row?.testMarkedAt).not.toBeNull();
  });

  // ── Mark as test, and the list filters ───────────────────────────────────────────────

  maybe('marking as a test is audited, idempotent, and drives the Test events filter', async () => {
    const ev = await makeEvent('Mark Me', { status: 'DRAFT' });
    const short = await http('POST', `/admin/events/${ev.id}/test-mark`, tokens.super, {
      marked: true,
      reason: 'test',
    });
    expect(short.status).toBe(400);

    const first = await http('POST', `/admin/events/${ev.id}/test-mark`, tokens.super, {
      marked: true,
      reason: REASON,
    });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ testMarked: true, changed: true });
    const again = await http('POST', `/admin/events/${ev.id}/test-mark`, tokens.super, {
      marked: true,
      reason: REASON,
    });
    expect(again.json).toMatchObject({ testMarked: true, changed: false });
    const rows = await db!.auditLog.findMany({
      where: { entityId: ev.id, action: 'EVENT_TEST_MARKED' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].actorUserId).toBe(ids.super);
    expect(rows[0].metadata).toMatchObject({ reason: REASON });

    const list = await http(
      'GET',
      `/admin/events?test=true&organizationId=${orgId}&pageSize=100`,
      tokens.admin,
    );
    expect(list.status).toBe(200);
    const listed = (list.json as { id: string; testMarkedAt: string | null }[]).map((e) => e.id);
    expect(listed).toContain(ev.id);
    for (const e of list.json as { testMarkedAt: string | null }[]) {
      expect(e.testMarkedAt).not.toBeNull();
    }
  });

  // ── Archive ──────────────────────────────────────────────────────────────────────────

  maybe('archive refuses: not a test, wrong name, short or missing reason', async () => {
    const real = await makeEvent('Real Concert');
    await book(real);
    const notTest = await archive(real.id, ok(real));
    expect(notTest.status).toBe(409);
    expect(notTest.json.message ?? notTest.text).toMatch(/marked as a test/);

    const ev = await makeEvent('Name Check', { test: true });
    await book(ev);
    expect((await archive(ev.id, { confirmTitle: 'Name Check', reason: REASON })).status).toBe(400);
    expect((await archive(ev.id, { confirmTitle: ev.title, reason: 'too short' })).status).toBe(
      400,
    );
    expect((await archive(ev.id, { confirmTitle: ev.title })).status).toBe(400);
    const row = await db!.event.findUnique({ where: { id: ev.id } });
    expect(row?.status).toBe('COMPLETED');
    expect(
      await db!.auditLog.count({ where: { entityId: ev.id, action: 'EVENT_TEST_ARCHIVED' } }),
    ).toBe(0);
  });

  maybe('archive is refused while a sale or money is in flight', async () => {
    // A date to come with sales live.
    const live = await makeEvent('Live Sales', { status: 'PUBLISHED', test: true });
    let res = await archive(live.id, ok(live));
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/Dates still to come with sales live: 1/);

    // A payment not finished.
    const pending = await makeEvent('Pending Pay', { test: true });
    await book(pending, { status: 'PENDING_PAYMENT', payment: 'PROCESSING' });
    res = await archive(pending.id, ok(pending));
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/Payments not finished: 1/);

    // A refund not finished.
    const refunding = await makeEvent('Open Refund', { test: true });
    const b = await book(refunding);
    await db!.refund.create({
      data: {
        bookingId: b.id,
        organizationId: orgId,
        amountMinor: 10_000,
        status: 'REQUESTED',
        reason: 'tev',
      },
    });
    res = await archive(refunding.id, ok(refunding));
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/Refunds not finished \(failed ones included\): 1/);

    // A settlement still to be paid.
    const unsettled = await makeEvent('Unsettled', { test: true });
    await book(unsettled);
    await db!.settlement.create({
      data: {
        organizationId: orgId,
        eventId: unsettled.id,
        currency: 'inr',
        status: 'ELIGIBLE',
        provider: 'razorpay',
        grossSalesMinor: 50_000,
        payableMinor: 45_000,
      },
    });
    res = await archive(unsettled.id, ok(unsettled));
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/Settlements still to be paid: 1/);

    for (const e of [live, pending, refunding, unsettled]) {
      expect((await db!.event.findUnique({ where: { id: e.id } }))?.status).not.toBe('ARCHIVED');
    }
  });

  maybe(
    'archiving an event with sales changes no money figure, leaves the storefront, keeps history',
    async () => {
      const ev = await makeEvent('Finance Rehearsal', { test: true });
      const b1 = await book(ev, { amountMinor: 50_000 });
      const b2 = await book(ev, { amountMinor: 30_000 });
      await receipt(b1.id, 'RECEIPT', 50_000);
      await receipt(b2.id, 'RECEIPT', 30_000);
      const refund = await db!.refund.create({
        data: {
          bookingId: b2.id,
          organizationId: orgId,
          amountMinor: 10_000,
          status: 'COMPLETED',
          reason: 'tev partial',
        },
      });
      await db!.booking.update({ where: { id: b2.id }, data: { status: 'PARTIALLY_REFUNDED' } });
      await db!.receipt.create({
        data: {
          number: `TEV-${suffix}-cn`,
          kind: 'CREDIT_NOTE',
          organizationId: orgId,
          bookingId: b2.id,
          refundId: refund.id,
          currency: 'INR',
          subtotalMinor: 10_000,
          discountMinor: 0,
          feeMinor: 0,
          taxMinor: 0,
          totalMinor: 10_000,
          documentJson: {},
        },
      });
      const payout = await db!.payout.create({
        data: {
          organizationId: orgId,
          eventId: ev.id,
          grossMinor: 80_000,
          refundMinor: 10_000,
          netMinor: 70_000,
          currency: 'INR',
          status: 'PAID',
          paidAt: new Date(),
          paidReference: 'UTR-TEV',
        },
      });
      for (const b of [b1, b2]) {
        await db!.payoutAllocation.create({
          data: {
            payoutId: payout.id,
            bookingId: b.id,
            eventId: ev.id,
            currency: 'INR',
            allocatedNetMinor: b.id === b1.id ? 50_000 : 20_000,
            subtotalMinor: b.totalMinor,
            discountMinor: 0,
            organizerFeeMinor: 0,
            refundShareMinor: b.id === b1.id ? 0 : 10_000,
            bookingFeeMinor: 0,
            paymentFeeMinor: 0,
          },
        });
      }

      // Everything finance reads, as the organizer and the admin read it.
      const reads: [string, string][] = [
        [`/payouts/summary?organizationId=${orgId}`, tokens.owner],
        [`/payouts/summary?organizationId=${orgId}&eventId=${ev.id}`, tokens.owner],
        [`/payouts/finance?organizationId=${orgId}`, tokens.owner],
        [`/payouts/finance?organizationId=${orgId}&eventId=${ev.id}`, tokens.owner],
        [`/payouts?organizationId=${orgId}`, tokens.owner],
        [`/reports/events/${ev.id}`, tokens.owner],
        [`/reports/events/${ev.id}?format=csv`, tokens.owner],
        [`/organizations/${orgId}/receipts`, tokens.owner],
        [`/admin/payouts/organizations/${orgId}`, tokens.admin],
      ];
      const snapshot = async () => {
        const out: Record<string, string> = {};
        for (const [path, token] of reads) {
          const res = await http('GET', path, token);
          expect([path, res.status]).toEqual([path, 200]);
          /*
            Byte-identical, but for volatile clocks and the event's own status label, which is
            meant to change (the event report names it: COMPLETED before, ARCHIVED after).
          */
          out[path] = res.text
            .replace(/"(generatedAt|asOf|now|computedAt)":"[^"]*"/g, '')
            .replace(
              new RegExp(`("id":"${ev.id}","title":"[^"]*","status":)"[A-Z_]+"`),
              '$1"(event status)"',
            );
        }
        return out;
      };
      const before = await snapshot();
      // Sanity: the figures really are there to compare.
      expect(before[`/reports/events/${ev.id}`]).toMatch(/80000|800\.00|70000|700\.00/);

      // Visible on the storefront before.
      expect((await http('GET', `/public/events/${ev.slug}`)).status).toBe(200);

      const res = await archive(ev.id, ok(ev));
      expect(res.status).toBe(201);
      expect(res.json).toMatchObject({ ok: true, outcome: 'ARCHIVED', alreadyDone: false });

      const after = await snapshot();
      expect(after).toEqual(before);

      // Gone from the storefront and the admin "All" list; still on the Archived tab.
      expect((await http('GET', `/public/events/${ev.slug}`)).status).toBe(404);
      const all = await http(
        'GET',
        `/admin/events?organizationId=${orgId}&pageSize=100`,
        tokens.admin,
      );
      expect((all.json as { id: string }[]).map((e) => e.id)).not.toContain(ev.id);
      const archived = await http(
        'GET',
        `/admin/events?organizationId=${orgId}&status=ARCHIVED&pageSize=100`,
        tokens.admin,
      );
      expect((archived.json as { id: string }[]).map((e) => e.id)).toContain(ev.id);
      const counts = await http(
        'GET',
        `/admin/events/status-counts?organizationId=${orgId}`,
        tokens.admin,
      );
      expect(counts.json.counts.ARCHIVED).toBeGreaterThanOrEqual(1);
      expect(counts.json.total).toBe(all.json.length);

      // One audit row, with who, why and the move; the history shows it.
      const rows = await db!.auditLog.findMany({
        where: { entityId: ev.id, action: 'EVENT_TEST_ARCHIVED' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].actorUserId).toBe(ids.super);
      expect(rows[0].metadata).toMatchObject({
        from: 'COMPLETED',
        status: 'ARCHIVED',
        reason: REASON,
        verdict: 'ARCHIVE_ONLY',
      });
      const history = await http('GET', `/admin/events/${ev.id}/history`, tokens.admin);
      expect(history.status).toBe(200);
      expect(JSON.stringify(history.json)).toContain('EVENT_TEST_ARCHIVED');
      const row = await db!.event.findUnique({ where: { id: ev.id } });
      expect(row).toMatchObject({
        status: 'ARCHIVED',
        archivedByUserId: ids.super,
        archiveReason: REASON,
      });

      // A retry: same answer, nothing new written.
      const retry = await archive(ev.id, ok(ev));
      expect(retry.status).toBe(201);
      expect(retry.json).toMatchObject({ outcome: 'ARCHIVED', alreadyDone: true });
      expect(
        await db!.auditLog.count({ where: { entityId: ev.id, action: 'EVENT_TEST_ARCHIVED' } }),
      ).toBe(1);

      // And delete stays refused: it has records.
      expect((await remove(ev.id, ok(ev))).status).toBe(409);
    },
  );

  maybe('an archived event with a paused future date leaves search results', async () => {
    const ev = await makeEvent('Search Rehearsal', {
      status: 'PUBLISHED',
      past: false,
      sessionStatus: 'PAUSED',
      test: true,
    });
    const q = encodeURIComponent(`Search Rehearsal ${suffix}`);
    const before = await http('GET', `/public/events?q=${q}`);
    expect(before.status).toBe(200);
    const listed = (r: typeof before) =>
      JSON.stringify(r.json).includes(ev.id) || JSON.stringify(r.json).includes(ev.slug);
    expect(listed(before)).toBe(true);
    expect((await archive(ev.id, ok(ev))).status).toBe(201);
    const after = await http('GET', `/public/events?q=${q}`);
    expect(listed(after)).toBe(false);
  });

  maybe('a CANCELLED test event is never archived: its money is owed back to buyers', async () => {
    const ev = await makeEvent('Cancelled Rehearsal', {
      status: 'CANCELLED',
      past: false,
      test: true,
    });
    await db!.eventSession.update({ where: { id: ev.sessionId }, data: { status: 'CANCELLED' } });
    const b = await book(ev);
    // Fully refunded and nothing open: still refused, outright.
    await db!.refund.create({
      data: {
        bookingId: b.id,
        organizationId: orgId,
        amountMinor: b.totalMinor,
        status: 'COMPLETED',
        reason: 'tev',
      },
    });
    await db!.booking.update({ where: { id: b.id }, data: { status: 'REFUNDED' } });
    const r = await report(ev.id);
    expect(r.json.canArchive).toBe(false);
    expect(r.json.archiveBlockers[0]).toMatch(/cancelled/);
    const res = await archive(ev.id, ok(ev));
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/owed back to buyers/);
    expect((await db!.event.findUnique({ where: { id: ev.id } }))?.status).toBe('CANCELLED');
  });

  maybe('a FAILED refund or a FAILED payout is still in flight', async () => {
    const refunding = await makeEvent('Failed Refund', { test: true });
    const b = await book(refunding);
    await db!.refund.create({
      data: {
        bookingId: b.id,
        organizationId: orgId,
        amountMinor: 5_000,
        status: 'FAILED',
        reason: 'tev',
      },
    });
    let res = await archive(refunding.id, ok(refunding));
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/Refunds not finished \(failed ones included\): 1/);

    const paying = await makeEvent('Failed Payout', { test: true });
    await book(paying);
    await db!.payout.create({
      data: {
        organizationId: orgId,
        eventId: paying.id,
        status: 'FAILED',
        currency: 'INR',
        netMinor: 45_000,
      },
    });
    res = await archive(paying.id, ok(paying));
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/Payouts not yet paid \(failed ones included\): 1/);
  });

  maybe(
    'a retried archive on an archived event that is not a test answers 409, not OK',
    async () => {
      const ev = await makeEvent('Organizer Archived', { status: 'ARCHIVED' });
      const res = await archive(ev.id, ok(ev));
      expect(res.status).toBe(409);
      expect(res.text).toMatch(/marked as a test/);
    },
  );

  // ── Permanent delete ─────────────────────────────────────────────────────────────────

  maybe('permanent delete is refused with any dependency at all', async () => {
    const cases: [string, (ev: Ev) => Promise<unknown>][] = [
      ['an expired hold', (ev) => book(ev, { status: 'EXPIRED', payment: null })],
      [
        'a review',
        (ev) => db!.review.create({ data: { eventId: ev.id, userId: ids.buyer, rating: 4 } }),
      ],
      [
        'a settlement',
        (ev) =>
          db!.settlement.create({
            data: { organizationId: orgId, eventId: ev.id, currency: 'inr', status: 'TRANSFERRED' },
          }),
      ],
      [
        'a payout',
        (ev) =>
          db!.payout.create({
            data: { organizationId: orgId, eventId: ev.id, status: 'PAID', currency: 'INR' },
          }),
      ],
      [
        'a dispute',
        (ev) =>
          db!.dispute.create({
            data: {
              eventId: ev.id,
              organizationId: orgId,
              provider: 'stripe',
              providerDisputeId: `dp_${suffix}_${ev.id}`,
              amountMinor: 100,
              currency: 'usd',
              status: 'WON',
            },
          }),
      ],
      [
        'an offline drill run',
        (ev) =>
          db!.offlineDrillRun.create({
            data: {
              organizationId: orgId,
              eventId: ev.id,
              eventSessionId: ev.sessionId,
              drillKey: 'DEVICE_LOSS',
              outcome: 'PASS',
              summary: 'tev',
            },
          }),
      ],
      [
        'an offline alert acknowledgement',
        (ev) =>
          db!.offlineAlertAck.create({
            data: {
              organizationId: orgId,
              eventSessionId: ev.sessionId,
              alertKey: 'tev',
              severityAtAck: 'WARN',
              reason: 'tev',
              acknowledgedByUserId: ids.super,
            },
          }),
      ],
    ];
    for (const [label, attach] of cases) {
      const ev = await makeEvent(`Dep ${label}`, { status: 'DRAFT', test: true });
      await attach(ev);
      const res = await remove(ev.id, ok(ev));
      expect([label, res.status]).toEqual([label, 409]);
      expect(await db!.event.findUnique({ where: { id: ev.id } })).not.toBeNull();
    }
  });

  maybe('delete needs the test flag, the exact name and a reason', async () => {
    const plain = await makeEvent('Plain Draft', { status: 'DRAFT' });
    expect((await remove(plain.id, ok(plain))).status).toBe(409);
    const ev = await makeEvent('Named Draft', { status: 'DRAFT', test: true });
    expect((await remove(ev.id, { confirmTitle: 'named draft', reason: REASON })).status).toBe(400);
    expect((await remove(ev.id, { confirmTitle: ev.title, reason: '' })).status).toBe(400);
    expect(await db!.event.findUnique({ where: { id: ev.id } })).not.toBeNull();
  });

  maybe(
    'a DELETABLE test event is removed with its snapshot in the audit row; retry is a no-op',
    async () => {
      const ev = await makeEvent('Gone Draft', { status: 'UNDER_REVIEW', past: false, test: true });
      const res = await remove(ev.id, ok(ev));
      expect(res.status).toBe(201);
      expect(res.json).toMatchObject({ ok: true, outcome: 'DELETED', alreadyDone: false });
      expect(await db!.event.findUnique({ where: { id: ev.id } })).toBeNull();
      expect(await db!.eventSession.findUnique({ where: { id: ev.sessionId } })).toBeNull();

      const rows = await db!.auditLog.findMany({
        where: { entityId: ev.id, action: 'EVENT_TEST_DELETED' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].actorUserId).toBe(ids.super);
      const meta = rows[0].metadata as Record<string, unknown> & {
        snapshot: { title: string; sessions: { id: string; ticketTypes: { id: string }[] }[] };
      };
      expect(meta).toMatchObject({ from: 'UNDER_REVIEW', status: 'DELETED', reason: REASON });
      expect(meta.snapshot.title).toBe(ev.title);
      expect(meta.snapshot.sessions[0].id).toBe(ev.sessionId);
      expect(meta.snapshot.sessions[0].ticketTypes[0].id).toBe(ev.ticketTypeId);

      const retry = await remove(ev.id, ok(ev));
      expect(retry.status).toBe(201);
      expect(retry.json).toMatchObject({ outcome: 'DELETED', alreadyDone: true });
      expect(
        await db!.auditLog.count({ where: { entityId: ev.id, action: 'EVENT_TEST_DELETED' } }),
      ).toBe(1);

      // The history outlives the row.
      const history = await http('GET', `/admin/events/${ev.id}/history`, tokens.admin);
      expect(history.status).toBe(200);
      expect(JSON.stringify(history.json)).toContain('EVENT_TEST_DELETED');
    },
  );
});
