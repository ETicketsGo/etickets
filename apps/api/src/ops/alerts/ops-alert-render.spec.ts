import { Logger } from '@nestjs/common';
import {
  OpsAlertService,
  redactForOps,
  type OpsAlert,
  type OpsAlertKind,
} from './ops-alert.service';
import {
  alertTimeLine,
  environmentName,
  incidentReference,
  OPS_ALERT_COPY,
  renderOpsAlert,
  renderOpsAlertLog,
  type StaffPerson,
} from './ops-alert-render';
import {
  adminAccessChangedAlert,
  adminMfaLockoutAlert,
  confirmationFailedAlert,
  discrepancyOpenedAlert,
  refreshTokenReuseAlert,
} from './ops-alert-messages';
import { securityAlertForAudit } from './security-audit-alerts';

/** The subject without its incident reference (" - OPS-7K3Q2M"), which a hash makes vary. */
const stripRef = (subject: string) => subject.replace(/ - OPS-[0-9A-Z]{6}$/, '');

/**
 * The alert email as a person reads it (owner review, 2026-12-08): a title instead of a code,
 * severity and whether to act, the staff involved by name, the time in every zone, and the
 * codes and ids set apart for whoever investigates. No email is sent anywhere in this file.
 */

const AT = '2026-12-08T14:05:00.000Z';

const asha: StaffPerson = {
  name: 'Asha Rao',
  email: 'asha@eticketsgo.test',
  superAdmin: false,
  staff: true,
  suspended: false,
  duties: ['REFUND_REVIEW', 'BOOKING_READ'],
};
const owner: StaffPerson = {
  name: 'Srini Owner',
  email: 'owner@eticketsgo.test',
  superAdmin: true,
  staff: true,
  suspended: false,
  duties: [],
};

function render(alert: OpsAlert, people: Parameters<typeof renderOpsAlert>[0]['people'] = null) {
  return renderOpsAlert({
    alert,
    count: 1,
    at: AT,
    appEnv: 'PRODUCTION',
    people,
    consoleUrl: 'https://admin.eticketsgo.com/admin/staff',
    redact: redactForOps,
  });
}

const granted = () =>
  securityAlertForAudit({
    actorUserId: 'owner_1',
    action: 'ADMIN_ROLE_GRANTED',
    entityType: 'User',
    entityId: 'staff_1',
    metadata: { email: 'asha@eticketsgo.test', note: 'Covering refunds over the holidays' },
  }) as OpsAlert;

describe('Staff Access Granted', () => {
  const out = render(granted(), { subject: asha, actor: owner });

  it('has the subject and title the owner asked for', () => {
    expect(stripRef(out.subject)).toBe('[ETicketsGo PRODUCTION] Staff Access Granted');
    expect(out.body.split('\n')[0]).toBe('Staff Access Granted');
    expect(out.html).toContain('Staff Access Granted');
    expect(out.html).toContain('Security alert - Production');
  });

  it('names the staff member, their role and duties in words, who granted it, and why', () => {
    for (const line of [
      '- Staff member: Asha Rao',
      '- Staff email: asha@eticketsgo.test',
      '- Role now: Staff',
      '- Duties now: See bookings, Review refunds',
      '- Changed by: Srini Owner (owner@eticketsgo.test)',
      '- Reason given: Yes. Read it in the audit log (sign-in required).',
      '- Environment: Production',
    ])
      expect(out.body).toContain(line);
  });

  it('says how serious it is and when to act, in words', () => {
    expect(out.body).toContain('High severity. Action required only if this was not expected.');
    expect(out.body).toContain('If you or a colleague made this change on purpose');
    expect(out.body).toContain('If nobody expected it');
  });

  it('gives the time with every zone named', () => {
    expect(out.body).toContain(
      '- Date and time: 8 Dec 2026 14:05 UTC - 19:35 IST India - 09:05 EST / 06:05 PST USA',
    );
  });

  it('keeps the codes and ids in the technical reference, never as the headline', () => {
    const technical = out.body.slice(out.body.indexOf('Technical reference'));
    expect(technical).toContain('- Alert type: ADMIN_ACCESS_CHANGED');
    expect(technical).toContain('- Audit action: ADMIN_ROLE_GRANTED');
    expect(technical).toContain('- Account: staff_1');
    expect(technical).toContain('- Changed by: owner_1');
    expect(out.body.slice(0, out.body.indexOf('Technical reference'))).not.toMatch(
      /ADMIN_ACCESS_CHANGED|ADMIN_ROLE_GRANTED|staff_1|owner_1/,
    );
  });

  it('links to staff management through the trusted console URL', () => {
    expect(out.body).toContain('Open staff management: https://admin.eticketsgo.com/admin/staff');
    expect(out.html).toContain('href="https://admin.eticketsgo.com/admin/staff"');
  });
});

