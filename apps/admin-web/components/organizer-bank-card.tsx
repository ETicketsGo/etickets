'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import Link from 'next/link';
import { api, Button, Card, Skeleton, dateOnly, type PayoutAccount } from '@eticketsgo/web-kit';
import { StatusBadge } from '@/components/status-badge';
import { useHolds } from '@/lib/capabilities';
import { PayoutAccountReveal } from './payout-account-reveal';

const STATUS: Record<PayoutAccount['status'], { status: string; label: string }> = {
  PENDING_VERIFICATION: { status: 'UNDER_REVIEW', label: 'Waiting for verification' },
  VERIFIED: { status: 'APPROVED', label: 'Verified' },
  REJECTED: { status: 'REJECTED', label: 'Not accepted' },
};

/**
 * Where this organizer is paid, on their own page.
 *
 * Masked: holder, bank, IFSC/routing code and the last four digits, which is what a person
 * matches against a statement. The full number is one audited step away (reason + fresh
 * authenticator code), the same step as on the Payouts page. Checking and changing the details
 * stays on the Payouts page, where the maker-checker rules are shown.
 */
export function OrganizerBankCard({
  organizationId,
  organizationName,
}: {
  organizationId: string;
  organizationName: string;
}) {
  const mayRead = useHolds('PAYOUT_MANAGE');
  const [revealing, setRevealing] = useState<PayoutAccount | null>(null);
  const query = useQuery({
    queryKey: ['admin', 'payout-accounts', organizationId],
    queryFn: () => api.admin.payoutAccounts(organizationId),
    enabled: mayRead,
  });

  return (
    <Card title="Bank account for payouts">
      {!mayRead ? (
        <p className="text-brand-ui text-text-muted">
          Bank details are shown only to staff who manage payouts.
        </p>
      ) : query.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : query.isError ? (
        <p className="text-brand-ui text-text-muted">
          We could not load the bank details. Please try again.
        </p>
      ) : !query.data?.length ? (
        <p className="text-brand-ui text-text-muted" data-testid="organizer-bank-empty">
          No bank account yet. The organizer adds it in their own console, under Payouts. Nothing
          can be paid to them until they do and it is verified.
        </p>
      ) : (
        <div className="space-y-4">
          {query.data.map((a) => (
            <div
              key={a.id}
              className="rounded-md border border-border p-4"
              data-testid="organizer-bank-account"
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-text-primary">{a.currency} account</p>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge status={STATUS[a.status].status} label={STATUS[a.status].label} />
                  {a.disputedAt && (
                    <StatusBadge status="REJECTED" label="Owner says this is wrong" />
                  )}
                </div>
              </div>
              <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-brand-ui sm:grid-cols-2">
                <dt className="text-text-muted">Account holder</dt>
                <dd className="text-text-primary">{a.holderName}</dd>
                <dt className="text-text-muted">Bank</dt>
                <dd className="text-text-primary">{a.bankName}</dd>
                <dt className="text-text-muted">{a.currency === 'INR' ? 'IFSC' : 'Bank code'}</dt>
                <dd className="font-mono text-text-primary">{a.bankCode}</dd>
                <dt className="text-text-muted">Account number</dt>
                <dd className="font-mono text-text-primary">ending {a.accountLast4}</dd>
                <dt className="text-text-muted">Verified</dt>
                <dd className="text-text-primary">
                  {a.verifiedAt ? dateOnly(a.verifiedAt) : 'Not yet'}
                </dd>
                <dt className="text-text-muted">Last changed</dt>
                <dd className="text-text-primary">{dateOnly(a.updatedAt)}</dd>
              </dl>
              {a.status === 'REJECTED' && a.rejectionReason && (
                <p className="mt-3 text-brand-meta text-text-muted">
                  Not accepted: {a.rejectionReason}
                </p>
              )}
              {a.disputedAt && a.disputeReason && (
                <p className="mt-3 text-brand-meta text-text-muted">
                  The owner reported: {a.disputeReason}. Payouts into it are held.
                </p>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button size="sm" variant="outline" onClick={() => setRevealing(a)}>
                  Show full number
                </Button>
                <span className="text-brand-meta text-text-muted">
                  Asks for a reason and an authenticator code. Recorded in the audit log.
                </span>
              </div>
            </div>
          ))}
          <p className="text-brand-meta text-text-muted">
            To verify or turn down these details, use{' '}
            <Link href="/admin/payouts" className="underline">
              Payouts
            </Link>
            .
          </p>
        </div>
      )}
      <PayoutAccountReveal
        account={revealing}
        organizationName={organizationName}
        onClose={() => setRevealing(null)}
      />
    </Card>
  );
}
