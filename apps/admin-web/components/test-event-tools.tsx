'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  Card,
  Dialog,
  Input,
  Skeleton,
  StatusPill,
  Textarea,
  errorMessage,
  useAuthUser,
  useToast,
  type TestEventReport,
} from '@eticketsgo/web-kit';
import { confirmReady, countRows, verdictWords } from '@/lib/test-event-tools';

type Action = 'archive' | 'delete' | 'mark' | 'unmark';

/**
 * Super admin only: flag an event as a test, see everything that still refers to it, and archive
 * it or - when nothing does - delete it for good.
 *
 * Renders nothing for anybody else; the API refuses them too (403). Every write asks for a fresh
 * authenticator code through the console's step-up dialog, which the request layer opens by
 * itself. Archive and delete also ask for the event's exact name and a reason.
 */
export function TestEventTools({ eventId }: { eventId: string }) {
  const { user } = useAuthUser();
  const isSuper = !!user?.roles?.includes('SUPER_ADMIN');
  const report = useQuery({
    queryKey: ['admin', 'test-event', eventId],
    queryFn: () => api.admin.testEventReport(eventId),
    enabled: isSuper,
  });
  if (!isSuper) return null;
  return (
    <Card title="Test event tools (super admin)" className="lg:col-span-3">
      {report.isLoading && <Skeleton className="h-40" />}
      {report.isError && (
        <p role="alert" className="text-brand-ui text-status-error">
          {errorMessage(report.error)}
        </p>
      )}
      {report.data && <TestEventPanel report={report.data} />}
    </Card>
  );
}

export function TestEventPanel({ report }: { report: TestEventReport }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [action, setAction] = useState<Action | null>(null);
  const [typed, setTyped] = useState('');
  const [reason, setReason] = useState('');
  const { event } = report;
  const marked = !!event.testMarkedAt;
  const archived = event.status === 'ARCHIVED';

  const close = () => {
    setAction(null);
    setTyped('');
    setReason('');
  };
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['admin', 'test-event', event.id] });
    qc.invalidateQueries({ queryKey: ['event', event.id] });
    qc.invalidateQueries({ queryKey: ['admin', 'event-history', event.id] });
  };

  const run = useMutation({
    mutationFn: async (a: Action) => {
      const body = { confirmTitle: typed.trim(), reason: reason.trim() };
      if (a === 'archive') return api.admin.archiveTestEvent(event.id, body);
      if (a === 'delete') return api.admin.deleteTestEvent(event.id, body);
      return api.admin.markTestEvent(event.id, a === 'mark', reason.trim());
    },
    onSuccess: (_r, a) => {
      close();
      if (a === 'delete') {
        toast.push('Test event deleted. Its record is kept in the audit log.', 'success');
        window.location.href = '/admin/events?test=true';
        return;
      }
      toast.push(
        a === 'archive'
          ? 'Archived. Hidden from buyers, organizers and operations; kept in finance.'
          : a === 'mark'
            ? 'Marked as a test event.'
            : 'No longer marked as a test event.',
        'success',
      );
      refresh();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const needsName = action === 'archive' || action === 'delete';
  const ready = needsName
    ? confirmReady(typed, event.title, reason, report.reasonMin)
    : reason.trim().length >= report.reasonMin;
  const rows = countRows(report.counts);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={marked ? 'warning' : 'neutral'}>
          {marked ? 'Marked as a test event' : 'Not marked as a test'}
        </StatusPill>
        <StatusPill tone={report.verdict === 'DELETABLE' ? 'success' : 'info'}>
          {verdictWords(report.verdict)}
        </StatusPill>
        {archived && <StatusPill tone="neutral">Archived</StatusPill>}
      </div>
      {marked && event.testReason && (
        <p className="text-brand-ui text-text-secondary">Why it is a test: {event.testReason}</p>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-brand-ui">
          <caption className="sr-only">What still refers to this event</caption>
          <thead>
            <tr className="text-left text-text-secondary">
              <th scope="col" className="py-1 pr-4 font-medium">
                Record
              </th>
              <th scope="col" className="py-1 pr-4 text-right font-medium">
                Count
              </th>
              <th scope="col" className="py-1 font-medium">
                Stops
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-t border-border">
                <th
                  scope="row"
                  className={`py-1 pr-4 text-left font-normal ${r.count > 0 ? 'text-text-primary' : 'text-text-muted'}`}
                >
                  {r.label}
                </th>
                <td
                  className={`py-1 pr-4 text-right tabular-nums ${r.count > 0 ? 'font-semibold text-text-primary' : 'text-text-muted'}`}
                >
                  {r.count}
                </td>
                <td className="py-1 text-text-secondary">
                  {r.kind === 'record' ? 'Delete' : 'Archive'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {report.archiveBlockers.length > 0 && !archived && (
        <div role="status" className="rounded-lg border border-border p-3 text-brand-ui">
          <p className="font-medium text-text-primary">Finish these before archiving</p>
          <ul className="mt-1 list-disc pl-5 text-text-secondary">
            {report.archiveBlockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {!marked && (
          <Button variant="outline" className="sm:w-auto" onClick={() => setAction('mark')}>
            Mark as test event
          </Button>
        )}
        {marked && !archived && (
          <Button variant="outline" className="sm:w-auto" onClick={() => setAction('unmark')}>
            Unmark as test
          </Button>
        )}
        {marked && !archived && (
          <Button
            variant="danger"
            className="sm:w-auto"
            disabled={!report.canArchive}
            onClick={() => setAction('archive')}
          >
            Archive test event
          </Button>
        )}
        {marked && (
          <Button
            variant="danger"
            className="sm:w-auto"
            disabled={!report.canDelete}
            onClick={() => setAction('delete')}
          >
            Delete permanently
          </Button>
        )}
      </div>
      {marked && !report.canDelete && (
        <p className="text-brand-meta text-text-secondary">
          Delete is only offered when nothing refers to the event. Archive keeps every record.
        </p>
      )}

      <Dialog
        open={action !== null}
        onClose={close}
        title={
          action === 'archive'
            ? `Archive ${event.title}?`
            : action === 'delete'
              ? `Delete ${event.title} for good?`
              : action === 'mark'
                ? 'Mark as a test event?'
                : 'Unmark as a test event?'
        }
        footer={
          <>
            <Button variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              variant={needsName ? 'danger' : 'primary'}
              loading={run.isPending}
              disabled={!ready}
              onClick={() => action && run.mutate(action)}
            >
              {action === 'archive'
                ? 'Archive test event'
                : action === 'delete'
                  ? 'Delete permanently'
                  : action === 'mark'
                    ? 'Mark as test'
                    : 'Unmark'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-brand-ui text-text-secondary">
            {action === 'archive' &&
              'Buyers, the organizer and the admin queues stop seeing it. Bookings, payments, refunds, receipts and payouts stay exactly as they are in finance and reports.'}
            {action === 'delete' &&
              'The event, its dates and ticket types are removed. A full copy is kept in the audit log. This cannot be undone.'}
            {action === 'mark' &&
              'Only an event marked as a test can be archived or deleted here. Recorded with your name.'}
            {action === 'unmark' && 'It goes back to being treated as a real event.'}
          </p>
          {needsName && (
            <Input
              label="Type the event name to confirm"
              value={typed}
              autoComplete="off"
              hint={event.title}
              onChange={(e) => setTyped(e.target.value)}
            />
          )}
          <Textarea
            label="Reason"
            rows={3}
            maxLength={500}
            value={reason}
            hint={`At least ${report.reasonMin} characters. Recorded in the audit log with your name.`}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      </Dialog>
    </div>
  );
}