describe('every staff-access change has its own title', () => {
  it.each([
    ['ADMIN_ROLE_GRANTED', 'Staff Access Granted'],
    ['ADMIN_ROLE_REVOKED', 'Staff Access Removed'],
    ['ADMIN_PERMISSIONS_CHANGED', 'Staff Duties Changed'],
    ['USER_SUSPENDED', 'Staff Account Suspended'],
    ['USER_REINSTATED', 'Staff Account Reinstated'],
  ])('%s -> %s', (action, title) => {
    const alert = adminAccessChangedAlert({ action, actorUserId: 'a', targetUserId: 'b' });
    expect(stripRef(render(alert).subject)).toBe(`[ETicketsGo PRODUCTION] ${title}`);
  });

  it('shows the duties added and removed by name', () => {
    const alert = adminAccessChangedAlert({
      action: 'ADMIN_PERMISSIONS_CHANGED',
      actorUserId: 'owner_1',
      targetUserId: 'staff_1',
      added: ['REFUND_APPROVE'],
      removed: ['REFUND_REVIEW'],
    });
    const { body } = render(alert, { subject: asha, actor: owner });
    expect(body).toContain('- Duties added: Approve refunds');
    expect(body).toContain('- Duties removed: Review refunds');
  });

  it('says the platform made the first administrator, not a person', () => {
    const alert = securityAlertForAudit({
      action: 'ADMIN_ROLE_GRANTED',
      entityType: 'User',
      entityId: 'first_1',
      metadata: { reason: 'first-admin bootstrap', email: 'owner@eticketsgo.test' },
    }) as OpsAlert;
    expect(render(alert, { subject: owner, actor: null }).body).toContain(
      '- Changed by: The platform itself (first administrator setup)',
    );
  });
});

describe('what an alert may not show', () => {
  it('without the lookup it names nobody and points at the references', () => {
    const { body, html } = render(granted(), null);
    expect(body).toContain('- Staff member: See the account reference below');
    expect(`${body}${html}`).not.toMatch(/@eticketsgo\.test/);
  });

  it('never carries the text of a typed reason, only that one exists', () => {
    const alert = securityAlertForAudit({
      actorUserId: 'owner_1',
      action: 'ADMIN_PERMISSIONS_CHANGED',
      entityType: 'User',
      entityId: 'staff_1',
      metadata: {
        before: [],
        after: ['BOOKING_READ'],
        note: 'asked by Ada Customer, ada@example.com, card 4111 1111 1111 1111, pw hunter2',
      },
    }) as OpsAlert;
    // Listeners and the Sentry bridge get the alert object itself: the text is not in it.
    expect(JSON.stringify(alert)).not.toMatch(/Ada|ada@|4111|hunter2|asked by/);
    const { subject, body, html } = render(alert, { subject: asha, actor: owner });
    expect(`${subject}${body}${html}`).not.toMatch(/Ada Customer|ada@|4111|hunter2|asked by/);
    expect(body).toContain('- Reason given: Yes. Read it in the audit log (sign-in required).');
  });

  it('escapes a name that carries markup', () => {
    const { html } = render(granted(), {
      subject: { ...asha, name: '<img src=x onerror=alert(1)> & Co' },
      actor: owner,
    });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; Co');
  });

  it('drops a console link that is not http(s)', () => {
    const out = renderOpsAlert({
      alert: granted(),
      count: 1,
      at: AT,
      appEnv: 'QA',
      people: null,
      consoleUrl: 'javascript:alert(1)',
      redact: redactForOps,
    });
    expect(out.html).not.toContain('javascript:');
  });
});

