'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Badge,
  Button,
  Card,
  Textarea,
  useAuthUser,
  useToast,
  errorMessage,
  type LegalIdentitySnapshot,
} from '@eticketsgo/web-kit';

/**
 * A changed legal identity, waiting for an independent decision.
 *
 * Until it is approved the organizer's payouts are on hold: the API refuses to record a payout
 * paid or release a settlement. Their sales are not affected. The server refuses the decision
 * from whoever made the change or a member of the organization, and says so; this card shows
 * that refusal as it comes.
 */
const LABEL: Record<keyof LegalIdentitySnapshot, string> = {
  legalName: 'Legal name',
  legalEntityType: 'Legal form',
  registeredCountry: 'Country',
  taxRegistrationKind: 'Tax registration type',
  taxRegistrationNumber: 'Tax registration number',
};
const FIELDS = Object.keys(LABEL) as (keyof LegalIdentitySnapshot)[];

export function LegalIdentityReviewCard({ organizationId }: { organizationId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState('');
  const [ownChange, setOwnChange] = useState(false);
  const [reason, setReason] = useState('');
  const { user } = useAuthUser();
  const { data } = useQuery({
    queryKey: ['org-legal-identity', organizationId],
    queryFn: () => api.admin.organizerLegalIdentity(organizationId),
  });
  const decide = useMutation({
    mutationFn: (decision: 'APPROVE' | 'REQUEST_CHANGES') =>
      api.admin.reviewOrganizerLegalIdentity(organizationId, {
        decision,
        note: note.trim() || undefined,
        ...(decision === 'APPROVE' && selfApproving
          ? { selfApproval: true, reason: reason.trim() }
          : {}),
      }),
    onSuccess: async (r) => {
      toast.push(
        r.status === 'APPROVED'
          ? r.bankAccountsToReverify.length
            ? `Approved. ${r.bankAccountsToReverify.length} bank account(s) must now be verified again on Bank accounts.`
            : 'Approved. Payouts can resume.'
          : 'Changes requested. Payouts stay on hold.',
        'success',
      );
      setNote('');
      setReason('');
      setOwnChange(false);
      await qc.invalidateQueries({ queryKey: ['org-legal-identity', organizationId] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const review = data?.identityReview;
  // The signed-in person made this change. A Super Admin may approve it themselves (sole
  // operator), with a confirmation and a reason; the server checks the role again.
  const madeByMe = !!user && !!review?.changedByUserId && review.changedByUserId === user.id;
  const superAdmin = !!user?.roles?.includes('SUPER_ADMIN');
  /*
    A member of the organization can never decide its legal-identity review - the API refuses
    it, Super Admin or not. Said up front, with no controls, instead of offering a self-approval
    checkbox that ends in "You belong to this organization...".
  */
  const member = !!review?.viewerIsMember;
  const selfApproving = madeByMe && superAdmin && !member;
  const reasonOk = reason.trim().length >= 20;
  if (!review || (review.status !== 'PENDING_REVIEW' && review.status !== 'CHANGES_REQUESTED')) {
    return null;
  }
  const changed = new Set(review.changedFields);
  const pending = review.status === 'PENDING_REVIEW';

  return (
    <div data-testid="legal-identity-review">
      <Card
        title="Legal details changed: payouts on hold"
        action={
          <Badge tone={pending ? 'warning' : 'error'}>
            {pending ? 'Waiting for review' : 'Changes requested'}
          </Badge>
        }
      >
        <div className="space-y-4">
          <p className="text-brand-ui text-text-secondary">
            The organizer&apos;s payout-critical legal details differ from what was approved.
            Payouts stay on hold until the change is approved.
            {!member && madeByMe && !superAdmin
              ? ' You made this change, so someone else must approve it.'
              : ''}{' '}
            Approving a new name or legal form sends their verified bank accounts back for
            verification.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-brand-ui">
              <thead>
                <tr className="text-left text-brand-meta text-text-muted">
                  <th className="py-1 pr-3 font-medium">Field</th>
                  <th className="py-1 pr-3 font-medium">Approved</th>
                  <th className="py-1 font-medium">Now on file</th>
                </tr>
              </thead>
              <tbody>
                {FIELDS.map((f) => (
                  <tr key={f} className={changed.has(f) ? 'bg-tint-warning' : undefined}>
                    <td className="py-1 pr-3 text-text-muted">{LABEL[f]}</td>
                    <td className="py-1 pr-3">{review.approved?.[f] ?? 'Not approved'}</td>
                    <td className="py-1 font-medium">{review.proposed[f] ?? '(blank)'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {review.note ? (
            <p className="text-brand-meta text-text-muted">Note: {review.note}</p>
          ) : null}
          {pending && member ? (
            <p
              data-testid="identity-review-member"
              className="rounded-md border border-border bg-tint-warning p-3 text-brand-ui text-text-primary"
            >
              You belong to this organization, so someone else must review its legal details. You
              cannot approve or ask for changes here, even as Super Admin.
            </p>
          ) : pending ? (
            <>
              <Textarea
                id="identity-review-note"
                label="Note (optional, kept in the audit log)"
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              {selfApproving ? (
                <div className="space-y-2 rounded-md border border-border p-3">
                  <label className="flex items-start gap-2 text-brand-ui text-text-primary">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={ownChange}
                      onChange={(e) => setOwnChange(e.target.checked)}
                    />
                    You made this change. I am approving my own change as Super Admin.
                  </label>
                  <Textarea
                    id="identity-self-approval-reason"
                    label="Why (at least 20 characters, kept in the audit log)"
                    rows={2}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  loading={decide.isPending}
                  disabled={
                    (madeByMe && !superAdmin) || (selfApproving && (!ownChange || !reasonOk))
                  }
                  onClick={() => decide.mutate('APPROVE')}
                >
                  Approve new legal details
                </Button>
                <Button
                  variant="secondary"
                  loading={decide.isPending}
                  onClick={() => decide.mutate('REQUEST_CHANGES')}
                >
                  Request changes
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
