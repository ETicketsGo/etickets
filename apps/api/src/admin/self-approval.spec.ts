import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HttpStatus } from '@nestjs/common';
import { AppException, ErrorCodes } from '../common/errors';
import { isActiveSuperAdmin, selfApprovalReason, SELF_APPROVAL_MIN_REASON } from './self-approval';

const notIndependent = () =>
  new AppException(ErrorCodes.SEPARATION_OF_DUTIES, 'not you', HttpStatus.FORBIDDEN, {
    reason: 'NOT_INDEPENDENT',
  });
const REASON = 'Founder approving the launch pricing';

describe('a Super Admin approving their own configuration change', () => {
  it('is refused, as before, for anybody who is not a Super Admin', () => {
    expect(() =>
      selfApprovalReason(false, { selfApproval: true, reason: REASON }, notIndependent),
    ).toThrow('not you');
  });

  it('needs the explicit confirmation, never inferred from an ordinary approve', () => {
    for (const request of [
      undefined,
      {},
      { reason: REASON },
      { selfApproval: false, reason: REASON },
    ]) {
      try {
        selfApprovalReason(true, request, notIndependent);
        throw new Error('should have refused');
      } catch (e) {
        expect((e as AppException).getStatus()).toBe(400);
        expect(JSON.stringify((e as AppException).getResponse())).toContain(
          'SELF_APPROVAL_NOT_CONFIRMED',
        );
      }
    }
  });

  it(`needs a written reason of at least ${SELF_APPROVAL_MIN_REASON} characters`, () => {
    expect(() =>
      selfApprovalReason(true, { selfApproval: true, reason: '   too short   ' }, notIndependent),
    ).toThrow(/at least/);
    expect(
      selfApprovalReason(true, { selfApproval: true, reason: `  ${REASON}  ` }, notIndependent),
    ).toBe(REASON);
  });
});

describe('who counts as a Super Admin', () => {
  const reader = (row: { roles: string[]; status: string } | null) => ({
    user: { findUnique: jest.fn().mockResolvedValue(row) },
  });
  it('an ACTIVE user holding SUPER_ADMIN, read from the database', async () => {
    expect(
      await isActiveSuperAdmin(reader({ roles: ['ADMIN', 'SUPER_ADMIN'], status: 'ACTIVE' }), 'u'),
    ).toBe(true);
  });
  it('not an ordinary admin, a suspended Super Admin, or an unknown user', async () => {
    expect(await isActiveSuperAdmin(reader({ roles: ['ADMIN'], status: 'ACTIVE' }), 'u')).toBe(
      false,
    );
    expect(
      await isActiveSuperAdmin(
        reader({ roles: ['ADMIN', 'SUPER_ADMIN'], status: 'SUSPENDED' }),
        'u',
      ),
    ).toBe(false);
    expect(await isActiveSuperAdmin(reader(null), 'u')).toBe(false);
  });
});

describe('where self-approval is allowed at all', () => {
  /*
    Only platform CONFIGURATION may use it. Payout execution, bank accounts, refunds,
    settlements, payment-provider promotion and staff duties keep dual control, so none of
    their code may import this module. A new caller has to be added here on purpose.
  */
  it('only the fee services and the legal-identity review use it', () => {
    const root = join(__dirname, '..');
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts') && !path.endsWith('.spec.ts')) {
          if (/from '(\.{1,2}\/)+(admin\/)?self-approval'/.test(readFileSync(path, 'utf8'))) {
            users.push(relative(root, path).replaceAll('\\', '/'));
          }
        }
      }
    };
    walk(root);
    expect(users.sort()).toEqual([
      'admin/fee-schedules.service.ts',
      'admin/platform-fee-policies.service.ts',
      'organizations/organizations.service.ts',
      // isActiveSuperAdmin only (no self-approval): the Super Admin decision on an organizer's
      // payment model request, which records a decision and moves no money.
      'payment-model-requests/payment-model-requests.service.ts',
      'payments/settlement/settlement.service.ts',
    ]);
  });
});