describe('every alert kind', () => {
  const kinds = Object.keys(OPS_ALERT_COPY) as OpsAlertKind[];

  it.each(kinds)('%s renders a human title, a severity and a text fallback', (kind) => {
    const out = render({
      kind,
      key: 'k',
      summary: 'Something happened',
      facts: { bookingId: 'b_1', amountMinor: 500, state: 'X' },
      where: 'Look here.',
    });
    expect(out.subject).toMatch(/^\[ETicketsGo PRODUCTION\] [A-Z][A-Za-z -]+/);
    expect(out.subject).not.toContain(kind);
    expect(out.body).toMatch(/(Critical|High|Medium|Information) severity\. /);
    expect(out.body).toContain('- Booking id: b_1');
    expect(out.html).toContain('<!doctype html>');
    expect(OPS_ALERT_COPY[kind].consolePath).toMatch(/^\/admin\/[a-z-]+$/);
  });
});

describe('money and guidance', () => {
  it('shows an amount as money in that currency grouping, raw figures in the reference', () => {
    const inr = render({
      kind: 'CAPTURE_NOT_APPLIED',
      key: 'k',
      summary: 's',
      facts: { amountMinor: 12345678, currency: 'INR' },
      where: 'w',
    }).body;
    expect(inr).toContain('- Amount: ₹1,23,456.78');
    // The raw figure stays in the reference. Eight digits read as a phone number to redactForOps
    // (an old, deliberate over-match), which is why the formatted amount above matters.
    expect(inr.slice(inr.indexOf('Technical reference'))).toContain('- Amount minor: [redacted]');
    const usd = render({
      kind: 'CAPTURE_NOT_APPLIED',
      key: 'k',
      summary: 's',
      facts: { amountMinor: 450000, currency: 'usd' },
      where: 'w',
    }).body;
    expect(usd).toContain('- Amount: $4,500.00');
  });

  it('never cuts our own guidance short, and still strips an address from it', () => {
    const long = `${'Read the audit log. '.repeat(30)}Then tell ops@example.com.`;
    const { body } = render({
      kind: 'NOTIFICATION_FAILED',
      key: 'k',
      summary: 's',
      facts: {},
      where: long,
    });
    expect(body).toContain('Then tell [redacted email]');
    expect(body).not.toContain('...');
  });
});

describe('time and environment words', () => {
  it('names the next day where a zone has already reached it', () => {
    expect(alertTimeLine('2026-12-08T20:00:00.000Z')).toBe(
      '8 Dec 2026 20:00 UTC - 01:30 IST (9 Dec) India - 15:00 EST / 12:00 PST USA',
    );
  });

  it('says US summer time as summer time', () => {
    expect(alertTimeLine('2026-07-01T12:00:00.000Z')).toContain('08:00 EDT / 05:00 PDT USA');
  });

  it('reads APP_ENV the way a person says it', () => {
    expect(environmentName('PRODUCTION')).toBe('Production');
    expect(environmentName('qa')).toBe('QA');
    expect(environmentName('LOCAL')).toBe('Local');
    expect(environmentName('SANDBOX-2')).toBe('SANDBOX-2');
  });
});

