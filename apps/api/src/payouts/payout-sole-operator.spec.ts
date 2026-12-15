import {
  SOLE_OPERATOR_UNMET_MESSAGES,
  payoutDestinationVerdict,
  soleOperatorUnmet,
} from './payout-account-safety';

const now = new Date('2026-11-11T12:00:00Z');
const longAgo = new Date('2026-11-01T12:00:00Z');

const met = {
  modeOn: true,
  actorIsSuperAdmin: true,
  actorIsMember: false,
  account: {
    verificationMethod: 'PENNY_DROP',
    verificationEvidence: 'PD-REF',
  },
  reference: 'UTR-1',
  amountConfirmedMinor: 500,
  netMinor: 500,
};

describe('soleOperatorUnmet', () => {
  it('applies when the verification evidence, reference and exact amount are there', () => {
    expect(soleOperatorUnmet(met)).toEqual([]);
  });

  it('is absolute when the switch is off, for a non super admin, or for a member', () => {
    expect(soleOperatorUnmet({ ...met, modeOn: false })).toEqual(['MODE_OFF']);
    expect(soleOperatorUnmet({ ...met, actorIsSuperAdmin: false })).toEqual(['NOT_SUPER_ADMIN']);
    expect(soleOperatorUnmet({ ...met, actorIsMember: true })).toEqual(['ORGANIZATION_MEMBER']);
  });

  it('needs recorded evidence', () => {
    expect(
      soleOperatorUnmet({ ...met, account: { ...met.account, verificationEvidence: null } }),
    ).toEqual(['NO_VERIFICATION_EVIDENCE']);
  });

  it('asks for no waiting period, organizer re-confirmation or attestation (owner policy 2026-12-15)', () => {
    const conditions = Object.keys(SOLE_OPERATOR_UNMET_MESSAGES);
    expect(conditions).not.toContain('WAITING_PERIOD');
    expect(conditions).not.toContain('NOT_CONFIRMED_BY_ORGANIZER');
    expect(conditions).not.toContain('ATTESTATION_REQUIRED');
  });

  it('needs the bank reference and the exact amount', () => {
    expect(soleOperatorUnmet({ ...met, reference: null })).toEqual(['BANK_REFERENCE_REQUIRED']);
    expect(soleOperatorUnmet({ ...met, amountConfirmedMinor: undefined })).toEqual([
      'AMOUNT_NOT_CONFIRMED',
    ]);
    expect(soleOperatorUnmet({ ...met, amountConfirmedMinor: 499 })).toEqual([
      'AMOUNT_NOT_CONFIRMED',
    ]);
  });

  it('has words for every condition', () => {
    for (const message of Object.values(SOLE_OPERATOR_UNMET_MESSAGES)) {
      expect(message.length).toBeGreaterThan(10);
    }
  });
});

describe('payoutDestinationVerdict with a dispute', () => {
  it('holds a disputed account even when it is verified', () => {
    expect(
      payoutDestinationVerdict({
        netMinor: 100,
        account: { verifiedAt: longAgo, rejectedAt: null, disputedAt: now },
      }),
    ).toEqual({ allowed: false, reason: 'DISPUTED' });
  });

  it('a payout that moves no money is not held', () => {
    expect(
      payoutDestinationVerdict({
        netMinor: 0,
        account: { verifiedAt: longAgo, rejectedAt: null, disputedAt: now },
      }),
    ).toEqual({ allowed: true });
  });
});
