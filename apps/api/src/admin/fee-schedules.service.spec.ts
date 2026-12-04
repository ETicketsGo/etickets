import { FeeSchedulesService } from './fee-schedules.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuditService } from '../audit/audit.service';
import { scheduleFingerprint } from '../pricing/fee-schedule-fingerprint';
import type { ScheduleBand } from './fee-schedule-validation';

/**
 * Draft -> publish against an in-memory store that behaves like the two tables: the live bands
 * do not move until a publish, a publish writes everything or nothing, and a publish from a
 * schedule that moved on is refused.
 */

type Rule = {
  id: string;
  label: string;
  currency: string;
  minMinor: number;
  maxMinor: number | null;
  feeMinor: number;
  feeType: string;
  feePercentBps: number | null;
  minFeeMinor: number | null;
  maxFeeMinor: number | null;
  country: string;
  region: string;
  active: boolean;
  deletedAt: Date | null;
  deletedByUserId: string | null;
};
type Draft = {
  id: string;
  currency: string;
  status: 'OPEN' | 'PENDING_APPROVAL' | 'PUBLISHED' | 'DISCARDED';
  contributorUserIds?: string[];
  submittedByUserId?: string | null;
  submittedBandsHash?: string | null;
  updatedByUserId?: string | null;
  baseFingerprint: string;
  bands: ScheduleBand[];
  version: number | null;
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
  publishedAt: Date | null;
  publishedByUserId: string | null;
};

const rule = (
  id: string,
  currency: string,
  minMinor: number,
  maxMinor: number | null,
  feeMinor: number,
  country: string,
): Rule => ({
  id,
  label: id,
  currency,
  minMinor,
  maxMinor,
  feeMinor,
  feeType: 'FLAT',
  feePercentBps: null,
  minFeeMinor: null,
  maxFeeMinor: null,
  country,
  region: '*',
  active: true,
  deletedAt: null,
  deletedByUserId: null,
});

