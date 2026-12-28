import * as bcrypt from 'bcryptjs';
import { PhoneOtpService } from './phone-otp.service';
import { normalisePhone, normaliseGuestMobile, maskPhone } from './phone';
import { withTransactions } from './test-support/otp-sms-memory-store';

/**
 * Signing in with a six-digit code.
 *
 * ── WHY THESE TESTS ARE ALMOST ALL ABOUT REFUSAL ───────────────────────────────────
 * The happy path is four lines. What makes an OTP safe or unsafe is everything it declines
 * to do: how many guesses it tolerates, what it says to somebody probing for accounts,
 * whether a code outlives its use, and whether the code is readable by anyone who reaches
 * the database. A six-digit secret has a million values, which is a large number to a person
 * and a small one to a script.
 */
function setup(
  over: {
    existingUser?: unknown;
    recentSends?: number;
    otpRow?: unknown;
    template?: string;
  } = {},
) {
  const created: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const sent: { body: string; payload: Record<string, unknown> }[] = [];

  /*
    The code's row as the database holds it. A read returns a SNAPSHOT, and each write is applied
    to the live row one at a time, honouring its conditions — which is what makes a race between
    verifications observable here at all. A mock that answered every read from one unchanging
    fixture could never show the guess limit being overrun, so it could never show it holding.
  */
  const row = over.otpRow ? { ...(over.otpRow as Record<string, unknown>) } : null;
  type Write = { where: Record<string, unknown>; data: Record<string, unknown> };
  const apply = (data: Record<string, unknown>) => {
    const increment = (data.attempts as { increment?: number } | undefined)?.increment;
    if (row && increment) row.attempts = (row.attempts as number) + increment;
    if (row && data.consumedAt) row.consumedAt = data.consumedAt;
  };

  const prisma = withTransactions({
    phoneOtp: {
      count: jest.fn().mockResolvedValue(over.recentSends ?? 0),
      updateMany: jest.fn(async (args: Write) => {
        updates.push(args);
        const { where } = args;
        // Only a write aimed at this row by id can touch it; the per-number sweep in
        // `requestCode` has no row to match in these tests.
        if (!row || where.id !== row.id) return { count: 0 };
        if (where.consumedAt === null && row.consumedAt != null) return { count: 0 };
        const lt = (where.attempts as { lt?: number } | undefined)?.lt;
        if (lt !== undefined && !((row.attempts as number) < lt)) return { count: 0 };
        apply(args.data);
        return { count: 1 };
      }),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: 'otp-1', ...data };
      }),
      findFirst: jest.fn(async (_args: { where: Record<string, unknown> }) =>
        row && row.consumedAt == null ? { ...row } : null,
      ),
      update: jest.fn(async (args: Write) => {
        updates.push(args);
        apply(args.data);
        return {};
      }),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(over.existingUser ?? null),
      update: jest.fn().mockResolvedValue({}),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'user-new',
        ...data,
      })),
    },
  });
  const sms = {
    deliver: jest.fn(async (msg: { body: string; payload: Record<string, unknown> }) => {
      sent.push(msg);
      // A REAL provider accepted it. These tests are about hashing, normalisation, templates
      // and what reaches the log - not about log mode, which has its own suite and for which
      // a successful-looking outcome is exactly the bug.
      return { provider: 'twilio' };
    }),
  };
  const config = {
    get: (key: string) =>
      key === 'APP_ENV'
        ? 'PRODUCTION'
        : key === 'OTP_SMS_TEMPLATE'
          ? (over.template ?? undefined)
          : undefined,
  };
  const service = new PhoneOtpService(prisma as never, sms as never, config as never);
  return { service, prisma, sms, sent, created, updates, row };
}

