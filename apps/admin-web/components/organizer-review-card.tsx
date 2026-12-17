'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Badge,
  Button,
  Card,
  Textarea,
  useToast,
  errorMessage,
  dateOnly,
  type Organization,
} from '@eticketsgo/web-kit';
import type { ApplicationItemState, ApplicationRequirement } from '@eticketsgo/shared-types';
import { CountryLabel } from './country-filter';
import { statusWords } from '../lib/words';

/**
 * Approve or reject an organizer, with what the decision rests on in front of the reviewer.
 *
 * ── WHAT WAS WRONG WITH IT ─────────────────────────────────────────────────────────
 * Walked on QA (2026-10-15) as a reviewer approving a brand-new organizer:
 *
 *  - The card was a note box and two buttons. Who the organizer says they are (legal name, what
 *    they registered as, where) sat a screen further down inside an edit form, and the API's
 *    review signals - how old the owner's account is, other organizations the same person
 *    registered, look-alike names already on the platform - were never shown anywhere.
 *  - Reject went through with an empty note. The organizer is emailed the note as the reason,
 *    so an empty one tells them "no" and nothing they can fix.
 *  - The API refuses an approval with no declared identity and offers an override on the
 *    record. The console had no way to give that reason, so the refusal was a dead end.
 *  - After a decision the card said "This organizer is approved." and nothing about it.
 */
const REQUIREMENT_WORDS: Record<ApplicationRequirement, string> = {
  APPROVAL: 'Needed for approval',
  PAID_SALES: 'Needed for paid tickets',
  RECOMMENDED: 'Recommended',
};
const ITEM_WORDS: Record<ApplicationItemState, string> = {
  DONE: 'Given',
  MISSING: 'Missing',
  PENDING_VERIFICATION: 'Being checked',
  NEEDS_CORRECTION: 'Correction asked',
  NOT_NEEDED: 'Not needed',
};
const ITEM_TONE: Record<
  ApplicationItemState,
  'success' | 'warning' | 'info' | 'error' | 'neutral'
> = {
  DONE: 'success',
  MISSING: 'warning',
  PENDING_VERIFICATION: 'info',
  NEEDS_CORRECTION: 'error',
  NOT_NEEDED: 'neutral',
};

