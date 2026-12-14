'use client';

import { useQuery } from '@tanstack/react-query';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import {
  api,
  Button,
  Card,
  ErrorState,
  PageHeader,
  Skeleton,
  errorMessage,
} from '@eticketsgo/web-kit';
import { CommunicationHistory } from '@/components/communication-history';
import { SendMessageDialog } from '@/components/send-message-dialog';
import { StatusBadge } from '@/components/status-badge';
import { useHolds } from '@/lib/capabilities';

/**
 * What the platform has sent one customer, and a way to write to them. Reading needs the
 * support floor (BOOKING_READ); writing needs SUPPORT_MANAGE and a fresh authenticator code.
 */
export default function UserCommunications() {
  const { id } = useParams<{ id: string }>();
  const mayWrite = useHolds('SUPPORT_MANAGE');
  const [writing, setWriting] = useState(false);
  const q = useQuery({
    queryKey: ['admin', 'communications', 'user', id],
    queryFn: () => api.admin.communications.forUser(id),
  });

  if (q.isError) return <ErrorState message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  if (q.isLoading || !q.data) return <Skeleton className="h-64 w-full" />;
  const { recipient, items, directEmailEnabled } = q.data;
  const who = recipient.name?.trim() || recipient.email || 'This account';
  const canWrite = directEmailEnabled && mayWrite && recipient.status === 'ACTIVE';

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Messages: ${who}`}
        description="What the platform has sent this person. The text of each message is not kept here."
        breadcrumbs={[{ label: 'Accounts', href: '/admin/users' }, { label: who }]}
        action={
          canWrite ? <Button onClick={() => setWriting(true)}>Write to this person</Button> : null
        }
      />
      <Card title="Sent to">
        <p className="text-brand-ui text-text-secondary">
          {recipient.email ?? 'No email on file'} <StatusBadge status={recipient.status} />
        </p>
        {!directEmailEnabled ? (
          <p className="mt-2 text-brand-meta text-text-muted">
            Writing to people from here is switched off.
          </p>
        ) : !mayWrite ? (
          <p className="mt-2 text-brand-meta text-text-muted">
            Writing needs the Support manage duty.
          </p>
        ) : null}
      </Card>
      <Card title="History">
        <CommunicationHistory items={items} loading={false} />
      </Card>
      <SendMessageDialog
        open={writing}
        onClose={() => setWriting(false)}
        recipients={[{ id: recipient.id, name: recipient.name, email: recipient.email }]}
        invalidate={[['admin', 'communications', 'user', id]]}
      />
    </div>
  );
}