function store() {
  const rules: Rule[] = [
    rule('usd-low', 'USD', 0, 9_999, 199, 'United States'),
    rule('usd-high', 'USD', 10_000, null, 299, 'United States'),
    rule('inr-a', 'INR', 0, 19_900, 500, 'India'),
    rule('inr-b', 'INR', 20_000, null, 1_000, 'India'),
  ];
  const drafts: Draft[] = [];
  let seq = 0;
  const live = (currency: string) =>
    rules
      .filter((r) => r.currency === currency && r.deletedAt === null)
      .sort((a, b) => a.minMinor - b.minMinor);
  // Equality, `{ in: [...] }`, and Dates compared by time - what the service's queries use.
  const matchDraft = (d: Draft, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      const have = (d as Record<string, unknown>)[k];
      if (v && typeof v === 'object' && 'in' in (v as object)) {
        return ((v as { in: unknown[] }).in ?? []).includes(have);
      }
      if (v instanceof Date) return have instanceof Date && have.getTime() === v.getTime();
      return have === v;
    });
  const decisions: Record<string, unknown>[] = [];

  const db = {
    feeRule: {
      findMany: jest.fn(async ({ where }: { where: { currency: string } }) =>
        live(where.currency).map((r) => ({ ...r })),
      ),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Rule> }) => {
        const r = rules.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return r;
      }),
      create: jest.fn(async ({ data }: { data: Partial<Rule> }) => {
        const r = { ...rule(`new-${++seq}`, data.currency!, 0, null, 0, '*'), ...data } as Rule;
        rules.push(r);
        return r;
      }),
      updateMany: jest.fn(
        async ({ where, data }: { where: { id: { in: string[] } }; data: Partial<Rule> }) => {
          for (const r of rules) if (where.id.in.includes(r.id)) Object.assign(r, data);
          return { count: where.id.in.length };
        },
      ),
    },
    feeScheduleDraft: {
      findFirst: jest.fn(async ({ where }: { where: Partial<Draft> }) => {
        return drafts.find((d) => matchDraft(d, where)) ?? null;
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        const d = drafts.find((x) => x.id === where.id);
        return d ? { ...d, bands: JSON.parse(JSON.stringify(d.bands)) } : null;
      }),
      findMany: jest.fn(async ({ where }: { where: Partial<Draft> }) =>
        drafts
          .filter((d) => matchDraft(d, where))
          .sort((a, b) => (b.version ?? 0) - (a.version ?? 0)),
      ),
      create: jest.fn(async ({ data }: { data: Partial<Draft> }) => {
        const d = {
          id: `d${++seq}`,
          status: 'OPEN',
          version: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          publishedAt: null,
          publishedByUserId: null,
          contributorUserIds: [],
          ...data,
        } as Draft;
        drafts.push(d);
        return d;
      }),
      updateMany: jest.fn(
        async ({ where, data }: { where: Record<string, unknown>; data: Partial<Draft> }) => {
          const hit = drafts.filter((d) => matchDraft(d, where));
          for (const d of hit) Object.assign(d, data, { updatedAt: new Date(Date.now() + ++seq) });
          return { count: hit.length };
        },
      ),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Draft> }) => {
        const d = drafts.find((x) => x.id === where.id)!;
        if (
          data.version != null &&
          drafts.some((o) => o !== d && o.currency === d.currency && o.version === data.version)
        ) {
          throw new Error('unique constraint (currency, version)');
        }
        Object.assign(d, data, { updatedAt: new Date(Date.now() + ++seq) });
        return d;
      }),
      aggregate: jest.fn(
        async ({ where }: { where: Partial<Draft> & { publishedAt?: { lte: Date } } }) => ({
          _max: {
            version: drafts
              .filter((d) => {
                const { publishedAt, ...rest } = where;
                if (publishedAt && !(d.publishedAt && d.publishedAt <= publishedAt.lte))
                  return false;
                return matchDraft(d, rest);
              })
              .reduce<number | null>((m, d) => Math.max(m ?? 0, d.version ?? 0), null),
          },
        }),
      ),
    },
    feeScheduleDecision: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `dec${++seq}`, createdAt: new Date(), ...data };
        decisions.push(row);
        return row;
      }),
      findMany: jest.fn(async ({ where }: { where: { draftId: string } }) =>
        decisions.filter((x) => x.draftId === where.draftId),
      ),
    },
    $executeRaw: jest.fn(async () => 1),
    auditLog: { create: jest.fn() },
  };
  /*
    All-or-nothing: the transaction runs against a copy, and the copy replaces the store only
    when the callback returns. A throw leaves the store exactly as it was.
  */
  const prisma = {
    ...db,
    // Nobody here is a Super Admin: the maker-checker cases below are about ordinary admins.
    // Super Admin self-approval is covered by self-approval.spec.ts and the Postgres suite.
    user: { findUnique: jest.fn().mockResolvedValue({ roles: ['ADMIN'], status: 'ACTIVE' }) },
    $transaction: jest.fn(async (fn: (tx: typeof db) => Promise<unknown>) => {
      const rulesBefore = JSON.parse(JSON.stringify(rules));
      const draftsBefore = drafts.map((d) => ({ ...d }));
      try {
        return await fn(db);
      } catch (err) {
        rules.splice(0, rules.length, ...rulesBefore);
        drafts.splice(0, drafts.length, ...draftsBefore);
        throw err;
      }
    }),
  };
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordInTransaction: jest.fn().mockResolvedValue(undefined),
    afterCommit: jest.fn(),
  };
  const svc = new FeeSchedulesService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
  );
  /*
    The only way a schedule goes live now: its maker submits it, somebody else approves it.
    `maker` is whoever worked on the draft; the checker is a different person by construction.
  */
  const publish = async (maker: string, id: string) => {
    await svc.submit(maker, id);
    return svc.approve(`checker-of-${maker}`, id);
  };
  return { svc, rules, drafts, audit, live, db, publish, decisions };
}

