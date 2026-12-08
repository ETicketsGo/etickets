'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  api,
  Badge,
  ButtonLink,
  Card,
  EmptyState,
  ErrorState,
  PageHeader,
  Skeleton,
  StatCard,
  countryLabelOf,
  recordedAt,
  type AdminCampaignDetail,
} from '@eticketsgo/web-kit';
import { CampaignBrake } from '@/components/campaign-brake';
import { CampaignStatusPill } from '@/components/campaign-status-pill';
import { RecordHistory } from '@/components/record-history';
import {
  PURPOSE_WORDS,
  audienceText,
  historyText,
  pausedReasonText,
  rateText,
  typeLabel,
} from '@/lib/campaigns';

const n = (v: number) => v.toLocaleString('en-US');

/**
 * One organizer campaign, for staff: what it is, who it was for (as a definition), when it went
 * out, what happened to its mail, why anything failed, and how it got to where it is.
 *
 * Counts only. The API returns no recipient, no address, no reply-to address and no message
 * body, so this page cannot show one. The brake is the list's brake, with the same rules.
 */
export default function AdminCampaignDetailPage() {
  const { id } = useParams<{ id: string }>();
  const isNotFound = (e: unknown) => (e as { code?: string } | null)?.code === 'NOT_FOUND';
  const q = useQuery({
    queryKey: ['admin', 'campaigns', 'detail', id],
    queryFn: () => api.admin.campaigns.get(id),
    // A campaign that does not exist will not start existing on a retry.
    retry: (count, e) => !isNotFound(e) && count < 2,
  });

  if (q.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-12 w-2/3" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  if (q.isError || !q.data) {
    return isNotFound(q.error) ? (
      <EmptyState
        title="Campaign not found"
        hint="It may have been removed, or the link is wrong."
        action={
          <ButtonLink href="/admin/campaigns" variant="outline">
            All campaigns
          </ButtonLink>
        }
      />
    ) : (
      <ErrorState message="We could not load this campaign." onRetry={() => q.refetch()} />
    );
  }
  const c = q.data;
  return (
    <div className="space-y-6">
      <PageHeader
        title={c.name}
        description={c.subject}
        breadcrumbs={[{ label: 'Email campaigns', href: '/admin/campaigns' }, { label: c.name }]}
        action={<CampaignBrake campaign={c} size="md" onChanged={() => void q.refetch()} />}
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Summary c={c} />
        <Schedule c={c} />
      </div>

      <Delivery c={c} />

      {(c.failureReason || c.failureReasons.length > 0) && <Failures c={c} />}

      <Card title="Campaign history">
        {c.history.length === 0 ? (
          <p className="text-brand-ui text-text-muted">Nothing has been recorded about this yet.</p>
        ) : (
          <ol className="space-y-3">
            {c.history.map((h) => {
              const line = historyText(h);
              return (
                <li key={h.id} className="flex gap-3 text-brand-ui">
                  <span
                    aria-hidden
                    className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                      line.problem ? 'bg-status-error' : 'bg-action-primary'
                    }`}
                  />
                  <div className="min-w-0">
                    <p className={line.problem ? 'text-status-error' : 'text-text-primary'}>
                      {line.text}
                    </p>
                    {line.detail && (
                      <p className="break-words text-brand-meta text-text-secondary [overflow-wrap:anywhere]">
                        {line.detail}
                      </p>
                    )}
                    <p className="text-brand-meta text-text-muted">
                      {recordedAt(h.occurredAt)} - {h.byPerson ? 'A person' : 'The system'}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </Card>

      <RecordHistory subjects={[`Campaign:${c.id}`]} title="Audit log" />
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
      <dt className="text-text-muted">{label}</dt>
      <dd className="min-w-0 text-text-primary sm:text-right [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
  );
}

function Summary({ c }: { c: AdminCampaignDetail }) {
  return (
    <Card title="Summary">
      <dl className="space-y-2 text-brand-ui">
        <Row label="Status">
          <span className="inline-flex flex-col items-start gap-1 sm:items-end">
            <CampaignStatusPill status={c.status} />
            {c.pausedReason && (
              <span className="text-brand-meta text-text-secondary">
                {pausedReasonText(c.pausedReason)}
              </span>
            )}
          </span>
        </Row>
        <Row label="Organizer">
          {c.organization ? (
            <Link
              href={`/admin/organizers/${encodeURIComponent(c.organization.id)}`}
              className="text-action-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {c.organization.name}
            </Link>
          ) : (
            'Organizer not found'
          )}
        </Row>
        <Row label="Country">
          {c.organization?.registeredCountry
            ? countryLabelOf(c.organization.registeredCountry) || c.organization.registeredCountry
            : 'Not set'}
        </Row>
        <Row label="Event">
          {c.event ? (
            <Link
              href={`/admin/events/${encodeURIComponent(c.event.id)}`}
              className="text-action-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {c.event.title}
            </Link>
          ) : c.eventId ? (
            'Event not found'
          ) : (
            'None'
          )}
        </Row>
        <Row label="Type">{typeLabel(c.templateKey)}</Row>
        <Row label="Consent it needs">{PURPOSE_WORDS[c.purpose] ?? c.purpose}</Row>
        <Row label="Audience">{audienceText(c.audience)}</Row>
        <Row label="Sender name">{c.senderName}</Row>
        {c.previewText && <Row label="Preview text">{c.previewText}</Row>}
        <Row label="Language">{c.locale}</Row>
      </dl>
    </Card>
  );
}

function Schedule({ c }: { c: AdminCampaignDetail }) {
  const at = (v: string | null) => (v ? recordedAt(v) : '-');
  return (
    <Card title="Schedule">
      <dl className="space-y-2 text-brand-ui">
        <Row label="Created">{at(c.createdAt)}</Row>
        <Row label="Send confirmed">{at(c.confirmedAt)}</Row>
        <Row label="Scheduled for">{at(c.scheduledAt)}</Row>
        <Row label="Queued">{at(c.queuedAt)}</Row>
        <Row label="Started sending">{at(c.startedAt)}</Row>
        <Row label="Finished">{at(c.completedAt)}</Row>
        {c.cancelledAt && <Row label="Cancelled">{at(c.cancelledAt)}</Row>}
        <Row label="Time zone">{c.timezone}</Row>
        <Row label="Quiet hours">
          {c.quietHours ? `${c.quietHours.start} to ${c.quietHours.end}` : 'None'}
        </Row>
        <Row label="Last changed">{at(c.updatedAt)}</Row>
      </dl>
    </Card>
  );
}

function Delivery({ c }: { c: AdminCampaignDetail }) {
  const s = c.stats;
  const test = s.simulatorSent + s.logSent;
  // Bounces with no bounce event, or one with no kind: counted, never guessed.
  const k = c.bounceKinds;
  const unrecorded = k.unknown + Math.max(0, s.bounced - k.permanent - k.temporary - k.unknown);
  const tiles: { label: string; value: number; hint?: string }[] = [
    { label: 'Recipients', value: s.recipients, hint: 'Everyone the audience matched' },
    { label: 'Skipped', value: s.skipped, hint: 'No consent, or suppressed' },
    { label: 'Waiting to send', value: s.pending },
    { label: 'Sent', value: s.sent, hint: 'Accepted by the email provider' },
    { label: 'Delivered', value: s.delivered, hint: rateText(s.delivered, s.sent) },
    {
      label: 'Bounced',
      value: s.bounced,
      hint: [
        `${n(c.bounceKinds.permanent)} permanent`,
        `${n(c.bounceKinds.temporary)} temporary`,
        unrecorded ? `${n(unrecorded)} kind not recorded` : null,
      ]
        .filter(Boolean)
        .join(', '),
    },
    { label: 'Complaints', value: s.complained, hint: rateText(s.complained, s.sent) },
    { label: 'Unsubscribed', value: s.unsubscribed, hint: rateText(s.unsubscribed, s.sent) },
    { label: 'Failed', value: s.failed, hint: 'Not accepted by the provider' },
    { label: 'Clicked', value: s.uniqueClicks, hint: 'People who opened a link' },
  ];
  return (
    <Card title="Delivery">
      {test > 0 && (
        <p className="mb-3 flex flex-wrap items-center gap-2 text-brand-ui text-text-secondary">
          <Badge tone="info">{test === s.sent ? 'Test mail only' : 'Some test mail'}</Badge>
          <span>
            {[
              s.simulatorSent
                ? `${n(s.simulatorSent)} of ${n(s.sent)} sent went to the SES mailbox simulator`
                : null,
              s.logSent ? `${n(s.logSent)} went only to the test log` : null,
            ]
              .filter(Boolean)
              .join('. ')}
            . Simulator bounces and complaints are on purpose and do not count against the account.
          </span>
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {tiles.map((t) => (
          <StatCard
            key={t.label}
            density="compact"
            label={t.label}
            value={n(t.value)}
            hint={t.hint}
          />
        ))}
      </div>
      <p className="mt-3 text-brand-meta text-text-muted">
        Rates are out of the {n(s.sent)} emails sent. Opens are not tracked. Recipients are counts;
        no address is ever shown here.
      </p>
    </Card>
  );
}

function Failures({ c }: { c: AdminCampaignDetail }) {
  return (
    <Card title="Why some did not send">
      {c.failureReason && (
        <p className="mb-3 text-brand-ui text-status-error">Campaign: {c.failureReason}</p>
      )}
      {c.failureReasons.length > 0 && (
        <ul className="space-y-1.5 text-brand-ui">
          {c.failureReasons.map((f) => (
            <li key={f.reason} className="flex justify-between gap-4">
              <span className="min-w-0 text-text-primary [overflow-wrap:anywhere]">{f.reason}</span>
              <span className="shrink-0 tabular-nums text-text-secondary">
                {n(f.count)} {f.count === 1 ? 'email' : 'emails'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