describe('OpsAlertService names staff, and only staff', () => {
  type Row = {
    fullName: string;
    email: string;
    roles: string[];
    status: string;
    adminGrants: { permission: string }[];
  };

  function make(users: Record<string, Row | Row[]>, opts: { failLookup?: boolean } = {}) {
    const sent: { subject: string; body: string; html: string }[] = [];
    const calls: string[] = [];
    const reads = new Map<string, number>();
    const prisma = {
      user: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
          calls.push(where.id);
          if (opts.failLookup) throw new Error('db down for ada@example.com');
          const entry = users[where.id];
          if (!Array.isArray(entry)) return entry ?? null;
          const n = reads.get(where.id) ?? 0;
          reads.set(where.id, n + 1);
          return entry[Math.min(n, entry.length - 1)];
        }),
      },
    };
    const service = new OpsAlertService(
      {
        get: (k: string) => ({ OPS_ALERT_EMAILS: 'ops@eticketsgo.test', APP_ENV: 'PRODUCTION' })[k],
      } as never,
      {
        name: 'ses',
        send: jest.fn(async (m: { subject: string; body: string; html: string }) => {
          sent.push(m);
          return {};
        }),
      } as never,
      undefined,
      () => Date.parse(AT),
      prisma as never,
    );
    (service as unknown as { settle: () => Promise<void> }).settle = async () => undefined;
    return { service, sent, calls };
  }

  const staffRow = (over: Partial<Row> = {}): Row => ({
    fullName: 'Asha Rao',
    email: 'asha@eticketsgo.test',
    roles: ['CUSTOMER', 'ADMIN'],
    status: 'ACTIVE',
    adminGrants: [{ permission: 'REFUND_REVIEW' }],
    ...over,
  });

  let logged: string[];
  beforeEach(() => {
    logged = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => {
      logged.push(String(m));
    });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('mails the names, and keeps them out of the log line', async () => {
    const { service, sent } = make({
      staff_1: staffRow(),
      owner_1: staffRow({
        fullName: 'Srini Owner',
        email: 'owner@eticketsgo.test',
        roles: ['SUPER_ADMIN'],
      }),
    });
    await service.notify(granted());
    expect(sent[0].body).toContain('- Staff member: Asha Rao');
    expect(sent[0].body).toContain('- Changed by: Srini Owner (owner@eticketsgo.test)');
    expect(sent[0].html).toContain('Asha Rao');
    expect(logged.join('[ETicketsGo PRODUCTION]')).toContain('Staff Access Granted');
    expect(logged.join('[ETicketsGo PRODUCTION]')).not.toMatch(/Asha Rao|@eticketsgo\.test/);
  });

  it('says a reason exists, never its text, in the email or the log, names found or not', async () => {
    for (const found of [true, false]) {
      logged = [];
      const { service, sent } = make(
        found ? { staff_1: staffRow(), owner_1: staffRow({ roles: ['SUPER_ADMIN'] }) } : {},
      );
      await service.notify(granted());
      expect(sent[0].body).toContain('- Reason given: Yes. Read it in the audit log');
      expect(`${sent[0].body}${sent[0].html}`).not.toMatch(/Covering refunds/);
      expect(logged.join(' ')).toContain('Staff Access Granted');
      expect(logged.join(' ')).toContain('"reasonRecorded":true');
      expect(logged.join(' ')).not.toMatch(/Covering refunds|Asha Rao|@eticketsgo\.test/);
    }
  });

  it('reads again for the duties granted in the same step', async () => {
    const { service, sent } = make({
      staff_1: [
        staffRow({ adminGrants: [] }),
        staffRow({ adminGrants: [{ permission: 'BOOKING_READ' }] }),
      ],
      owner_1: staffRow({ roles: ['SUPER_ADMIN'] }),
    });
    await service.notify(granted());
    expect(sent[0].body).toContain('- Duties now: See bookings');
  });

  it('does not name an actor who is not staff', async () => {
    const { service, sent } = make({
      staff_1: staffRow(),
      cust_1: staffRow({
        fullName: 'Ada Customer',
        email: 'ada@example.com',
        roles: ['CUSTOMER'],
        adminGrants: [],
      }),
    });
    await service.notify(
      adminAccessChangedAlert({
        action: 'ADMIN_ROLE_REVOKED',
        actorUserId: 'cust_1',
        targetUserId: 'staff_1',
      }),
    );
    expect(sent[0].body).not.toMatch(/Ada Customer|ada@example\.com/);
    expect(sent[0].body).toContain('- Changed by: See the actor reference below');
  });

  it('never looks anybody up for a customer session alert', async () => {
    const { service, sent, calls } = make({ cust_1: staffRow({ roles: ['CUSTOMER'] }) });
    await service.notify(refreshTokenReuseAlert({ userId: 'cust_1' }));
    expect(calls).toEqual([]);
    expect(stripRef(sent[0].subject)).toBe('[ETicketsGo PRODUCTION] Possible Stolen Session');
  });

  it('names the locked staff account in an MFA lockout', async () => {
    const { service, sent } = make({ staff_1: staffRow() });
    await service.notify(adminMfaLockoutAlert({ userId: 'staff_1', minutes: 15 }));
    expect(stripRef(sent[0].subject)).toBe('[ETicketsGo PRODUCTION] Staff Account Locked');
    expect(sent[0].body).toContain('- Staff member: Asha Rao');
    expect(sent[0].body).toContain('- Locked minutes: 15');
  });

  it('still sends, with ids only, when the lookup fails', async () => {
    const { service, sent } = make({}, { failLookup: true });
    const result = await service.notify(granted());
    expect(result.delivered).toBe(1);
    expect(sent[0].body).toContain('- Staff member: See the account reference below');
    expect(sent[0].body).toContain('- Account: staff_1');
  });
});