describe('normalisePhone', () => {
  /*
    One person, one row. Every spelling below is the same phone; stored as typed they are
    four accounts, none of which has the customer's tickets in it — and a `@unique` column
    enforces nothing, because the duplicates are not equal.
  */
  it('folds every way a person types one Indian number into one value', () => {
    for (const typed of [
      '+91 90000 12345',
      '+919000012345',
      '0091-9000012345',
      // The trunk zero somebody keeps when writing the number out in full.
      '+91 090000 12345',
      ' +91 90000-12345 ',
    ]) {
      expect(normalisePhone(typed)).toBe('+919000012345');
    }
  });

  it('takes an international number at its word', () => {
    expect(normalisePhone('+1 415 555 0132')).toBe('+14155550132');
    expect(normalisePhone('+44 20 7946 0958')).toBe('+442079460958');
  });

  it('refuses a bare national number instead of guessing a country', () => {
    /*
      The bug this replaces: a bare ten-digit number was assumed to be Indian, and ten digits
      is also the national length in the United States and Canada. A San Francisco number
      became +91 4155550132 — a real number belonging to somebody in India, who received a
      stranger's sign-in code. Both of these must be refused, not guessed at.
    */
    expect(() => normalisePhone('4155550132')).toThrow(/country code/i);
    expect(() => normalisePhone('9000012345')).toThrow(/country code/i);
    expect(() => normalisePhone('09000012345')).toThrow(/country code/i);
  });

  it('refuses something that cannot be a phone number', () => {
    // Written with a `+`, so these test the E.164 length bounds rather than the country rule.
    expect(() => normalisePhone('')).toThrow(/mobile number/i);
    expect(() => normalisePhone('+12345')).toThrow(/mobile number/i);
    expect(() => normalisePhone(`+${'1'.repeat(20)}`)).toThrow(/mobile number/i);
  });

  it('masks to the last four, for telling somebody where a code went', () => {
    expect(maskPhone('+919000012345')).toMatch(/2345$/);
    expect(maskPhone('+919000012345')).not.toContain('9704464');
  });
});

describe('PhoneOtpService.requestCode', () => {
  it('stores the code HASHED, never in the clear', async () => {
    /*
      The single most important property here. Six digits in a plaintext column turns one
      database read — a backup, a log drain, an over-broad query — into every live sign-in on
      the platform, and nobody can rotate a code they never knew existed.
    */
    const { service, created, sent } = setup();
    await service.requestCode('+919000012345');

    const row = created[0];
    const codeInMessage = /(\d{6})/.exec(sent[0].body)![1];
    expect(row.codeHash).not.toContain(codeInMessage);
    expect(await bcrypt.compare(codeInMessage, row.codeHash as string)).toBe(true);
  });

  it('sends to the normalised number, so one person gets one code', async () => {
    const { service, sent } = setup();
    await service.requestCode('+91 090000 12345');
    expect(sent[0].payload.phone).toBe('+919000012345');
  });

  it('kills any outstanding code when a new one is asked for', async () => {
    // Two live codes double an attacker's odds and help nobody who simply pressed the
    // button twice.
    const { service, prisma } = setup();
    await service.requestCode('+919000012345');
    expect(prisma.phoneOtp.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { consumedAt: expect.any(Date) } }),
    );
  });

  it('refuses to keep sending to one number, so nobody can be SMS-bombed', async () => {
    // The edge throttle counts requests from one CALLER. This counts messages to one
    // RECIPIENT, which is the unit that matters when the cost is somebody else's.
    const { service } = setup({ recentSends: 5 });
    await expect(service.requestCode('+919000012345')).rejects.toThrow(/too many/i);
  });

  it('renders the body from a CONFIGURED template, so India can be made compliant', async () => {
    /*
      TRAI requires the text of every SMS to match a template registered on a DLT portal, and
      an operator drops anything that differs from the approved wording. A body hardcoded here
      would mean every compliance correction is a code change and a deploy.
    */
    const { service, sent } = setup({
      template: 'Your ETicketsGo code is {code}. Valid {minutes} min. Do not share.',
    });
    await service.requestCode('+919000012345');
    expect(sent[0].body).toMatch(/^Your ETicketsGo code is \d{6}\. Valid 5 min\. Do not share\.$/);
  });

  it('falls back to a readable default when no template is configured', async () => {
    const { service, sent } = setup();
    await service.requestCode('+919000012345');
    expect(sent[0].body).toMatch(/\d{6}/);
    expect(sent[0].body).toMatch(/do not share/i);
  });

  it('never returns the code to the caller', async () => {
    const { service } = setup();
    const result = await service.requestCode('+919000012345');
    expect(JSON.stringify(result)).not.toMatch(/\d{6}/);
  });

  it('does NOT write the code through the notification service', async () => {
    /*
      `NotificationService.send()` persists a Notification row carrying the payload, which
      would put a live credential in a queryable table and in anything that ships it onward.
      The constructor takes the SMS channel directly for exactly this reason, and this test
      is what stops somebody "tidying" it back.
    */
    const { service, sms } = setup();
    await service.requestCode('+919000012345');
    expect(sms.deliver).toHaveBeenCalledTimes(1);
  });
});

