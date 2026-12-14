'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, Button, Card, ErrorState, errorMessage } from '@eticketsgo/web-kit';
import { CommunicationHistory } from '@/components/communication-history';
import { SendMessageDialog } from '@/components/send-message-dialog';
import { useHolds } from '@/lib/capabilities';

/**
 * What the platform has sent an organizer's team, and a way to write to one of its owners or
 * managers. Reading needs ORGANIZER_READ (the page itself); writing needs SUPPORT_MANAGE.
 */
export function OrganizerMessagesCard({ organizationId }: { organizationId: string }) {
  const mayWrite = useHolds('SUPPORT_MANAGE');
  const [writing, setWriting] = useState(false);
  const key = ['admin', 'communications', 'organization', organizationId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api.admin.communications.forOrganization(organizationId),
  });
  const data = q.data;
  const canWrite = !!data && data.directEmailEnabled && mayWrite && data.contacts.length > 0;

  return (
    <Card
      title="Messages"
      action={
        canWrite ? (
          <Button size="sm" onClick={() => setWriting(true)}>
            Write to
          </Button>
        ) : undefined
      }
    >
      {q.isError ? (
        <ErrorState message={errorMessage(q.error)} onRetry={() => q.refetch()} />
      ) : (
        <div className="space-y-3">
          <p className="text-brand-meta text-text-muted">
            What the platform has sent this team. The text of each message is not kept here.
          </p>
          {data && !data.directEmailEnabled ? (
            <p className="text-brand-meta text-text-muted">
              Writing to people from here is switched off.
            </p>
          ) : data && data.contacts.length === 0 ? (
            <p className="text-brand-meta text-text-muted">
              No active owner or manager with an email to write to.
            </p>
          ) : data && !mayWrite ? (
            <p className="text-brand-meta text-text-muted">
              Writing needs the Support manage duty.
            </p>
          ) : null}
          <CommunicationHistory items={data?.items} loading={q.isLoading} withRecipient />
        </div>
      )}
      <SendMessageDialog
        open={writing}
        onClose={() => setWriting(false)}
        recipients={(data?.contacts ?? []).map((c) => ({
          id: c.id,
          name: c.name,
          email: c.email,
        }))}
        invalidate={[key]}
        organizationId={data?.organization.id}
      />
    </Card>
  );
}
