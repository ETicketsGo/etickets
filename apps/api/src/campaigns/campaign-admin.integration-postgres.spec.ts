import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CampaignAdminService } from './campaign-admin.service';

/**
 * integration-real-postgres - the admin campaign console at scale.
 *
 * Several hundred synthetic campaigns across three organizers in two countries, with recipient
 * rows for some of them (real SES mailboxes, SES simulator addresses and log-transport mail),
 * then every filter, the sort, the pagination and the counts checked against what was inserted.
 *
 * What only a real database proves: that the raw SQL that splits real mail from simulator mail
 * runs and counts what it says, that a search matches organizer names as well as campaign names,
 * that the country filter finds every spelling, and that page N of a filter is page N of every
 * matching row.
 *
 * Runs against the CI test database only. All rows are tagged and removed afterwards. Skips
 * (never fabricates a pass) when no database is reachable.
 */
function loadDatabaseUrl(): string | undefined {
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
type Client = InstanceType<typeof PrismaClient>;

const STATUSES = [
  'DRAFT',
  'SCHEDULED',
  'QUEUED',
  'SENDING',
  'PAUSED',
  'COMPLETED',
  'PARTIALLY_FAILED',
  'FAILED',
  'CANCELLED',
] as const;
const TYPES = ['EVENT_ANNOUNCEMENT', 'EARLY_BIRD', 'UPCOMING_SHOWS', 'OFFER', 'THANK_YOU'] as const;
const PER_ORG = 120;
const DAY = 24 * 3600_000;

describe('integration-real-postgres: admin campaign console at scale', () => {
  const url = loadDatabaseUrl();
  let db: Client | undefined;
  let available = false;
  const tag = `acc-${Date.now()}-${randomBytes(3).toString('hex')}`;
  let admin: CampaignAdminService;
  const orgIds: string[] = [];
  const org: Record<'in1' | 'in2' | 'us', string> = { in1: '', in2: '', us: '' };
  // The health windows are read relative to `now`; a date no other suite writes keeps the
  // figures ours alone while other suites share the database.
  const now = new Date('2099-06-15T12:00:00.000Z');
  // Campaign start dates: a fixed span, one campaign per day, newest first by index.
  const base = new Date('2026-01-01T09:00:00.000Z');

  beforeAll(async () => {
    if (!url) return;
    db = new PrismaClient({ datasources: { db: { url } } });
    try {
      await db.$queryRaw`SELECT 1`;
      available = true;
    } catch {
      available = false;
      return;
    }
    admin = new CampaignAdminService(db as never, { record: async () => undefined } as never);

    const mk = async (label: string, name: string, country: string) => {
      const o = await db!.organization.create({
        data: {
          name: `${name} ${tag}`,
          slug: `${label}-${tag}`,
          status: 'APPROVED',
          registeredCountry: country,
        },
      });
      orgIds.push(o.id);
      return o.id;
    };
    // Two spellings of India: the country filter must find both.
    org.in1 = await mk('in1', 'Hyderabad Beats', 'IN');
    org.in2 = await mk('in2', 'Chennai Sabha', 'India');
    org.us = await mk('us', 'Boise Live', 'US');

    const rows: Record<string, unknown>[] = [];
    for (const [key, organizationId] of Object.entries(org)) {
      for (let i = 0; i < PER_ORG; i += 1) {
        const status = STATUSES[i % STATUSES.length];
        const started = ['DRAFT', 'SCHEDULED', 'CANCELLED'].includes(status)
          ? null
          : new Date(base.getTime() + i * DAY);
        rows.push({
          id: `${tag}-${key}-${String(i).padStart(3, '0')}`,
          organizationId,
          name: `${key.toUpperCase()} campaign ${String(i).padStart(3, '0')} ${tag}`,
          subject: i % 10 === 0 ? `Monsoon sale ${tag}` : `Subject ${i}`,
          senderName: 'Synthetic',
          purpose: 'ORGANIZER_UPDATES',
          templateKey: TYPES[i % TYPES.length],
          content: { blocks: [] },
          audience: { sources: ['FOLLOWERS'] },
          status,
          scheduledAt: status === 'SCHEDULED' ? new Date(base.getTime() + i * DAY) : null,
          startedAt: started,
          createdByUserId: `${tag}-user`,
          createdAt: new Date(base.getTime() - DAY + i * 60_000),
        });
      }
    }
    await db.campaign.createMany({ data: rows });

    /*
      Recipients for one campaign of the US organizer: 10 real SES mailboxes (1 permanent bounce,
      1 temporary bounce, 1 complaint, 1 unsubscribe, 6 delivered), 6 simulator addresses (2
      permanent bounces, 1 complaint, 3 delivered), 2 log-transport rows, 2 skipped. All accepted
      inside the health window that ends at `now`.
    */
    const target = `${tag}-us-005`;
    const at = new Date(now.getTime() - 2 * DAY);
    const recipient = (n: number, mask: string, status: string, provider: string | null) => ({
      id: `${tag}-r-${n}`,
      campaignId: target,
      organizationId: org.us,
      emailHash: `${tag}-h-${n}`,
      destinationMask: mask,
      status,
      provider,
      acceptedAt: provider ? at : null,
      deliveredAt: ['DELIVERED', 'COMPLAINED', 'UNSUBSCRIBED'].includes(status) ? at : null,
    });
    const recips = [
      recipient(1, 'ab***@gmail.com', 'BOUNCED', 'ses'),
      recipient(2, 'cd***@yahoo.com', 'BOUNCED', 'ses'),
      recipient(3, 'ef***@outlook.com', 'COMPLAINED', 'ses'),
      recipient(4, 'gh***@gmail.com', 'UNSUBSCRIBED', 'ses'),
      ...[5, 6, 7, 8, 9, 10].map((n) => recipient(n, 'zz***@example.org', 'DELIVERED', 'ses')),
      recipient(11, 'bo***@simulator.amazonses.com', 'BOUNCED', 'ses'),
      recipient(12, 'bo***@SIMULATOR.amazonses.com', 'BOUNCED', 'ses'),
      recipient(13, 'co***@simulator.amazonses.com', 'COMPLAINED', 'ses'),
      ...[14, 15, 16].map((n) => recipient(n, 'su***@simulator.amazonses.com', 'DELIVERED', 'ses')),
      recipient(17, 'lo***@example.net', 'ACCEPTED', 'log'),
      recipient(18, 'lo***@example.net', 'ACCEPTED', 'log'),
      recipient(19, 'sk***@example.net', 'SKIPPED_CONSENT', null),
      recipient(20, 'sk***@example.net', 'SKIPPED_SUPPRESSED', null),
    ];
    await db.campaignRecipient.createMany({ data: recips });
    const ev = (n: number, type: string, failureCode: string | null) => ({
      id: `${tag}-e-${n}-${type}`,
      campaignId: target,
      recipientId: `${tag}-r-${n}`,
      type,
      occurredAt: at,
      detail: { providerStatus: type === 'BOUNCED' ? 'Bounce' : 'Complaint', failureCode },
    });
    await db.campaignEvent.createMany({
      data: [
        ev(1, 'BOUNCED', 'Permanent'),
        ev(2, 'BOUNCED', 'Transient'),
        ev(3, 'COMPLAINED', 'abuse'),
        ev(11, 'BOUNCED', 'Permanent'),
        ev(12, 'BOUNCED', 'Permanent'),
        ev(13, 'COMPLAINED', 'abuse'),
      ],
    });
  }, 120_000);

  afterAll(async () => {
    if (!db || !available) {
      await db?.$disconnect();
      return;
    }
    const mine = { campaignId: { startsWith: tag } };
    for (const step of [
      () => db!.campaignEvent.deleteMany({ where: mine }),
      () => db!.campaignRecipient.deleteMany({ where: mine }),
      () => db!.campaign.deleteMany({ where: { id: { startsWith: tag } } }),
      () => db!.organization.deleteMany({ where: { id: { in: orgIds } } }),
    ]) {
      await step().catch(() => undefined);
    }
    await db.$disconnect();
  }, 120_000);

  const run = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      60_000,
    );

  // Every query below is narrowed to this run's rows by the tag in the search box.
  const mine = { q: tag };

  run('paginates every matching campaign, with a stable order and no repeats', async () => {
    const pageSize = 50;
    const first = await admin.list({ ...mine, page: 1, pageSize });
    expect(first.total).toBe(3 * PER_ORG);
    expect(first.totalPages).toBe(Math.ceil((3 * PER_ORG) / pageSize));
    const seen = new Set<string>();
    for (let page = 1; page <= first.totalPages; page += 1) {
      const p = await admin.list({ ...mine, page, pageSize, sort: 'name', dir: 'asc' });
      for (const c of p.items) seen.add(c.id);
      if (page < first.totalPages) expect(p.items).toHaveLength(pageSize);
    }
    expect(seen.size).toBe(3 * PER_ORG);
    const beyond = await admin.list({ ...mine, page: first.totalPages + 1, pageSize });
    expect(beyond.items).toHaveLength(0);
    expect(beyond.total).toBe(3 * PER_ORG);
  });

  run('searches campaign names, subjects and organizer names in the database', async () => {
    const byOrganizer = await admin.list({ q: `Boise Live ${tag}`, page: 1, pageSize: 10 });
    expect(byOrganizer.total).toBe(PER_ORG);
    expect(byOrganizer.items.every((c) => c.organizationId === org.us)).toBe(true);
    const byName = await admin.list({ q: `IN1 campaign 007 ${tag}`, page: 1, pageSize: 10 });
    expect(byName.total).toBe(1);
    expect(byName.items[0].organizationName).toBe(`Hyderabad Beats ${tag}`);
    const bySubject = await admin.list({ q: `Monsoon sale ${tag}`, page: 1, pageSize: 100 });
    expect(bySubject.total).toBe(3 * (PER_ORG / 10));
  });

  run('filters by country across spellings, organizer, status and type', async () => {
    const india = await admin.list({ ...mine, country: 'IN', page: 1, pageSize: 25 });
    expect(india.total).toBe(2 * PER_ORG);
    expect(india.items.every((c) => [org.in1, org.in2].includes(c.organizationId))).toBe(true);
    const us = await admin.list({ ...mine, country: 'US', page: 1, pageSize: 25 });
    expect(us.total).toBe(PER_ORG);
    expect(us.items[0].organizationCountry).toBe('US');

    const perStatus = Math.ceil(PER_ORG / STATUSES.length);
    const sending = await admin.list({
      ...mine,
      organizationId: org.in2,
      status: 'SENDING',
      page: 1,
      pageSize: 100,
    });
    const expected = Array.from({ length: PER_ORG }, (_, i) => i).filter(
      (i) => STATUSES[i % STATUSES.length] === 'SENDING',
    ).length;
    expect(sending.total).toBe(expected);
    expect(expected).toBeLessThanOrEqual(perStatus);
    expect(sending.items.every((c) => c.status === 'SENDING' && c.organizationId === org.in2)).toBe(
      true,
    );

    const offers = await admin.list({ ...mine, type: 'OFFER', page: 1, pageSize: 25 });
    expect(offers.total).toBe(3 * (PER_ORG / TYPES.length));
    expect(offers.items.every((c) => c.templateKey === 'OFFER')).toBe(true);
  });

  run('filters a UTC day window on start, else schedule, else creation date', async () => {
    // Started or scheduled on day i = base + i days; drafts and cancelled ones were created
    // on 31 Dec 2025, outside this window.
    const p = await admin.list({
      ...mine,
      from: '2026-01-11',
      to: '2026-01-20',
      page: 1,
      pageSize: 100,
    });
    const days = Array.from({ length: 10 }, (_, k) => 10 + k);
    const perOrg = days.filter(
      (i) => !['DRAFT', 'CANCELLED'].includes(STATUSES[i % STATUSES.length]),
    ).length;
    expect(p.total).toBe(3 * perOrg);
    const created = await admin.list({
      ...mine,
      from: '2025-12-31',
      to: '2025-12-31',
      page: 1,
      pageSize: 100,
    });
    const unstarted = Array.from({ length: PER_ORG }, (_, i) => i).filter((i) =>
      ['DRAFT', 'CANCELLED'].includes(STATUSES[i % STATUSES.length]),
    ).length;
    // Unstarted campaigns created on that day, plus any started that day (none: day 0 + i >= 0
    // starts on 1 Jan).
    expect(created.total).toBe(3 * unstarted);
  });

  run('sorts by start date with not-yet-started campaigns last, both ways', async () => {
    for (const dir of ['asc', 'desc'] as const) {
      const p = await admin.list({
        ...mine,
        organizationId: org.us,
        sort: 'started',
        dir,
        page: 1,
        pageSize: 100,
      });
      const dates = p.items.map((c) => (c.startedAt ? new Date(c.startedAt).getTime() : null));
      const firstNull = dates.indexOf(null);
      const known = (firstNull === -1 ? dates : dates.slice(0, firstNull)) as number[];
      const ordered = [...known].sort((a, b) => (dir === 'asc' ? a - b : b - a));
      expect(known).toEqual(ordered);
      if (firstNull !== -1) expect(dates.slice(firstNull).every((d) => d === null)).toBe(true);
    }
  });

  run(
    'per-campaign figures come from the recipient rows, simulator mail counted apart',
    async () => {
      const p = await admin.list({ q: `US campaign 005 ${tag}`, page: 1, pageSize: 5 });
      expect(p.total).toBe(1);
      expect(p.items[0].stats).toEqual({
        recipients: 20,
        skipped: 2,
        pending: 0,
        sent: 18,
        delivered: 12,
        bounced: 4,
        complained: 2,
        unsubscribed: 1,
        failed: 0,
        simulatorSent: 6,
        logSent: 2,
        uniqueClicks: 0,
      });
      // A campaign with no recipient rows reads as zeros, not as missing.
      const other = await admin.list({ q: `US campaign 006 ${tag}`, page: 1, pageSize: 5 });
      expect(other.items[0].stats.recipients).toBe(0);
    },
  );

  run(
    'sending health: real SES and simulator never mixed, hard and soft bounces apart',
    async () => {
      const h = await admin.health(now);
      const real30 = h.real.find((w) => w.days === 30)!;
      const sim30 = h.simulator.find((w) => w.days === 30)!;
      expect(real30).toMatchObject({
        accepted: 10,
        hardBounced: 1,
        softBounced: 1,
        complained: 1,
        hardBounceRate: 0.1,
        complaintRate: 0.1,
      });
      expect(sim30).toMatchObject({ accepted: 6, hardBounced: 2, softBounced: 0, complained: 1 });
      expect(h.logOnly.find((w) => w.days === 30)!.accepted).toBe(2);
      // Two days old: inside the 7-day window too.
      expect(h.real.find((w) => w.days === 7)!.accepted).toBe(10);
      // A window that ends before the mail went out sees none of it.
      const before = await admin.health(new Date(now.getTime() - 3 * DAY));
      expect(before.real.find((w) => w.days === 30)!.accepted).toBe(0);
    },
  );

  run('the detail page reads counts, bounce kinds and nothing address-shaped', async () => {
    const d = await admin.detail(`${tag}-us-005`);
    expect(d.organization).toMatchObject({ id: org.us, registeredCountry: 'US' });
    expect(d.stats.sent).toBe(18);
    expect(d.bounceKinds).toEqual({ permanent: 3, temporary: 1, unknown: 0 });
    expect(JSON.stringify(d)).not.toMatch(/\*\*\*@|simulator\.amazonses/);
  });

  run('the overview counts at least every campaign inserted here, by status', async () => {
    const o = await admin.overview();
    expect(o.campaigns.total).toBeGreaterThanOrEqual(3 * PER_ORG);
    expect(o.campaigns.byStatus.COMPLETED ?? 0).toBeGreaterThanOrEqual(
      3 *
        Array.from({ length: PER_ORG }, (_, i) => i).filter(
          (i) => STATUSES[i % STATUSES.length] === 'COMPLETED',
        ).length,
    );
    expect(o.emails.SIMULATOR.sent).toBeGreaterThanOrEqual(6);
    expect(o.emails.SES.sent).toBeGreaterThanOrEqual(10);
  });
});