describe('incident reference', () => {
  const booking = (id: string) =>
    confirmationFailedAlert({ bookingId: id, providerRef: 'cs_1', amountMinor: 4500, error: 'E' });

  it('is the same for repeats of one incident and different for another, and names no id', () => {
    const a = incidentReference('PRODUCTION', booking('bkg_9f2'));
    expect(a).toMatch(/^OPS-[0-9A-HJKMNP-TV-Z]{6}$/);
    expect(incidentReference('PRODUCTION', booking('bkg_9f2'))).toBe(a);
    expect(incidentReference('PRODUCTION', booking('bkg_other'))).not.toBe(a);
    expect(incidentReference('QA', booking('bkg_9f2'))).not.toBe(a);
    expect(a).not.toMatch(/9F2|bkg/i);
  });

  it('is new for every staff access change, even an identical one', () => {
    const change = () =>
      adminAccessChangedAlert({
        action: 'ADMIN_ROLE_GRANTED',
        actorUserId: 'o',
        targetUserId: 's',
      });
    expect(incidentReference('PRODUCTION', change())).not.toBe(
      incidentReference('PRODUCTION', change()),
    );
  });

  it('goes in the subject after the unchanged prefix, and in the body', () => {
    const out = renderOpsAlert({
      alert: booking('bkg_9f2'),
      count: 1,
      at: AT,
      appEnv: 'PRODUCTION',
      people: null,
      consoleUrl: null,
      redact: redactForOps,
    });
    const ref = incidentReference('PRODUCTION', booking('bkg_9f2'));
    expect(out.subject).toBe(`[ETicketsGo PRODUCTION] Paid Booking Not Confirmed - ${ref}`);
    expect(out.subject).not.toMatch(/bkg_/);
    expect(out.body).toContain(`- Incident reference: ${ref}`);
  });
});

describe('the log line', () => {
  it('is structured and allowlisted: ids and codes in, prose, addresses and names out', () => {
    const alert = discrepancyOpenedAlert({
      discrepancyId: 'disc_1',
      type: 'AMOUNT_MISMATCH',
      provider: 'razorpay',
      entityRef: 'bkg_9f2',
      amountMinor: 4500,
      currency: 'INR',
      env: 'live',
      detail: 'Customer Ada Lovelace (ada@example.com) paid 4500 twice',
    });
    alert.facts.providerRef = 'ada@example.com';
    const line = renderOpsAlertLog({
      alert,
      count: 2,
      at: AT,
      appEnv: 'PRODUCTION',
      ref: 'OPS-ABC123',
    });
    const json = JSON.parse(line.slice(line.indexOf('| ') + 2));
    expect(json).toMatchObject({
      event: 'ops_alert',
      kind: 'FINANCE_DISCREPANCY_OPENED',
      ref: 'OPS-ABC123',
      env: 'PRODUCTION',
      count: 2,
    });
    expect(json.facts.discrepancyId).toBe('disc_1');
    expect(json.facts.entityRef).toBe('bkg_9f2');
    expect(line).not.toMatch(/Ada|ada@|paid 4500 twice/);
    expect(json.factsOmitted).toBeGreaterThanOrEqual(2);
  });

  it('a fact key nobody listed is left out by default', () => {
    const alert = confirmationFailedAlert({
      bookingId: 'b1',
      providerRef: 'cs_1',
      amountMinor: 1,
      error: 'E',
    });
    alert.facts.someNewFact = 'abc';
    const line = renderOpsAlertLog({ alert, count: 1, at: AT, appEnv: 'QA', ref: 'OPS-ABC123' });
    expect(line).not.toContain('someNewFact');
  });

  it('a staff access change logs codes and ids, and only whether a reason was typed', () => {
    const alert = securityAlertForAudit({
      actorUserId: 'owner_1',
      action: 'ADMIN_PERMISSIONS_CHANGED',
      entityType: 'User',
      entityId: 'staff_1',
      metadata: { before: [], after: ['REFUND_REVIEW'], note: 'for Ravi 9876543210' },
    }) as OpsAlert;
    const line = renderOpsAlertLog({ alert, count: 1, at: AT, appEnv: 'QA', ref: 'OPS-ABC123' });
    expect(line).toContain('"added":["REFUND_REVIEW"]');
    expect(line).toContain('"reasonRecorded":true');
    expect(line).not.toMatch(/Ravi|9876543210/);
  });
});
