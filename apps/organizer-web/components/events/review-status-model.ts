import type { EventReviewChange, EventReviewState } from '@eticketsgo/web-kit';

/**
 * What the organizer is told about review, from the API's review state. Pure, so each case is
 * tested without rendering:
 *
 *  - in review: what kind of review, since when, and the changes the team is looking at;
 *  - paused with changes: which changes will need review if they resume now;
 *  - after a decision: approved or not, when, and the reviewer's note.
 *
 * Nothing here says an event is on sale; the stage and sales line at the top of the page do.
 */
export interface ReviewStatusView {
  tone: 'info' | 'warning' | 'success' | 'danger';
  heading: string;
  lines: string[];
  changes: {
    label: string;
    kind: EventReviewChange['kind'];
    before: string;
    after: string;
    reviewed: boolean;
  }[];
  changesHeading: string | null;
  /** Field names only, for an event whose approved values were never kept. */
  namedOnly: string[];
  decision: { outcome: string; note: string | null; at: string } | null;
}

const KIND_SENTENCE: Record<string, string> = {
  NEW: 'Your event is with the platform team for its first review.',
  CHANGES: 'Your changes to this approved event are with the platform team.',
  RESUME: 'You asked to put this event back on sale. The platform team is checking it.',
  RESUME_WITH_CHANGES:
    'You changed this event while it was paused, so the changes are with the platform team before it goes back on sale.',
};

const FIELD_WORDS: Record<string, string> = {
  title: 'Title',
  category: 'Category',
  typeLabel: 'Event type',
  description: 'Description',
  venueId: 'Venue',
  refundPolicy: 'Refund policy',
  refundsEnabled: 'Refunds offered',
  refundCutoffHours: 'Refund deadline',
  feeMode: 'Who pays the fees',
  isFree: 'Free event',
  ageLimit: 'Age limit',
  termsAndConditions: 'Terms and conditions',
  artists: 'Artists',
  taxCategory: 'Tax classification',
};

const row = (c: EventReviewChange) => ({
  label: c.display.label,
  kind: c.kind,
  before: c.display.before,
  after: c.display.after,
  reviewed: c.reviewed,
});

function decisionOf(state: EventReviewState): ReviewStatusView['decision'] {
  const d = state.lastDecision;
  if (!d) return null;
  return {
    outcome:
      d.decision === 'REJECTED'
        ? 'Not approved'
        : d.decision === 'AUTO_APPROVED'
          ? 'Published without review (your organization is trusted to publish)'
          : 'Approved',
    note: d.note,
    at: d.at,
  };
}

export function reviewStatusView(
  state: EventReviewState | undefined,
  when: (iso: string) => string,
): ReviewStatusView | null {
  if (!state) return null;
  const decision = decisionOf(state);

  if (state.status === 'UNDER_REVIEW') {
    const lines = [KIND_SENTENCE[state.kind ?? 'NEW'] ?? KIND_SENTENCE.NEW];
    if (state.submission) lines.push(`Sent ${when(state.submission.at)}.`);
    lines.push(
      'Tickets stay off sale until it is approved. You will get an email with the decision.',
    );
    if (state.submission?.changedSinceSubmitted)
      lines.push('You changed it again after sending it. The team reviews the latest version.');
    const show = state.kind === 'CHANGES' || state.kind === 'RESUME_WITH_CHANGES';
    return {
      tone: 'info',
      heading: 'In review',
      lines,
      changes: show ? state.changes.map(row) : [],
      changesHeading:
        show && state.changes.length > 0
          ? `What the team is reviewing (${state.changes.length})`
          : null,
      namedOnly:
        show && state.baseline.state === 'not_kept'
          ? state.recordedFields.map((f) => FIELD_WORDS[f] ?? f)
          : [],
      decision: null,
    };
  }

  if (state.status === 'PAUSED' && state.pendingOnResume?.needsReview) {
    const changes = state.pendingOnResume.changes.map(row);
    return {
      tone: 'warning',
      heading: 'These changes need review',
      lines: [
        'You changed details the platform team checks while this event was paused. When you resume, it goes to them first and stays off sale until they approve it.',
        'Undo a change to skip review for it.',
      ],
      changes,
      changesHeading: changes.length > 0 ? `Changes since you paused (${changes.length})` : null,
      namedOnly: [],
      decision,
    };
  }

  if (decision && (state.status === 'DRAFT' || decision.note)) {
    return {
      tone: decision.outcome === 'Not approved' ? 'danger' : 'success',
      heading: decision.outcome === 'Not approved' ? 'Not approved' : 'Last review',
      lines:
        decision.outcome === 'Not approved'
          ? [
              'Make the changes the team asked for, then send it again. It stays off sale until then.',
            ]
          : [],
      changes: [],
      changesHeading: null,
      namedOnly: [],
      decision,
    };
  }
  return null;
}
