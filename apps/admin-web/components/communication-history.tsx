'use client';

import {
  DataTable,
  EmptyState,
  dateTime,
  type Column,
  type CommunicationItem,
} from '@eticketsgo/web-kit';
import { StatusBadge } from '@/components/status-badge';

/** NOTIFICATION_TYPE_NAME as "Notification type name". */
function typeWords(type: string): string {
  const s = type.toLowerCase().replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * What the platform has sent one person or an organizer team: date, type, subject, status and
 * how delivery went. Newest first, at most the latest 100. Never the message body.
 */
export function CommunicationHistory({
  items,
  loading,
  withRecipient,
}: {
  items: CommunicationItem[] | undefined;
  loading: boolean;
  /** Organizer teams: say who each message went to. */
  withRecipient?: boolean;
}) {
  const columns: Column<CommunicationItem>[] = [
    {
      key: 'date',
      header: 'Date',
      className: 'whitespace-nowrap',
      render: (m) => dateTime(m.createdAt),
    },
    ...(withRecipient
      ? [
          {
            key: 'to',
            header: 'To',
            render: (m: CommunicationItem) => m.recipientName ?? 'Unknown',
          },
        ]
      : []),
    { key: 'type', header: 'Type', render: (m) => typeWords(m.type) },
    {
      key: 'subject',
      header: 'Subject',
      render: (m) => (
        <span className="break-words [overflow-wrap:anywhere]">{m.subject ?? 'No subject'}</span>
      ),
    },
    { key: 'status', header: 'Status', render: (m) => <StatusBadge status={m.status} /> },
    {
      key: 'delivery',
      header: 'Delivery',
      render: (m) =>
        m.deliveryStatus ? (
          <div className="space-y-0.5">
            <StatusBadge status={m.deliveryStatus} />
            {m.failureReason ? (
              <p className="text-brand-meta text-text-muted">{m.failureReason}</p>
            ) : null}
          </div>
        ) : (
          <span className="text-text-muted">Not sent yet</span>
        ),
    },
  ];
  return (
    <DataTable
      columns={columns}
      rows={items}
      loading={loading}
      rowKey={(m) => m.id}
      empty={
        <EmptyState
          title="Nothing sent yet"
          hint="Emails and messages the platform sends to this person will show here."
        />
      }
    />
  );
}