describe('PhoneOtpService.verifyCode', () => {
  const liveOtp = async (code: string, over: Record<string, unknown> = {}) => ({
    id: 'otp-1',
    phone: '+919000012345',
    codeHash: await bcrypt.hash(code, 10),
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    attempts: 0,
    ...over,
  });

  it('signs an existing customer into THEIR account', async () => {
    const { service } = setup({
      otpRow: await liveOtp('123456'),
      existingUser: { id: 'user-1' },
    });
    const result = await service.verifyCode('+919000012345', '123456');
    expect(result).toEqual({ id: 'user-1', isNewAccount: false });
  });

  it('creates a password-less account when the number is new', async () => {
    /*
      No password and no real email, because the person supplied neither. The placeholder
      hash is the same trick the invite flow uses: an account that cannot be signed into with
      a password at all, only with a code, until somebody sets one.
    */
    const { service, prisma } = setup({ otpRow: await liveOtp('123456') });
    const result = await service.verifyCode('+919000012345', '123456');

    expect(result.isNewAccount).toBe(true);
    const created = prisma.user.create.mock.calls[0][0].data;
    expect(created.phone).toBe('+919000012345');
    expect(created.passwordHash).toMatch(/^phone-only\$/);
    expect(created.phoneVerifiedAt).toBeInstanceOf(Date);
  });

  it('spends the code, so it cannot be replayed', async () => {
    const { service, updates } = setup({
      otpRow: await liveOtp('123456'),
      existingUser: { id: 'user-1' },
    });
    await service.verifyCode('+919000012345', '123456');
    expect(updates.some((u) => (u.data as Record<string, unknown>).consumedAt)).toBe(true);
  });

  it('counts a wrong guess against the code itself', async () => {
    // A request throttle counts requests; this counts wrong answers against ONE code, so it
    // dies after a handful however the guesses arrive — several IPs, several sessions.
    const { service, updates, row } = setup({ otpRow: await liveOtp('123456') });
    await expect(service.verifyCode('+919000012345', '000000')).rejects.toThrow(/not valid/i);
    expect(updates[0].data).toEqual({ attempts: { increment: 1 } });
    expect(row!.attempts).toBe(1);
  });

  // A cheap hash: the tests below fire several verifications at once, and cost 10 is slow.
  const burstOtp = async (code: string) => ({
    id: 'otp-1',
    phone: '+919000012345',
    codeHash: await bcrypt.hash(code, 4),
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    attempts: 0,
  });

  it('holds the guess limit when the guesses arrive all at once', async () => {
    /*
      The attack the old read-compare-increment order allowed. Every request that arrived before
      the first increment landed read `attempts: 0`, so a burst was compared in full against a
      limit of five. Here the RIGHT code is the twelfth guess in one burst — past the budget —
      and must not sign anybody in.
    */
    const { service, row } = setup({
      otpRow: await burstOtp('123456'),
      existingUser: { id: 'user-1' },
    });
    const guesses = [...Array.from({ length: 11 }, (_, i) => String(100000 + i)), '123456'];

    const results = await Promise.allSettled(
      guesses.map((guess) => service.verifyCode('+919000012345', guess)),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(0);
    // Exactly the budget was spent, and the code is dead.
    expect(row!.attempts).toBe(5);
    expect(row!.consumedAt).toBeInstanceOf(Date);
  });

  it('signs in once when the right code is submitted twice at the same moment', async () => {
    // A double tap. The code is single-use, so the second must not mint a second session.
    const { service } = setup({ otpRow: await burstOtp('123456'), existingUser: { id: 'user-1' } });
    const results = await Promise.allSettled([
      service.verifyCode('+919000012345', '123456'),
      service.verifyCode('+919000012345', '123456'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('burns a code that has been guessed at too many times', async () => {
    const { service, updates } = setup({ otpRow: await liveOtp('123456', { attempts: 5 }) });
    await expect(service.verifyCode('+919000012345', '123456')).rejects.toThrow(/not valid/i);
    // Even the RIGHT code no longer works, and the row is spent rather than left to be
    // ground down further.
    expect(updates.some((u) => (u.data as Record<string, unknown>).consumedAt)).toBe(true);
  });

  it('says the same thing for no code, a wrong code and an expired one', async () => {
    /*
      Distinguishing them tells an attacker whether a number has a code outstanding, which is
      a small leak alone and a useful signal in bulk. The person who genuinely mistyped is
      told to ask for a new code either way, which is the action in every case.
    */
    const none = setup({ otpRow: null });
    const wrong = setup({ otpRow: await liveOtp('123456') });

    const a = await none.service.verifyCode('+919000012345', '111111').catch((e) => e.message);
    const b = await wrong.service.verifyCode('+919000012345', '000000').catch((e) => e.message);
    expect(a).toBe(b);
  });

  it('never signs anyone in on an expired code', async () => {
    // The query itself excludes expired rows, so an expired code is indistinguishable from
    // no code at all — which is the same answer, deliberately.
    const { service, prisma } = setup({ otpRow: null });
    await expect(service.verifyCode('+919000012345', '123456')).rejects.toThrow();
    expect(prisma.phoneOtp.findFirst.mock.calls[0][0].where.expiresAt).toEqual({
      gt: expect.any(Date),
    });
  });
});

/**
 * One mobile number, one account.
 *
 * Phone sign-in is registration and login at once: a known number signs into its account and
 * an unknown one creates one. So "the same mobile cannot create a second account" means two
 * things here — every way of typing a number must reach the same account, and two
 * verifications racing for a brand-new number must not produce two accounts or a server error.
 */
describe('one mobile number, one account', () => {
  const liveCode = async (code: string) => ({
    id: 'otp-1',
    phone: '+919000012345',
    codeHash: await bcrypt.hash(code, 10),
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    attempts: 0,
  });

  it.each([
    '+919000012345',
    '+91 90000 12345',
    '+91 090000 12345',
    '0091 9000012345',
    ' +91 90000-12345 ',
  ])('reaches the same account when the number is typed as %s', async (typed) => {
    const { service, prisma } = setup({
      otpRow: await liveCode('123456'),
      existingUser: { id: 'user-1' },
    });
    await expect(service.verifyCode(typed, '123456')).resolves.toEqual({
      id: 'user-1',
      isNewAccount: false,
    });
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { phone: '+919000012345' } });
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('signs the loser of a race for a new number into the winner’s account', async () => {
    /*
      Both requests found no account and both tried to create one. The unique index refused
      the second; that used to be a 500 for somebody who had just typed a correct code.
    */
    const { service, prisma } = setup({ otpRow: await liveCode('123456') });
    prisma.user.findUnique.mockReset();
    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'user-winner' });
    prisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed on the fields: (`phone`)'), {
        code: 'P2002',
      }),
    );

    await expect(service.verifyCode('+919000012345', '123456')).resolves.toEqual({
      id: 'user-winner',
      isNewAccount: false,
    });
  });

  it('says so plainly when the collision is not on the number', async () => {
    const { service, prisma } = setup({ otpRow: await liveCode('123456') });
    prisma.user.findUnique.mockReset();
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.create.mockRejectedValueOnce(Object.assign(new Error('Unique'), { code: 'P2002' }));

    await expect(service.verifyCode('+919000012345', '123456')).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('does not disguise an unrelated database failure as a duplicate', async () => {
    const { service, prisma } = setup({ otpRow: await liveCode('123456') });
    prisma.user.create.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'P1001' }));
    await expect(service.verifyCode('+919000012345', '123456')).rejects.toMatchObject({
      code: 'P1001',
    });
  });

  it('keeps the placeholder address in exactly the shape existing accounts already have', async () => {
    // Changing it would orphan every phone-only account created before this change.
    const { service, prisma } = setup({ otpRow: await liveCode('123456') });
    await service.verifyCode('+919000012345', '123456');
    expect(prisma.user.create.mock.calls[0][0].data.email).toBe(
      'phone+919000012345@users.eticketsgo.internal',
    );
  });
});

