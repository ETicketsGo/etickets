'use client';

import {
  apiAssetUrl,
  Card,
  money,
  timeAtVenue,
  type EventReviewChange,
  type EventReviewState,
} from '@eticketsgo/web-kit';
import {
  groupChanges,
  imageComparison,
  isLongText,
  KIND_WORDS,
  recordedFieldWords,
  REVIEW_KIND_WORDS,
  statusMove,
  ticketComparison,
  type ImageSide,
} from '@/lib/review-changes';

/**
 * "Changes awaiting approval": what an approved event looked like when it was approved, what
 * the organizer proposes now, and every difference, grouped.
 *
 * Every marker says in words what happened (Added / Removed / Changed); colour only repeats it.
 * Organizer text is rendered as text, so React escapes it. Long text is folded and opens whole.
 */

const KIND_STYLE: Record<EventReviewChange['kind'], string> = {
  added: 'border-status-success/50 bg-status-success/10 text-status-success',
  removed: 'border-status-error/50 bg-status-error/10 text-status-error',
  modified: 'border-status-warning/50 bg-status-warning/10 text-status-warning',
};

function KindMarker({ kind }: { kind: EventReviewChange['kind'] }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-brand-label font-semibold ${KIND_STYLE[kind]}`}
    >
      {KIND_WORDS[kind]}
    </span>
  );
}

function Value({ text, long, side }: { text: string; long: boolean; side: 'Before' | 'After' }) {
  if (!long) return <span className="break-words">{text}</span>;
  const excerpt = text.length > 220 ? `${text.slice(0, 217).trimEnd()}...` : text;
  return (
    <details className="group">
      <summary className="cursor-pointer list-none break-words">
        {excerpt}{' '}
        {text.length > 220 && (
          <span className="whitespace-nowrap text-action-primary underline-offset-4 group-open:hidden hover:underline">
            Show all {text.length} characters ({side.toLowerCase()})
          </span>
        )}
      </summary>
      {text.length > 220 && (
        <p className="mt-2 whitespace-pre-wrap break-words rounded border border-border bg-background-subtle p-2">
          {text}
        </p>
      )}
    </details>
  );
}

function ChangeRow({ c }: { c: EventReviewChange }) {
  const long = isLongText(c);
  return (
    <li className="rounded-md border border-border p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <KindMarker kind={c.kind} />
        <span className="font-medium text-text-primary">{c.display.label}</span>
        {!c.reviewed && (
          <span className="text-brand-meta text-text-muted">(does not need review)</span>
        )}
      </div>
      <div className="grid grid-cols-1 gap-2 text-brand-ui sm:grid-cols-2">
        <div>
          <div className="text-brand-meta text-text-muted">Approved</div>
          <div className={c.kind === 'added' ? 'text-text-muted' : 'text-text-secondary'}>
            <Value text={c.display.before} long={long && c.kind !== 'added'} side="Before" />
          </div>
        </div>
        <div>
          <div className="text-brand-meta text-text-muted">Proposed</div>
          <div className={c.kind === 'removed' ? 'text-text-muted' : 'text-text-primary'}>
            <Value text={c.display.after} long={long && c.kind !== 'removed'} side="After" />
          </div>
        </div>
      </div>
    </li>
  );
}

function ImageTile({ side, label }: { side: ImageSide; label: string }) {
  const marker =
    side.status === 'added' ? (
      <KindMarker kind="added" />
    ) : side.status === 'removed' ? (
      <KindMarker kind="removed" />
    ) : null;
  return (
    <li className="relative">
      {side.path ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={apiAssetUrl(side.path) ?? undefined}
          alt={label}
          className="aspect-video w-full rounded-md border border-border object-cover"
        />
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md border border-dashed border-border p-2 text-center text-brand-meta text-text-muted">
          Removed after approval. The file is no longer stored.
        </div>
      )}
      {marker && <span className="absolute left-2 top-2">{marker}</span>}
    </li>
  );
}

export function EventChangesPanel({
  state,
  images,
  venue,
}: {
  state: EventReviewState;
  images: { id: string; path?: string | null }[];
  venue: Parameters<typeof timeAtVenue>[1];
}) {
  const groups = groupChanges(state.changes);
  const tickets = ticketComparison(state.approvedVersion, state.currentVersion);
  const pics = imageComparison(
    state.approvedVersion,
    state.currentVersion,
    images.map((i) => ({ id: i.id, path: i.path })),
  );
  const imagesChanged = state.changes.some((c) => c.group === 'media');
  const move = statusMove(state.submission?.previousStatus);
  const showTime = (iso: string) => timeAtVenue(iso, venue);

  return (
    <section id="changes" aria-label="Changes awaiting approval" className="min-w-0 lg:col-span-3">
      <Card title="Changes awaiting approval" className="border-action-primary/40">
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-brand-ui sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-text-muted">What is asked</dt>
              <dd className="text-text-primary">
                {REVIEW_KIND_WORDS[state.kind ?? ''] ?? state.kind}
              </dd>
            </div>
            {move && (
              <div>
                <dt className="text-text-muted">Status</dt>
                <dd className="text-text-primary">{move}</dd>
              </div>
            )}
            {state.submission && (
              <div>
                <dt className="text-text-muted">Sent</dt>
                <dd className="text-text-primary">
                  {showTime(state.submission.at)}
                  {state.submission.by?.name ? ` by ${state.submission.by.name}` : ''}
                </dd>
              </div>
            )}
            <div>
              <dt className="text-text-muted">Changed since approval</dt>
              <dd className="text-text-primary">
                {state.baseline.state === 'recorded'
                  ? state.changeCount === 0
                    ? 'Nothing'
                    : `${state.changeCount} ${state.changeCount === 1 ? 'change' : 'changes'}${
                        state.reviewedChangeCount !== state.changeCount
                          ? ` (${state.reviewedChangeCount} need review)`
                          : ''
                      }`
                  : 'Not known'}
              </dd>
            </div>
          </dl>

          {state.baseline.approvedAt && state.baseline.state === 'recorded' && (
            <p className="text-brand-meta text-text-muted">
              Compared with the version approved on {showTime(state.baseline.approvedAt)}.
            </p>
          )}

          {state.submission?.changedSinceSubmitted && (
            <p
              role="status"
              className="rounded-md border border-status-warning/50 bg-status-warning/10 p-3 text-brand-ui text-text-primary"
            >
              The organizer changed the event again after sending it. You are seeing the latest
              version, and that is the version your decision applies to.
            </p>
          )}

          {state.baseline.state === 'not_kept' && (
            <div className="rounded-md border border-border bg-background-subtle p-3 text-brand-ui text-text-primary">
              <p className="font-medium">The approved version of this event was not kept.</p>
              <p className="mt-1 text-text-secondary">
                It was approved before approved versions were recorded, so the earlier values cannot
                be shown.
                {state.recordedFields.length > 0
                  ? ` The history records that these were changed: ${recordedFieldWords(state.recordedFields).join(', ')}.`
                  : ' The history records no field changes since then.'}{' '}
                Review the full event details below. From this approval on, changes are shown value
                by value.
              </p>
            </div>
          )}

          {state.baseline.state === 'recorded' && state.changeCount === 0 && (
            <p className="text-brand-ui text-text-secondary">
              Nothing has changed since the last approval. Approving puts the same version back on
              sale.
            </p>
          )}

          {groups.map((g) => (
            <section key={g.group} aria-labelledby={`changes-${g.group}`}>
              <h3
                id={`changes-${g.group}`}
                className="mb-2 text-brand-ui font-semibold text-text-primary"
              >
                {g.title} <span className="font-normal text-text-muted">({g.changes.length})</span>
              </h3>
              <ul className="space-y-2">
                {g.changes
                  .filter((c) => c.group !== 'media')
                  .map((c, i) => (
                    <ChangeRow key={`${c.field}-${i}`} c={c} />
                  ))}
              </ul>
              {g.group === 'media' && imagesChanged && (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <div className="mb-1 text-brand-meta text-text-muted">Approved</div>
                    {pics.before.length === 0 ? (
                      <p className="text-brand-ui text-text-muted">No images</p>
                    ) : (
                      <ul className="grid grid-cols-2 gap-2">
                        {pics.before.map((p, i) => (
                          <ImageTile key={p.id} side={p} label={`Approved image ${i + 1}`} />
                        ))}
                      </ul>
                    )}
                  </div>
                  <div>
                    <div className="mb-1 text-brand-meta text-text-muted">Proposed</div>
                    {pics.after.length === 0 ? (
                      <p className="text-brand-ui text-text-muted">No images</p>
                    ) : (
                      <ul className="grid grid-cols-2 gap-2">
                        {pics.after.map((p, i) => (
                          <ImageTile
                            key={p.id}
                            side={p}
                            label={`Proposed image ${i + 1}${i === 0 ? ' (cover)' : ''}`}
                          />
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </section>
          ))}

          {state.approvedVersion &&
            tickets.length > 0 &&
            state.changes.some((c) => c.group === 'tickets') && (
              <section aria-labelledby="ticket-compare">
                <h3
                  id="ticket-compare"
                  className="mb-2 text-brand-ui font-semibold text-text-primary"
                >
                  Ticket prices and stock, approved and proposed
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[520px] text-brand-ui">
                    <thead className="text-left text-brand-meta text-text-muted">
                      <tr>
                        <th className="py-1 pr-3 font-normal">Ticket</th>
                        <th className="py-1 pr-3 font-normal">Price approved</th>
                        <th className="py-1 pr-3 font-normal">Price proposed</th>
                        <th className="py-1 pr-3 font-normal">Stock approved</th>
                        <th className="py-1 font-normal">Stock proposed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tickets.map((r) => (
                        <tr key={r.key} className="border-t border-border align-top">
                          <td className="py-1.5 pr-3">
                            <div className="text-text-primary">{r.name}</div>
                            <div className="text-brand-meta text-text-muted">
                              {showTime(r.session)}
                            </div>
                            {!r.before && <KindMarker kind="added" />}
                            {!r.after && <KindMarker kind="removed" />}
                          </td>
                          <td className="py-1.5 pr-3">
                            {r.before ? money(r.before.priceMinor, r.currency) : 'Not there'}
                          </td>
                          <td className={`py-1.5 pr-3 ${r.priceChanged ? 'font-semibold' : ''}`}>
                            {r.after ? money(r.after.priceMinor, r.currency) : 'Removed'}
                            {r.priceChanged && (
                              <span className="ml-1 text-brand-meta">(changed)</span>
                            )}
                          </td>
                          <td className="py-1.5 pr-3">
                            {r.before ? r.before.quantityTotal : 'Not there'}
                          </td>
                          <td className={`py-1.5 ${r.quantityChanged ? 'font-semibold' : ''}`}>
                            {r.after ? r.after.quantityTotal : 'Removed'}
                            {r.quantityChanged && (
                              <span className="ml-1 text-brand-meta">(changed)</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="mt-1 text-brand-meta text-text-muted">
                  Bookings already made keep the price they were sold at. Stock can never be set
                  below what is already sold or held.
                </p>
              </section>
            )}

          <p className="text-brand-meta text-text-muted">
            The full event, as proposed, is below. Your decision applies to exactly the version
            shown here.
          </p>
        </div>
      </Card>
    </section>
  );
}
