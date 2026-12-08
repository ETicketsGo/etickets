'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Badge, ButtonLink, Card, Skeleton, errorMessage, money } from '@eticketsgo/web-kit';
import { useConfigAccess } from '@/lib/capabilities';
import {
  STATUS_LABEL,
  STATUS_TONE,
  currencyScopeLabel,
  feePolicyApi,
  feeSourceWords,
  newWaiverHref,
  termsLabel,
  type FeePolicyScope,
  type PlatformFeePolicyView,
} from '@/lib/fee-policies';

/**
 * The platform fee an event or an organizer is charged on NEW purchases, where it comes from,
 * and the way to change it.
 *
 * ── NOTHING HERE PRICES ANYTHING ───────────────────────────────────────────────────
 * The figures are the API's (`/admin/platform-fee-policies/effective`): the resolver checkout
 * uses, on the cheapest paid ticket. Changing the fee is not done here either. "Exclude the
 * platform fee" opens the ordinary New fee policy drawer aimed at this event or organizer, with
 * its preview, its written reason, a second administrator's approval and the audit trail. A
 * live waiver is switched off from its own page, which also needs a second administrator.
 *
 * Shown to PLATFORM_CONFIG_READ; the buttons need PLATFORM_CONFIG, like the fee-policies page.
 */