/**
 * Adding a number to an account somebody is already signed into.
 *
 * ── THE DEAD END THIS EXISTS FOR ───────────────────────────────────────────────────
 * Notification settings offers WhatsApp for booking updates, disables the switch until the
 * account has a phone number, and says "Add a phone number" with a link to the profile. The
 * profile had no phone field and no way to add one, so the link went to a page that could not
 * do what it promised and the switch could never be turned on by anybody at all.
 *
 * ── WHY IT IS NOT verifyCode ───────────────────────────────────────────────────────
 * `verifyCode` answers "whose account is this number?" and CREATES one when the answer is
 * nobody. Here the account exists and the person is already in it, so a second account must
 * never appear because somebody filled in their profile.
 */
describe('PhoneOtpService.attachToAccount', () => {
  const liveOtp = async (code: string, over: Record<string, unknown> = {}) => ({
    id: 'otp-1',
    phone: '+919000012345',
    codeHash: await bcrypt.hash(code, 10),
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    attempts: 0,
    ...over,
  });

  it('attaches the proven number to the signed-in account and marks it verified', async () => {
    const { service, prisma } = setup({ otpRow: await liveOtp('123456') });

    await expect(service.attachToAccount('user-1', '+91 90000 12345', '123456')).resolves.toEqual({
      phone: '+919000012345',
    });

    const update = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(update.where).toEqual({ id: 'user-1' });
    // Normalised on the way in, so "+91 90000 12345" and "+919000012345" are one number.
    expect(update.data.phone).toBe('+919000012345');
    expect(update.data.phoneVerifiedAt).toBeInstanceOf(Date);
    // Never creates: the account is the one the caller is already in.
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses a number that belongs to somebody else, and changes nothing', async () => {
    /*
      The account-takeover case. A number proves who you are here, so moving one between
      accounts on the strength of a single code is exactly how an account is stolen. Refused
      and sent to a human, because the legitimate version - somebody changing their number -
      is rare and worth looking at.
    */
    const { service, prisma } = setup({
      otpRow: await liveOtp('123456'),
      existingUser: { id: 'someone-else' },
    });

    await expect(
      service.attachToAccount('user-1', '+919000012345', '123456'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('is idempotent for the number the account already holds', async () => {
    // Re-proving your own number is a no-op that re-stamps the verification date, not a clash.
    const { service, prisma } = setup({
      otpRow: await liveOtp('123456'),
      existingUser: { id: 'user-1' },
    });

    await expect(service.attachToAccount('user-1', '+919000012345', '123456')).resolves.toEqual({
      phone: '+919000012345',
    });
    expect(prisma.user.update).toHaveBeenCalled();
  });

  it('spends the code, so it cannot be used a second time', async () => {
    const { service, row } = setup({ otpRow: await liveOtp('123456') });
    await service.attachToAccount('user-1', '+919000012345', '123456');
    expect((row as { consumedAt: Date | null }).consumedAt).toBeInstanceOf(Date);
  });

  it('refuses a wrong code with the same answer every other caller gets', async () => {
    const { service, prisma } = setup({ otpRow: await liveOtp('123456') });
    await expect(
      service.attachToAccount('user-1', '+919000012345', '000000'),
    ).rejects.toMatchObject({ message: expect.stringMatching(/not valid/i) });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('normaliseGuestMobile (guest checkout)', () => {
  it('returns E.164 for India and US numbers', () => {
    expect(normaliseGuestMobile('+91 98765 43210')).toBe('+919876543210');
    expect(normaliseGuestMobile('+91 098765 43210')).toBe('+919876543210');
    expect(normaliseGuestMobile('+1 (415) 555-0132')).toBe('+14155550132');
  });

  it.each([
    [undefined, /enter a mobile number/i],
    ['', /enter a mobile number/i],
    ['9876543210', /country code/i],
    ['+1 123 555 0132', /valid mobile number/i],
    ['+91 1234', /valid mobile number/i],
    ['+91 98765abc43210', /digits only/i],
  ])('refuses %j with a plain 400', (input, message) => {
    expect(() => normaliseGuestMobile(input as string | undefined)).toThrow(message);
    try {
      normaliseGuestMobile(input as string | undefined);
    } catch (err) {
      expect((err as { getStatus: () => number }).getStatus()).toBe(400);
    }
  });
});