const snapshot = (rules: Rule[]) => JSON.stringify(rules);

describe('FeeSchedulesService', () => {
  it('a draft copies the live bands and changes nothing live while it is edited', async () => {
    const { svc, rules, db } = store();
    const before = snapshot(rules);
    const draft = await svc.createDraft('admin', 'USD');
    expect(draft.bands.map((b) => b.sourceId)).toEqual(['usd-low', 'usd-high']);
    // Broken on purpose: a gap. Allowed in a draft, reported, nothing written live.
    const saved = await svc.saveDraft('admin', draft.id, [
      { ...draft.bands[0] },
      { ...draft.bands[1], minMinor: 100_000 },
    ]);
    expect(saved.validation.valid).toBe(false);
    expect(saved.validation.issues[0].message).toContain('orders from $100.00 to $999.99');
    expect(snapshot(rules)).toBe(before);
    expect(db.feeRule.update).not.toHaveBeenCalled();
    expect(db.feeRule.create).not.toHaveBeenCalled();
  });

  it('opening a draft again returns the one already open', async () => {
    const { svc } = store();
    const a = await svc.createDraft('admin', 'USD');
    const b = await svc.createDraft('other-admin', 'USD');
    expect(b.id).toBe(a.id);
  });

  it('publishes a reorganisation in one go: update, add, and version 1', async () => {
    const { svc, live, audit, publish } = store();
    const draft = await svc.createDraft('admin', 'USD');
    const [low, high] = draft.bands;
    await svc.saveDraft('admin', draft.id, [
      low,
      { ...high, maxMinor: 99_999 },
      { ...high, key: 'new', sourceId: null, minMinor: 100_000, maxMinor: null, feeMinor: 499 },
    ]);
    const result = await publish('admin', draft.id);
    expect(result).toMatchObject({ version: 1, created: 1, updated: 1, deleted: 0 });
    expect(live('USD').map((r) => [r.minMinor, r.maxMinor, r.feeMinor])).toEqual([
      [0, 9_999, 199],
      [10_000, 99_999, 299],
      [100_000, null, 499],
    ]);
    expect(audit.recordInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'FEE_SCHEDULE_PUBLISHED',
        metadata: expect.objectContaining({ currency: 'USD', version: 1 }),
      }),
    );
    expect(
      audit.afterCommit.mock.calls.filter(([e]) => e.action === 'FEE_SCHEDULE_PUBLISHED'),
    ).toHaveLength(1);
  });

  it('replacing several bands with one soft-deletes the rest', async () => {
    const { svc, live, rules, publish } = store();
    const draft = await svc.createDraft('admin', 'USD');
    await svc.saveDraft('admin', draft.id, [{ ...draft.bands[0], maxMinor: null, feeMinor: 250 }]);
    const r = await publish('admin', draft.id);
    expect(r).toMatchObject({ updated: 1, deleted: 1, created: 0 });
    expect(live('USD')).toHaveLength(1);
    const gone = rules.find((x) => x.id === 'usd-high')!;
    // Deleted by whoever made it live: the approver, not the maker who drafted it.
    expect(gone).toMatchObject({ active: false, deletedByUserId: 'checker-of-admin' });
    expect(gone.deletedAt).toBeInstanceOf(Date);
  });

  it('refuses to publish a draft with errors, and writes nothing', async () => {
    const { svc, rules, publish } = store();
    const draft = await svc.createDraft('admin', 'USD');
    await svc.saveDraft('admin', draft.id, [draft.bands[0]]);
    const before = snapshot(rules);
    await expect(publish('admin', draft.id)).rejects.toMatchObject({
      code: 'FEE_SCHEDULE_INVALID',
      status: 409,
    });
    expect(snapshot(rules)).toBe(before);
  });

  it('refuses a publish when the live schedule changed after the draft was made', async () => {
    const { svc, rules, publish } = store();
    const draft = await svc.createDraft('admin', 'USD');
    // Somebody edits a live band directly in the meantime.
    rules.find((r) => r.id === 'usd-high')!.feeMinor = 350;
    expect((await svc.draft(draft.id)).stale).toBe(true);
    await expect(publish('admin', draft.id)).rejects.toMatchObject({
      code: 'FEE_SCHEDULE_STALE',
      status: 409,
    });
    expect(rules.find((r) => r.id === 'usd-high')!.feeMinor).toBe(350);
  });

  it('two drafts from the same schedule: the first publish wins, the second is refused', async () => {
    const { svc, drafts, live, publish } = store();
    const a = await svc.createDraft('admin-a', 'USD');
    // A second draft made at the same moment, from the same live schedule.
    drafts.push({ ...drafts[0], id: 'd-b', createdByUserId: 'admin-b' });
    await svc.saveDraft('admin-a', a.id, [a.bands[0], { ...a.bands[1], feeMinor: 301 }]);
    await svc.saveDraft('admin-b', 'd-b', [a.bands[0], { ...a.bands[1], feeMinor: 999 }]);
    await publish('admin-a', a.id);
    await expect(publish('admin-b', 'd-b')).rejects.toMatchObject({
      code: 'FEE_SCHEDULE_STALE',
    });
    expect(live('USD')[1].feeMinor).toBe(301);
  });

  it('a published draft cannot be published again, edited, or discarded', async () => {
    const { svc, publish } = store();
    const d = await svc.createDraft('admin', 'USD');
    await svc.saveDraft('admin', d.id, [d.bands[0], { ...d.bands[1], feeMinor: 301 }]);
    await publish('admin', d.id);
    await expect(publish('admin', d.id)).rejects.toMatchObject({ status: 409 });
    await expect(svc.saveDraft('admin', d.id, d.bands)).rejects.toMatchObject({ status: 409 });
    await expect(svc.discardDraft('admin', d.id)).rejects.toMatchObject({ status: 409 });
  });

  it('versions count per currency, and publishing USD leaves INR untouched', async () => {
    const { svc, rules, publish } = store();
    const inrBefore = JSON.stringify(rules.filter((r) => r.currency === 'INR'));
    const first = await svc.createDraft('admin', 'USD');
    await svc.saveDraft('admin', first.id, [first.bands[0], { ...first.bands[1], feeMinor: 301 }]);
    await publish('admin', first.id);
    const second = await svc.createDraft('admin', 'USD');
    await svc.saveDraft('admin', second.id, [
      second.bands[0],
      { ...second.bands[1], feeMinor: 302 },
    ]);
    expect((await publish('admin', second.id)).version).toBe(2);
    expect(JSON.stringify(rules.filter((r) => r.currency === 'INR'))).toBe(inrBefore);
    expect((await svc.overview('USD')).liveVersion).toBe(2);
  });

  it('the live fingerprint a quote carries moves only when a publish lands', async () => {
    const { svc, live, publish } = store();
    const before = scheduleFingerprint(live('USD'));
    const d = await svc.createDraft('admin', 'USD');
    await svc.saveDraft('admin', d.id, [d.bands[0], { ...d.bands[1], feeMinor: 301 }]);
    expect(scheduleFingerprint(live('USD'))).toBe(before);
    await publish('admin', d.id);
    expect(scheduleFingerprint(live('USD'))).not.toBe(before);
  });

  describe('saving a draft is audited', () => {
    const saves = (audit: ReturnType<typeof store>['audit']) =>
      [...audit.record.mock.calls, ...audit.recordInTransaction.mock.calls.map((c) => [c[1]])]
        .map((c) => c[0])
        .filter((e) => e.action === 'FEE_SCHEDULE_DRAFT_SAVED');

    it('writes exactly one entry with actor, draft, currency, base version and the changes', async () => {
      const { svc, audit, rules } = store();
      const before = snapshot(rules);
      const d = await svc.createDraft('admin-1', 'USD');
      const [low, high] = d.bands;
      await svc.saveDraft('admin-2', d.id, [
        { ...high, feeMinor: 349 },
        {
          key: 'k-new',
          sourceId: null,
          ...stripKey(high),
          minMinor: 100_000,
          maxMinor: null,
          feeMinor: 499,
        },
      ]);
      const entries = saves(audit);
      expect(entries).toHaveLength(1);
      const e = entries[0];
      expect(e).toMatchObject({
        actorUserId: 'admin-2',
        entityType: 'FeeScheduleDraft',
        entityId: d.id,
      });
      expect(e.metadata).toMatchObject({
        currency: 'USD',
        baseVersion: 0,
        baseFingerprint: scheduleFingerprint(rules.filter((r) => r.currency === 'USD')),
        bandsBefore: 2,
        bandsAfter: 2,
      });
      expect(typeof e.metadata.savedAt).toBe('string');
      expect(e.metadata.changes.removed).toEqual([
        expect.objectContaining({ key: low.key, minMinor: 0, maxMinor: 9_999, feeMinor: 199 }),
      ]);
      expect(e.metadata.changes.added).toEqual([
        expect.objectContaining({ key: 'k-new', minMinor: 100_000, maxMinor: null, feeMinor: 499 }),
      ]);
      expect(e.metadata.changes.changed).toEqual([
        { key: high.key, sourceId: 'usd-high', fields: { feeMinor: { before: 299, after: 349 } } },
      ]);
      // The live bands are not touched by a save.
      expect(snapshot(rules)).toBe(before);
    });

    it('a second save is compared with the previous save, and carries the published base version', async () => {
      const { svc, audit, publish } = store();
      const first = await svc.createDraft('admin', 'USD');
      await svc.saveDraft('admin', first.id, [
        first.bands[0],
        { ...first.bands[1], feeMinor: 301 },
      ]);
      await publish('admin', first.id);
      const d = await svc.createDraft('admin', 'USD');
      audit.record.mockClear();
      audit.recordInTransaction.mockClear();
      await svc.saveDraft('admin', d.id, [d.bands[0], { ...d.bands[1], feeMinor: 310 }]);
      await svc.saveDraft('admin', d.id, [
        d.bands[0],
        { ...d.bands[1], feeMinor: 320, feeType: 'FLAT' },
      ]);
      const entries = saves(audit);
      expect(entries).toHaveLength(2);
      expect(entries[0].metadata.baseVersion).toBe(1);
      expect(entries[1].metadata.changes.changed).toEqual([
        expect.objectContaining({ fields: { feeMinor: { before: 310, after: 320 } } }),
      ]);
    });

    it('a save that changes nothing writes no entry', async () => {
      const { svc, audit } = store();
      const d = await svc.createDraft('admin', 'USD');
      await svc.saveDraft('admin', d.id, d.bands);
      // Same bands in a different order are the same schedule.
      await svc.saveDraft('admin', d.id, [...d.bands].reverse());
      expect(saves(audit)).toHaveLength(0);
    });

    it('a refused save (closed draft) writes no entry', async () => {
      const { svc, audit } = store();
      const d = await svc.createDraft('admin', 'USD');
      await svc.discardDraft('admin', d.id);
      await expect(
        svc.saveDraft('admin', d.id, [{ ...d.bands[0], feeMinor: 1 }]),
      ).rejects.toMatchObject({ status: 409 });
      expect(saves(audit)).toHaveLength(0);
    });
  });
});

