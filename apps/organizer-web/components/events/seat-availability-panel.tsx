'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import {
  api,
  Badge,
  Button,
  Card,
  Dialog,
  ErrorState,
  SegmentedControl,
  Skeleton,
  Toggle,
  errorMessage,
  useToast,
  type EventSeatAvailabilityBody,
  type EventSession,
  type LiveSeat,
  type SeatCounts,
} from '@eticketsgo/web-kit';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  ACTION_FOR_STATE,
  availState,
  barParts,
  extrasLine,
  restrictedMessage,
  resultMessage,
  seatedDates,
  summaryItems,
  type AvailState,
} from '@/components/events/seat-availability-model';

type Scope = 'ALL' | 'ONE';
type Target = EventSeatAvailabilityBody['target'];
type Pick = 'ON' | 'CLOSED' | 'HIDDEN';

const OPTIONS: { value: Pick; label: string }[] = [
  { value: 'ON', label: 'On sale' },
  { value: 'CLOSED', label: 'Closed' },
  { value: 'HIDDEN', label: 'Hidden' },
];
const BAR_TONE: Record<string, string> = {
  onSale: 'bg-status-success',
  sold: 'bg-action-primary',
  closed: 'bg-status-warning',
  hidden: 'bg-border-strong',
};

/**
 * "What is on sale": per event, which parts of the room buyers can book.
 *
 * Reads one date's counts and sends changes to the event's availability endpoint, for every
 * upcoming date or just the chosen one. Sold and held seats never change; the server says how
 * many it left alone and the toast repeats it. The venue layout itself is never edited here.
 */