export function PlatformFeeCard({
  scope,
  targetId,
  className,
}: {
  scope: FeePolicyScope;
  targetId: string;
  className?: string;
}) {
  const access = useConfigAccess();
  const forEvent = scope === 'EVENT';
  const q = useQuery({
    queryKey: ['admin', 'fee-policies', 'effective', scope, targetId],
    queryFn: () =>
      feePolicyApi.effective(forEvent ? { eventId: targetId } : { organizationId: targetId }),
    enabled: access.known && access.mayRead && Boolean(targetId),
    retry: false,
  });

  if (!access.known || !access.mayRead) return null;

  const title = 'Platform fee';
  if (q.isLoading) {
    return (
      <Card title={title} className={className}>
        <Skeleton className="h-24 w-full" />
      </Card>
    );
  }
  if (q.isError || !q.data) {
    return (
      <Card title={title} className={className}>
        <p className="text-brand-ui text-status-error">
          We could not load the platform fee. {q.error ? errorMessage(q.error) : ''}
        </p>
      </Card>
    );
  }

  const fee = q.data;
  const own = forEvent ? fee.eventPolicies : fee.organizationPolicies;
  const ownLive = own.filter((p) => p.effectiveStatus === 'ACTIVE');
  const pending = [...fee.eventPolicies, ...fee.organizationPolicies].filter(
    (p) => p.effectiveStatus === 'PENDING_APPROVAL' || p.deactivationRequest,
  );
  const scheduled = own.filter((p) => p.effectiveStatus === 'SCHEDULED');
  const noun = forEvent ? 'event' : 'organizer';

  return (
    <Card title={title} className={className}>
      <div className="space-y-4 text-brand-ui">
        {fee.isFree ? (
          <p className="text-text-secondary">
            Free event. Nothing is paid, so no platform fee or payment processing fee is charged,
            whatever policy exists.
          </p>
        ) : fee.currencies.length === 0 ? (
          <p className="text-text-secondary">
            {forEvent
              ? 'No paid tickets yet, so there is no fee to show.'
              : 'None of their events has a paid ticket yet, so there is no fee to show.'}{' '}
            {forEvent
              ? "An event policy wins over the organizer's, and both over the platform schedule."
              : 'An organizer policy applies to all their events, unless an event has its own.'}
          </p>
        ) : (
          <ul className="space-y-3">
            {fee.currencies.map((c) => (
              <li key={c.currency} className="rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium text-text-primary">{c.currency} sales</p>
                  <Badge tone={c.source === 'SCHEDULE' ? 'neutral' : 'info'}>
                    {c.source === 'SCHEDULE'
                      ? 'Schedule'
                      : c.source === 'EVENT'
                        ? 'Event policy'
                        : 'Organizer policy'}
                  </Badge>
                </div>
                <p className="mt-1 text-text-secondary">{feeSourceWords(c.source, noun)}</p>
                {c.policy && <PolicyLine policy={c.policy} />}
                {c.sample ? (
                  <p className="mt-2 text-text-secondary">
                    A {money(c.sample.subtotalMinor, c.currency)} ticket (the cheapest) pays a
                    platform fee of{' '}
                    <strong className="tabular-nums text-text-primary">
                      {money(c.sample.bookingFeeMinor, c.currency)}
                    </strong>
                    {c.sample.policyApplies &&
                    c.sample.scheduleBookingFeeMinor !== c.sample.bookingFeeMinor ? (
                      <>
                        {' '}
                        instead of the schedule&apos;s{' '}
                        <span className="tabular-nums">
                          {money(c.sample.scheduleBookingFeeMinor, c.currency)}
                        </span>
                      </>
                    ) : null}
                    . Payment processing (
                    <span className="tabular-nums">
                      {money(c.sample.paymentFeeMinor, c.currency)}
                    </span>
                    ) is a separate line and is never waived.
                  </p>
                ) : (
                  <p className="mt-2 text-status-warning">
                    No platform fee schedule covers {c.currency} here, so no fee can be shown.
                  </p>
                )}
                {c.feeScheduleVersion && c.source === 'SCHEDULE' && (
                  <p className="mt-1 text-brand-meta text-text-muted">
                    Schedule {c.feeScheduleVersion}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        {pending.length > 0 && (
          <div className="rounded-md border border-status-warning/40 bg-tint-warning p-3">
            <p className="font-medium text-text-primary">Waiting for a second administrator</p>
            <ul className="mt-1 space-y-1">
              {pending.map((p) => (
                <li key={p.id}>
                  <Link
                    href={`/admin/fee-policies?policy=${encodeURIComponent(p.id)}`}
                    className="text-action-primary underline-offset-4 hover:underline"
                  >
                    {p.deactivationRequest ? 'Switch off: ' : ''}
                    {termsLabel(p)} ({p.scope === 'EVENT' ? 'event' : 'organizer'})
                  </Link>
                  <span className="text-text-muted"> - not live until approved</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {scheduled.length > 0 && (
          <p className="text-text-secondary">
            {scheduled.length === 1 ? 'A policy is' : `${scheduled.length} policies are`} approved
            and starts later.
          </p>
        )}

        <p className="text-brand-meta text-text-muted">
          A change applies to new purchases only. Bookings already made keep the fee they were
          charged. Precedence: event, then organizer, then the platform schedule.
        </p>

        {access.mayEdit && !fee.isFree && (
          <div className="flex flex-wrap gap-2">
            {ownLive.length === 0 ? (
              <ButtonLink
                href={newWaiverHref(scope, targetId, fee.currencies[0]?.currency)}
                variant="outline"
                size="sm"
              >
                Exclude platform fee for this {noun}
              </ButtonLink>
            ) : (
              ownLive.map((p) => (
                <ButtonLink
                  key={p.id}
                  href={`/admin/fee-policies?policy=${encodeURIComponent(p.id)}&action=switch-off`}
                  variant="outline"
                  size="sm"
                >
                  {p.kind === 'WAIVE'
                    ? `Charge the platform fee again (${currencyScopeLabel(p.currency).toLowerCase()})`
                    : `Switch off this ${noun}'s policy`}
                </ButtonLink>
              ))
            )}
            <ButtonLink href="/admin/fee-policies" variant="ghost" size="sm">
              All fee policies
            </ButtonLink>
          </div>
        )}
        {access.mayEdit && !fee.isFree && (
          <p className="text-brand-meta text-text-muted">
            Each change shows its effect before you send it, needs a written reason, and goes live
            only when a second administrator approves it.
          </p>
        )}
      </div>
    </Card>
  );
}

function PolicyLine({ policy }: { policy: PlatformFeePolicyView }) {
  return (
    <p className="mt-1 flex flex-wrap items-center gap-2 text-text-primary">
      <Link
        href={`/admin/fee-policies?policy=${encodeURIComponent(policy.id)}`}
        className="text-action-primary underline-offset-4 hover:underline"
      >
        {termsLabel(policy)}
      </Link>
      <Badge tone={STATUS_TONE[policy.effectiveStatus]}>
        {STATUS_LABEL[policy.effectiveStatus]}
      </Badge>
      <span className="text-brand-meta text-text-muted">
        {currencyScopeLabel(policy.currency)}
        {policy.endsAt ? `, until ${new Date(policy.endsAt).toLocaleDateString('en-GB')}` : ''}
      </span>
    </p>
  );
}