export function OrganizerReviewCard({ org }: { org: Organization }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState('');
  const [override, setOverride] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const pending = org.status === 'PENDING';

  const signals = useQuery({
    queryKey: ['admin', 'organizer-review-signals', org.id],
    queryFn: () => api.admin.organizerReviewSignals(org.id),
    enabled: pending,
  });
  // The organizer's own checklist, every item with what is on file: the one review screen.
  const application = useQuery({
    queryKey: ['admin', 'organizer-application', org.id],
    queryFn: () => api.admin.organizerApplication(org.id),
    enabled: pending,
  });
  // Items the reviewer is asking to be corrected, with what to change.
  const [asks, setAsks] = useState<Record<string, string>>({});
  const asked = Object.entries(asks).filter(([, note]) => note.trim().length > 0);
  const corrections = useMutation({
    mutationFn: () =>
      api.admin.requestOrganizerCorrections(
        org.id,
        asked.map(([key, note]) => ({ key, note: note.trim() })),
      ),
    onSuccess: () => {
      toast.push(
        `Sent. ${org.name} has been emailed each item to correct, with a link to fix it.`,
        'success',
      );
      setAsks({});
      qc.invalidateQueries({ queryKey: ['admin', 'organizer-application', org.id] });
      qc.invalidateQueries({ queryKey: ['admin', 'organizers'] });
      qc.invalidateQueries({ queryKey: ['admin', 'dashboard'] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const missing = signals.data?.identity.missing ?? [];

  const review = useMutation({
    mutationFn: (decision: 'APPROVE' | 'REJECT') =>
      api.admin.reviewOrganizer(
        org.id,
        decision,
        note.trim() || undefined,
        decision === 'APPROVE' && missing.length > 0 ? override.trim() : undefined,
      ),
    onSuccess: (_res, decision) => {
      toast.push(
        decision === 'APPROVE'
          ? `${org.name} is approved. They have been told and can now put events up for review.`
          : `${org.name} is rejected. They have been sent your reason.`,
        'success',
      );
      setRejecting(false);
      qc.invalidateQueries({ queryKey: ['org', org.id] });
      /*
        The organizers list and the dashboard's counts show this status too. Refreshing only
        this page left the organizer listed as pending on the screen the reviewer goes back to.
      */
      qc.invalidateQueries({ queryKey: ['admin', 'organizers'] });
      qc.invalidateQueries({ queryKey: ['admin', 'dashboard'] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  if (!pending) {
    return (
      <Card title="Review">
        <p className="text-brand-ui text-text-secondary">
          {org.status === 'APPROVED'
            ? 'Approved. They can sell once each event is approved.'
            : org.status === 'SUSPENDED'
              ? 'Suspended. Their checkout is refused until somebody reinstates them below.'
              : org.status === 'REJECTED'
                ? 'Rejected. They cannot sell.'
                : `${statusWords(org.status)}.`}
        </p>
        <p className="mt-2 text-brand-meta text-text-muted">
          Who decided, and why, is in the audit log for this organizer.
        </p>
      </Card>
    );
  }

  const app = application.data;
  const submitted = app?.stage === 'UNDER_REVIEW';
  const ageDays = signals.data?.owner?.accountAgeDays;
  const others = signals.data?.otherOrganizationsByOwner ?? [];
  const lookAlikes = signals.data?.nameCollisions ?? [];
  const overrideReady = missing.length === 0 || override.trim().length >= 10;

  return (
    <Card
      title="Application review"
      action={
        app ? (
          <Badge
            tone={submitted ? 'info' : app.stage === 'ACTION_REQUIRED' ? 'warning' : 'neutral'}
          >
            {app.stageLabel}
          </Badge>
        ) : undefined
      }
    >
      <div className="space-y-4" data-testid="application-review">
        {app && (
          <p className="text-brand-ui text-text-secondary">
            {submitted
              ? `Submitted ${app.submittedForReviewAt ? dateOnly(app.submittedForReviewAt) : ''}. Everything approval needs is below; ask for a correction on any item, or decide.`
              : app.stage === 'ACTION_REQUIRED'
                ? `You asked for corrections${app.correctionsRequestedAt ? ` on ${dateOnly(app.correctionsRequestedAt)}` : ''}. It is their turn; they come back to the queue when they resubmit.`
                : 'They have not submitted yet, so this is not in your queue. You can still decide now as Super Admin.'}
          </p>
        )}
        {app && (
          <div className="overflow-x-auto">
            <table className="w-full text-brand-ui">
              <thead>
                <tr className="text-left text-brand-meta text-text-muted">
                  <th className="py-1 pr-3 font-medium">Item</th>
                  <th className="py-1 pr-3 font-medium">On file</th>
                  <th className="py-1 pr-3 font-medium">State</th>
                  <th className="py-1 font-medium">Ask to correct</th>
                </tr>
              </thead>
              <tbody>
                {app.items.map((item) => {
                  const asking = item.key in asks;
                  return (
                    <tr
                      key={item.key}
                      className="border-t border-border align-top"
                      data-testid={`review-item-${item.key}`}
                    >
                      <td className="py-2 pr-3">
                        <p className="font-medium text-text-primary">{item.title}</p>
                        <p className="text-brand-meta text-text-muted">
                          {REQUIREMENT_WORDS[item.requirement]}
                        </p>
                      </td>
                      <td className="max-w-xs break-words py-2 pr-3 text-text-primary">
                        {item.summary ?? <span className="text-text-muted">Not given</span>}
                        {item.note ? (
                          <p className="text-brand-meta text-status-warning">Asked: {item.note}</p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3">
                        <Badge tone={ITEM_TONE[item.state]}>{ITEM_WORDS[item.state]}</Badge>
                      </td>
                      <td className="min-w-[12rem] py-2">
                        <label className="flex items-center gap-2 text-brand-meta text-text-secondary">
                          <input
                            type="checkbox"
                            checked={asking}
                            onChange={(e) =>
                              setAsks((prev) => {
                                const next = { ...prev };
                                if (e.target.checked) next[item.key] = '';
                                else delete next[item.key];
                                return next;
                              })
                            }
                          />
                          Ask
                        </label>
                        {asking && (
                          <Textarea
                            id={`correct-${item.key}`}
                            label="What should they change?"
                            rows={2}
                            value={asks[item.key]}
                            onChange={(e) =>
                              setAsks((prev) => ({ ...prev, [item.key]: e.target.value }))
                            }
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {app && (
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-brand-meta text-text-secondary">
              <input
                type="checkbox"
                checked={'other' in asks}
                onChange={(e) =>
                  setAsks((prev) => {
                    const next = { ...prev };
                    if (e.target.checked) next.other = '';
                    else delete next.other;
                    return next;
                  })
                }
              />
              Add a general note to the corrections
            </label>
            {'other' in asks && (
              <Textarea
                id="correct-other"
                label="General note"
                rows={2}
                value={asks.other}
                onChange={(e) => setAsks((prev) => ({ ...prev, other: e.target.value }))}
              />
            )}
            <Button
              variant="secondary"
              loading={corrections.isPending}
              disabled={corrections.isPending || asked.length === 0}
              onClick={() => corrections.mutate()}
            >
              {asked.length === 0
                ? 'Ask for corrections'
                : `Ask for ${asked.length} correction${asked.length === 1 ? '' : 's'}`}
            </Button>
          </div>
        )}

        <div className="space-y-2 text-brand-ui">
          <p className="font-medium text-text-primary">Who they say they are</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt className="text-text-muted">Legal name</dt>
            <dd className="text-text-primary">{org.legalName || 'Not given'}</dd>
            <dt className="text-text-muted">Registered as</dt>
            <dd className="text-text-primary">{org.legalEntityType || 'Not given'}</dd>
            <dt className="text-text-muted">Country</dt>
            <dd className="text-text-primary">
              {org.registeredCountry ? (
                <CountryLabel stored={org.registeredCountry} />
              ) : (
                'Not given'
              )}
            </dd>
          </dl>
          {missing.length > 0 ? (
            <p className="text-brand-meta text-status-warning">
              Missing: {missing.join(', ')}. Approval needs these. Ask them to add them under
              Settings, or approve below with a written reason.
            </p>
          ) : signals.data ? (
            <p className="text-brand-meta text-text-muted">
              Approval needs these three, and they are all given. A tax number is not needed.
            </p>
          ) : null}
        </div>

        {signals.data && (
          <ul className="space-y-1 text-brand-meta text-text-secondary">
            {ageDays !== undefined && (
              <li>
                Owner account made{' '}
                {ageDays === 0 ? 'today' : `${ageDays} day${ageDays === 1 ? '' : 's'} ago`}
                {signals.data.owner?.emailDomain
                  ? `, email at ${signals.data.owner.emailDomain}`
                  : ''}
                .
              </li>
            )}
            {others.length > 0 ? (
              <li>
                <Badge tone="warning">Same owner</Badge>{' '}
                {others.map((o) => `${o.name} (${statusWords(o.status).toLowerCase()})`).join(', ')}
              </li>
            ) : (
              <li>The owner has no other organization here.</li>
            )}
            {lookAlikes.length > 0 ? (
              <li>
                <Badge tone="warning">Similar name</Badge>{' '}
                {lookAlikes
                  .map((o) => `${o.name} (${statusWords(o.status).toLowerCase()})`)
                  .join(', ')}
              </li>
            ) : (
              <li>No other organization has a name like this.</li>
            )}
          </ul>
        )}

        <Textarea
          id="note"
          label={rejecting ? 'Why are you rejecting them?' : 'Note (optional)'}
          hint={
            rejecting
              ? 'Sent to the organizer as the reason. Say what they would need to change.'
              : 'Sent to the organizer with the decision.'
          }
          rows={3}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />

        {missing.length > 0 && !rejecting && (
          <Textarea
            id="override"
            label="Reason to approve without these"
            hint="At least 10 characters. Recorded in the audit log with your name."
            rows={2}
            value={override}
            onChange={(e) => setOverride(e.target.value)}
          />
        )}

        {rejecting ? (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="danger"
              loading={review.isPending}
              disabled={review.isPending || note.trim().length === 0}
              onClick={() => review.mutate('REJECT')}
            >
              Reject and send reason
            </Button>
            <Button variant="outline" onClick={() => setRejecting(false)}>
              Back
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              loading={review.isPending && review.variables === 'APPROVE'}
              disabled={review.isPending || !overrideReady}
              onClick={() => review.mutate('APPROVE')}
            >
              Approve
            </Button>
            <Button variant="danger" disabled={review.isPending} onClick={() => setRejecting(true)}>
              Reject
            </Button>
          </div>
        )}
        <p className="text-brand-meta text-text-muted">
          Registered {dateOnly(org.createdAt)}. Approving lets them submit events; each event is
          still reviewed before it sells, unless you turn that off below.
        </p>
      </div>
    </Card>
  );
}