export function SeatAvailabilityPanel({
  eventId,
  sessions,
  whenLabel,
}: {
  eventId: string;
  sessions: EventSession[];
  whenLabel: (s: EventSession) => string;
}) {
  const dates = useMemo(() => seatedDates(sessions, Date.now()), [sessions]);
  const [chosen, setChosen] = useState<string>('');
  const [scope, setScope] = useState<Scope>('ALL');
  const [open, setOpen] = useState<string | null>(null);
  const [picking, setPicking] = useState<string | null>(null);
  const sessionId = chosen || dates[0]?.id || '';
  const qc = useQueryClient();
  const toast = useToast();

  const q = useQuery({
    queryKey: ['seat-availability', eventId, sessionId],
    queryFn: () => api.theaterOps.eventSeatAvailability(eventId, sessionId),
    enabled: !!sessionId,
  });

  const save = useMutation({
    mutationFn: (v: {
      action: EventSeatAvailabilityBody['action'];
      target: Target;
      restricted?: boolean;
    }) =>
      api.theaterOps.setEventSeatAvailability(eventId, {
        action: v.action,
        target: v.target,
        ...(scope === 'ONE' ? { sessionIds: [sessionId] } : {}),
      }),
    onSuccess: (r, v) => {
      toast.push(
        v.restricted !== undefined ? restrictedMessage(v.restricted, r) : resultMessage(r),
        'success',
      );
      qc.invalidateQueries({ queryKey: ['seat-availability', eventId] });
      qc.invalidateQueries({ queryKey: ['live-seat-map'] });
    },
  });
  const busy = save.isPending;
  const change = (pick: Pick, target: Target) =>
    save.mutate({ action: ACTION_FOR_STATE[pick], target });

  if (dates.length === 0) return null;
  const t = q.data?.totals;
  const extras = t ? extrasLine(t) : '';

  return (
    <Card padding="lg" className="space-y-5">
      <section aria-labelledby="avail-title" className="space-y-5">
        <div className="max-w-prose">
          <h2 id="avail-title" className="text-brand-title font-semibold text-text-primary">
            What is on sale
          </h2>
          <p className="mt-1 text-brand-ui text-text-secondary">
            Closed seats show as not available to buyers. Hidden seats are not shown at all. Sold
            seats keep their tickets.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          {dates.length > 1 ? (
            <label className="block min-w-0 text-brand-meta text-text-secondary">
              Date to look at
              <select
                value={sessionId}
                onChange={(e) => setChosen(e.target.value)}
                className="mt-1 block h-10 w-full rounded-md border border-border-input bg-background-surface px-3 text-brand-ui text-text-primary"
              >
                {dates.map((s) => (
                  <option key={s.id} value={s.id}>
                    {whenLabel(s)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-brand-ui text-text-secondary">{whenLabel(dates[0]!)}</p>
          )}
          <div>
            <p className="mb-1 text-brand-meta text-text-secondary">Apply to</p>
            <SegmentedControl<Scope>
              label="Apply changes to"
              value={scope}
              onChange={setScope}
              options={[
                { value: 'ALL', label: 'All upcoming dates' },
                { value: 'ONE', label: 'This date only' },
              ]}
            />
          </div>
        </div>

        {save.isError ? (
          <p role="alert" className="rounded-md bg-tint-error p-3 text-brand-ui text-status-error">
            {errorMessage(save.error)}
          </p>
        ) : null}

        {q.isLoading ? <Skeleton className="h-48 w-full" /> : null}
        {q.isError ? (
          <ErrorState
            message="We could not load the seats for this date."
            onRetry={() => q.refetch()}
          />
        ) : null}

        {q.data && t ? (
          <>
            <dl
              aria-label="Seats on this date"
              className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7"
            >
              {summaryItems(t).map((i) => (
                <div key={i.key} className="rounded-lg bg-background-subtle px-3 py-2.5">
                  <dt className="text-brand-meta text-text-muted">{i.label}</dt>
                  <dd
                    className="text-brand-title font-semibold text-text-primary"
                    data-testid={`avail-${i.key}`}
                  >
                    {i.value}
                  </dd>
                </div>
              ))}
            </dl>
            {extras ? <p className="text-brand-meta text-text-muted">Includes {extras}.</p> : null}

            {t.restrictedView > 0 ? (
              <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
                <div className="min-w-0">
                  <p className="text-brand-ui font-medium text-text-primary">
                    Sell restricted-view seats ({t.restrictedView})
                  </p>
                  <p className="text-brand-meta text-text-muted">
                    Buyers are told about the view before they pay.
                  </p>
                </div>
                <Toggle
                  aria-label="Sell restricted-view seats"
                  checked={t.restrictedViewOnSale > 0}
                  disabled={busy}
                  onChange={(on) =>
                    save.mutate({
                      action: on ? 'OPEN' : 'CLOSE',
                      target: { restrictedView: true },
                      restricted: on,
                    })
                  }
                />
              </div>
            ) : null}

            <ul
              className="divide-y divide-border rounded-lg border border-border"
              aria-label="Sections"
            >
              {q.data.sections.map((s) => {
                const expanded = open === s.name;
                return (
                  <li key={s.name} className="p-4">
                    <SectionLine
                      name={s.name}
                      detail={s.tier}
                      counts={s}
                      busy={busy}
                      expanded={expanded}
                      onToggle={() => setOpen(expanded ? null : s.name)}
                      onPick={(p) => change(p, { sections: [s.name] })}
                    />
                    {expanded ? (
                      <div className="mt-4 space-y-3 border-l-2 border-border pl-4">
                        {s.rows.map((r) => (
                          <SectionLine
                            key={r.label}
                            small
                            name={`Row ${r.label}`}
                            counts={r}
                            busy={busy}
                            onPick={(p) => change(p, { rows: [{ section: s.name, row: r.label }] })}
                          />
                        ))}
                        <Button
                          variant="outline"
                          onClick={() => setPicking(s.name)}
                          disabled={busy}
                        >
                          Pick seats
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </section>

      {picking ? (
        <PickSeatsDialog
          section={picking}
          sessionId={sessionId}
          busy={busy}
          onClose={() => setPicking(null)}
          onApply={(p, seats) => {
            change(p, { seats });
            setPicking(null);
          }}
        />
      ) : null}
    </Card>
  );
}

function SectionLine({
  name,
  detail,
  counts,
  busy,
  small,
  expanded,
  onToggle,
  onPick,
}: {
  name: string;
  detail?: string | null;
  counts: SeatCounts;
  busy: boolean;
  small?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  onPick: (p: Pick) => void;
}) {
  const state: AvailState = availState(counts);
  const parts = barParts(counts).filter((p) => p.pct > 0);
  return (
    <div className="grid grid-cols-1 items-center gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,10rem)_auto]">
      <div className="flex min-w-0 items-center gap-2">
        {onToggle ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-label={`${expanded ? 'Hide' : 'Show'} rows of ${name}`}
            className="rounded-md p-1 text-text-secondary hover:bg-background-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
        ) : null}
        <div className="min-w-0">
          <p
            className={`truncate font-medium text-text-primary ${small ? 'text-brand-meta' : 'text-brand-ui'}`}
          >
            {name}
          </p>
          <p className="text-brand-meta text-text-muted">
            {detail ? `${detail} - ` : ''}
            {counts.onSale} on sale of {counts.physical}
          </p>
        </div>
        {state === 'MIXED' ? <Badge tone="warning">Partly closed</Badge> : null}
        {state === 'LOCKED' ? <Badge>All sold or held</Badge> : null}
      </div>
      <div
        className="flex h-2 w-full overflow-hidden rounded-full bg-background-subtle"
        role="img"
        aria-label={`${counts.onSale} on sale, ${counts.sold} sold, ${counts.closed} closed, ${counts.hidden} hidden`}
      >
        {parts.map((p) => (
          <span key={p.key} className={BAR_TONE[p.key]} style={{ width: `${p.pct}%` }} />
        ))}
      </div>
      <div className={busy || state === 'LOCKED' ? 'pointer-events-none opacity-60' : ''}>
        <SegmentedControl<Pick | 'MIXED' | 'LOCKED'>
          label={`${name} availability`}
          value={state}
          onChange={(v) => (v === 'MIXED' || v === 'LOCKED' ? undefined : onPick(v))}
          options={OPTIONS}
        />
      </div>
    </div>
  );
}

function PickSeatsDialog({
  section,
  sessionId,
  busy,
  onClose,
  onApply,
}: {
  section: string;
  sessionId: string;
  busy: boolean;
  onClose: () => void;
  onApply: (p: Pick, seats: { section: string; row: string; seat: string }[]) => void;
}) {
  const map = useQuery({
    queryKey: ['live-seat-map', sessionId],
    queryFn: () => api.theaterOps.liveSeatMap(sessionId),
  });
  const [picked, setPicked] = useState<Map<string, { section: string; row: string; seat: string }>>(
    new Map(),
  );
  const rows = map.data?.sections.find((s) => s.name === section)?.rows ?? [];
  const toggle = (row: string, seat: LiveSeat) =>
    setPicked((m) => {
      const n = new Map(m);
      if (n.has(seat.seatId)) n.delete(seat.seatId);
      else n.set(seat.seatId, { section, row, seat: seat.label });
      return n;
    });
  const list = [...picked.values()];
  const stateOf = (s: LiveSeat) =>
    s.overrideKind === 'CLOSED' ? 'Closed' : s.overrideKind === 'HIDDEN' ? 'Hidden' : '';

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Pick seats in ${section}`}
      description="Choose seats, then close, hide or open them. Sold and held seats cannot be changed."
      size="lg"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="outline"
            disabled={busy || list.length === 0}
            onClick={() => onApply('ON', list)}
          >
            Open {list.length || ''}
          </Button>
          <Button
            variant="outline"
            disabled={busy || list.length === 0}
            onClick={() => onApply('CLOSED', list)}
          >
            Close {list.length || ''}
          </Button>
          <Button disabled={busy || list.length === 0} onClick={() => onApply('HIDDEN', list)}>
            Hide {list.length || ''}
          </Button>
        </div>
      }
    >
      {map.isLoading ? <Skeleton className="h-40 w-full" /> : null}
      {map.isError ? (
        <ErrorState message="We could not load the seats." onRetry={() => map.refetch()} />
      ) : null}
      <div className="max-h-[60vh] space-y-3 overflow-auto">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center gap-2">
            <span className="w-10 shrink-0 text-brand-meta text-text-muted">{r.label}</span>
            <div className="flex flex-wrap gap-1">
              {r.seats
                .filter((s) => s.kind !== 'GAP')
                .map((s) => {
                  const locked = s.status === 'SOLD' || s.status === 'HELD';
                  const on = picked.has(s.seatId);
                  const st = stateOf(s);
                  return (
                    <button
                      key={s.seatId}
                      type="button"
                      disabled={locked}
                      aria-pressed={on}
                      aria-label={`Row ${r.label} seat ${s.label}${st ? `, ${st}` : ''}${locked ? ', sold or held' : ''}`}
                      onClick={() => toggle(r.label, s)}
                      className={`h-8 min-w-8 rounded-md border px-1 text-brand-meta focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                        on
                          ? 'border-action-primary bg-action-primary text-white'
                          : locked
                            ? 'border-border bg-background-subtle text-text-muted opacity-50'
                            : st
                              ? 'border-status-warning/50 bg-tint-warning text-status-warning'
                              : 'border-border bg-background-surface text-text-secondary hover:border-border-strong'
                      }`}
                    >
                      {s.label}
                    </button>
                  );
                })}
            </div>
          </div>
        ))}
      </div>
    </Dialog>
  );
}