describe('maker-checker', () => {
  const change = async (svc: FeeSchedulesService, maker: string) => {
    const d = await svc.createDraft(maker, 'USD');
    await svc.saveDraft(maker, d.id, [d.bands[0], { ...d.bands[1], feeMinor: 333 }]);
    return d.id;
  };

  it('a submitted draft prices nothing and cannot be edited or discarded', async () => {
    const { svc, rules } = store();
    const id = await change(svc, 'maker');
    const before = snapshot(rules);
    const sent = await svc.submit('maker', id, 'raise the high band');
    expect(sent.status).toBe('PENDING_APPROVAL');
    expect(snapshot(rules)).toBe(before);
    await expect(svc.saveDraft('maker', id, sent.bands)).rejects.toMatchObject({
      status: 409,
      details: { reason: 'PENDING_APPROVAL' },
    });
    await expect(svc.discardDraft('maker', id)).rejects.toMatchObject({ status: 409 });
  });

  it('the submitter cannot approve their own draft, and nothing goes live', async () => {
    const { svc, rules, audit } = store();
    const id = await change(svc, 'superadmin');
    await svc.submit('superadmin', id);
    const before = snapshot(rules);
    await expect(svc.approve('superadmin', id)).rejects.toMatchObject({
      status: 403,
      details: { reason: 'NOT_INDEPENDENT' },
    });
    expect(snapshot(rules)).toBe(before);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'FEE_SCHEDULE_APPROVAL_REFUSED',
        metadata: expect.objectContaining({ reason: 'SUBMITTER' }),
      }),
    );
  });

  it('anybody who saved the draft is a maker too, even if somebody else submitted it', async () => {
    const { svc } = store();
    const id = await change(svc, 'alice');
    const d = await svc.draft(id);
    await svc.saveDraft('bob', id, [d.bands[0], { ...d.bands[1], feeMinor: 334 }]);
    await svc.submit('carol', id);
    for (const who of ['alice', 'bob', 'carol']) {
      await expect(svc.approve(who, id)).rejects.toMatchObject({ status: 403 });
      await expect(svc.reject(who, id, 'not like this')).rejects.toMatchObject({ status: 403 });
    }
    const viewer = (await svc.draft(id, 'bob')).viewer;
    expect(viewer).toEqual({
      mayDecide: false,
      independenceBlock: 'CONTRIBUTOR',
      maySelfApprove: false,
    });
    expect((await svc.draft(id, 'dave')).viewer).toEqual({
      mayDecide: true,
      independenceBlock: null,
      maySelfApprove: false,
    });
    const r = await svc.approve('dave', id, 'checked against the pricing memo');
    expect(r.version).toBe(1);
  });

  it('approval publishes, records the checker, and writes an append-only decision', async () => {
    const { svc, live, decisions, audit } = store();
    const id = await change(svc, 'maker');
    await svc.submit('maker', id);
    await svc.approve('checker', id, 'ok');
    expect(live('USD')[1].feeMinor).toBe(333);
    const d = await svc.draft(id);
    expect(d.status).toBe('PUBLISHED');
    expect(d.effective.mode).toBe('PUBLISHED');
    expect(decisions.map((x) => x.action)).toEqual(['SUBMITTED', 'APPROVED']);
    expect(decisions[1]).toMatchObject({ actorUserId: 'checker', version: 1, note: 'ok' });
    const actions = audit.recordInTransaction.mock.calls.map((c) => c[1].action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'FEE_SCHEDULE_SUBMITTED',
        'FEE_SCHEDULE_APPROVED',
        'FEE_SCHEDULE_PUBLISHED',
      ]),
    );
  });

  it('a rejection needs a reason, reopens the draft for its maker, and changes nothing live', async () => {
    const { svc, rules } = store();
    const id = await change(svc, 'maker');
    await svc.submit('maker', id);
    const before = snapshot(rules);
    await expect(svc.reject('checker', id, '')).rejects.toMatchObject({ status: 400 });
    const back = await svc.reject('checker', id, 'the high band is too steep');
    expect(back.status).toBe('OPEN');
    expect(back.lastRejectionNote).toBe('the high band is too steep');
    expect(snapshot(rules)).toBe(before);
    // Reopened: the maker can edit and submit again, and the checker can then approve.
    await svc.saveDraft('maker', id, [back.bands[0], { ...back.bands[1], feeMinor: 320 }]);
    await svc.submit('maker', id);
    expect((await svc.approve('checker', id)).version).toBe(1);
  });

  it('only a maker can withdraw, and withdrawing reopens the draft', async () => {
    const { svc } = store();
    const id = await change(svc, 'maker');
    await svc.submit('maker', id);
    await expect(svc.withdraw('stranger', id)).rejects.toMatchObject({ status: 403 });
    expect((await svc.withdraw('maker', id)).status).toBe('OPEN');
    await expect(svc.approve('checker', id)).rejects.toMatchObject({
      details: { reason: 'NOT_PENDING' },
    });
  });

  it('a draft identical to the live schedule cannot be submitted', async () => {
    const { svc } = store();
    const d = await svc.createDraft('maker', 'USD');
    await expect(svc.submit('maker', d.id)).rejects.toMatchObject({
      details: { reason: 'NO_CHANGES' },
    });
  });

  it('the old one-person publish is refused with a reason', async () => {
    const { svc, rules } = store();
    const id = await change(svc, 'maker');
    const before = snapshot(rules);
    await expect(svc.publish('maker', id)).rejects.toMatchObject({
      code: 'FEE_SCHEDULE_APPROVAL_REQUIRED',
      status: 409,
    });
    expect(snapshot(rules)).toBe(before);
  });

  it('a pending draft that went stale cannot be approved', async () => {
    const { svc, rules } = store();
    const id = await change(svc, 'maker');
    await svc.submit('maker', id);
    rules.find((r) => r.id === 'usd-low')!.feeMinor = 150;
    await expect(svc.approve('checker', id)).rejects.toMatchObject({ code: 'FEE_SCHEDULE_STALE' });
  });

  describe('emergency rollback', () => {
    it('restores an earlier version as a new emergency version, alone, with a reason', async () => {
      const { svc, live, decisions, publish } = store();
      const v1 = await change(svc, 'maker');
      await publish('maker', v1);
      const second = await svc.createDraft('maker', 'USD');
      await svc.saveDraft('maker', second.id, [
        second.bands[0],
        { ...second.bands[1], feeMinor: 9_999 },
      ]);
      await publish('maker', second.id);
      expect(live('USD')[1].feeMinor).toBe(9_999);

      await expect(svc.emergencyRollback('oncall', 'USD', 1, 'too short')).rejects.toMatchObject({
        status: 400,
      });
      const r = await svc.emergencyRollback(
        'oncall',
        'USD',
        1,
        'Version 2 charges 99.99 per order by mistake',
      );
      expect(r).toMatchObject({ version: 3, restoredVersion: 1 });
      expect(live('USD')[1].feeMinor).toBe(333);
      const made = await svc.draft(r.id);
      expect(made).toMatchObject({ status: 'PUBLISHED', emergency: true, rollbackOfVersion: 1 });
      expect(decisions.at(-1)).toMatchObject({
        action: 'EMERGENCY_ROLLBACK',
        actorUserId: 'oncall',
      });
    });

    it('refuses the live version, a later one, or one that does not exist', async () => {
      const { svc, rules, publish } = store();
      const v1 = await change(svc, 'maker');
      await publish('maker', v1);
      const before = snapshot(rules);
      for (const v of [1, 2, 7]) {
        await expect(
          svc.emergencyRollback('oncall', 'USD', v, 'a long enough reason for the test'),
        ).rejects.toMatchObject({ details: { reason: 'NOT_AN_EARLIER_VERSION' } });
      }
      expect(snapshot(rules)).toBe(before);
    });
  });
});

function stripKey(b: ScheduleBand) {
  const { key: _k, sourceId: _s, ...rest } = b;
  return rest;
}
