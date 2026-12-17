'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'next/navigation';
import {
  api,
  Badge,
  Button,
  Card,
  DataTable,
  Skeleton,
  PageHeader,
  ErrorState,
  useToast,
  errorMessage,
  dateOnly,
  type Column,
  type OrgMember,
} from '@eticketsgo/web-kit';
import { StatusBadge } from '@/components/status-badge';
import { AccountContact, accountContactText } from '../../../../components/account-contact';
import { LegalIdentityCard } from '@/components/legal-identity-card';
import { LegalIdentityReviewCard } from '@/components/legal-identity-review-card';
import { OrganizerStandingCard } from '@/components/organizer-standing-card';
import { OrganizerReviewCard } from '@/components/organizer-review-card';
import { OrganizerEventsCard } from '@/components/organizer-events-card';
import { PlatformFeeCard } from '@/components/platform-fee-card';
import { OrganizerMessagesCard } from '@/components/organizer-messages-card';
import { OrganizerBankCard } from '@/components/organizer-bank-card';
import { roleWords } from '@/lib/words';

export default function OrganizerDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();

  const orgQ = useQuery({ queryKey: ['org', id], queryFn: () => api.organizations.get(id) });
  const applicationQ = useQuery({
    queryKey: ['admin', 'organizer-application', id],
    queryFn: () => api.admin.organizerApplication(id),
    enabled: orgQ.data?.status === 'PENDING',
  });
  const membersQ = useQuery({
    queryKey: ['org', id, 'members'],
    queryFn: () => api.organizations.members(id),
  });

  /*
    Trusting this organizer to publish without review.

    The API decides whether it is allowed — an organizer that is not APPROVED, or has never
    had an event approved the ordinary way, is refused. Its refusal is SHOWN rather than
    pre-empted with a disabled control: "this organizer has never had an event approved,
    review their first one then turn this on" explains what trust means here, and a greyed-out
    switch explains nothing.
  */
  const autoApprove = useMutation({
    mutationFn: (enabled: boolean) => api.admin.setOrganizerAutoApprove(id, enabled),
    onSuccess: (res) => {
      toast.push(
        res.autoApproveEvents
          ? 'Their events will now go live without review.'
          : 'Their events will go back through review.',
        'success',
      );
      qc.invalidateQueries({ queryKey: ['org', id] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const org = orgQ.data;
  const columns: Column<OrgMember>[] = [
    { key: 'name', header: 'Name', render: (m) => m.user.fullName },
    // A member who signs in by phone has a placeholder here, never shown as an address.
    { key: 'email', header: 'Email', render: (m) => <AccountContact email={m.user.email} /> },
    { key: 'role', header: 'Role', render: (m) => roleWords(m.role) },
    { key: 'status', header: 'Status', render: (m) => <StatusBadge status={m.status} /> },
  ];

  if (orgQ.isError)
    return (
      <ErrorState
        message="We couldn't load this. Please try again."
        onRetry={() => orgQ.refetch()}
      />
    );
  if (orgQ.isLoading || !org) return <Skeleton className="h-64 w-full" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title={org.name}
        breadcrumbs={[{ label: 'Organizers', href: '/admin/organizers' }, { label: org.name }]}
      />

      {/*
        Laid out to be read without scrolling (owner, 2026-12-14): anything waiting on a decision
        first, then the short facts side by side, then the long lists. Nothing was removed.
      */}
      <LegalIdentityReviewCard organizationId={id} />

      {/* A pending organizer's application is the decision this page exists for: full width. */}
      {org.status === 'PENDING' && <OrganizerReviewCard org={org} />}

      <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Card title="Details">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-brand-ui">
            <dt className="text-text-muted">Status</dt>
            <dd>
              {org.status === 'PENDING' && applicationQ.data ? (
                // Never "Pending" for an organizer still filling in their checklist.
                <Badge tone="neutral">{applicationQ.data.stageLabel}</Badge>
              ) : (
                <StatusBadge status={org.status} />
              )}
            </dd>
            <dt className="text-text-muted">Contact</dt>
            <dd className="break-all text-text-primary">
              {accountContactText(org.contactEmail) ?? '—'}
            </dd>
            <dt className="text-text-muted">Events</dt>
            <dd className="text-text-primary">{org._count?.events ?? 0}</dd>
            <dt className="text-text-muted">Members</dt>
            <dd className="text-text-primary">{org._count?.members ?? 0}</dd>
            <dt className="text-text-muted">Joined</dt>
            <dd className="text-text-primary">{dateOnly(org.createdAt)}</dd>
          </dl>
        </Card>

        {org.status !== 'PENDING' && <OrganizerReviewCard org={org} />}

        <Card title="Publishing">
          <div className="space-y-2">
            <p className="text-brand-ui text-text-primary">
              {org.autoApproveEvents
                ? 'Their events go live the moment they are submitted. Nobody reviews them.'
                : 'Every event they submit waits for a reviewer before it can sell a ticket.'}
            </p>
            <p className="text-brand-meta text-text-muted">
              {/*
                Both halves stated, because the reason to hesitate and the reason to do it are
                the same fact seen from two sides.
              */}
              Turn this on for organizers you know. It removes a delay on every event they run — and
              it removes the check that would catch a wrong venue or a mistyped price before
              somebody buys a ticket.
            </p>
            <Button
              size="sm"
              variant={org.autoApproveEvents ? 'danger' : 'primary'}
              loading={autoApprove.isPending}
              disabled={autoApprove.isPending}
              onClick={() => autoApprove.mutate(!org.autoApproveEvents)}
            >
              {org.autoApproveEvents ? 'Send their events back to review' : 'Skip review for them'}
            </Button>
          </div>
        </Card>
      </div>

      {/* Where they are paid (masked) beside their legal details: the founder pays organizers
          by hand and checks one against the other. */}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        <OrganizerBankCard organizationId={id} organizationName={org.name} />
        <LegalIdentityCard organizationId={id} />
      </div>

      {/* What they run: the events list scoped to them. */}
      <OrganizerEventsCard organizationId={id} />

      {/* What they are charged, and their registration standing (part of onboarding them). */}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        <PlatformFeeCard scope="ORGANIZATION" targetId={id} />
        <OrganizerStandingCard organizationId={id} name={org.name} status={org.status} />
      </div>

      {/* Full width: the messages table has a subject column that half a page squeezed to one
          word per line (QA, 2026-12-14). */}
      <div className="grid grid-cols-1 items-start gap-4">
        <OrganizerMessagesCard organizationId={id} />
        <Card title="Team">
          <DataTable
            columns={columns}
            rows={membersQ.data}
            loading={membersQ.isLoading}
            rowKey={(m) => m.id}
          />
        </Card>
      </div>
    </div>
  );
}
