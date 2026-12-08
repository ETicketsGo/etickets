'use client';

import { useQuery } from '@tanstack/react-query';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import {
  api,
  Badge,
  Card,
  EmptyState,
  ErrorState,
  Input,
  MetricCard,
  PageHeader,
  Select,
  Skeleton,
  dateTime,
  errorMessage,
} from '@eticketsgo/web-kit';
import { OVERRIDE_LABEL, OVERRIDE_TONE } from '../live/seat-presentation';
import { localDayBounds } from '@/lib/zoned-time';

/**
 * Seat override history for a cinema — who withheld what, and why.
 *
 * Read from the audit log rather than reconstructed from current seat state. A seat blocked
 * and then released leaves no trace in the inventory at all, so a report built from live rows
 * would be blind to exactly the question it exists to answer.
 */
export default function OverrideReportPage() {
  const { id: cinemaId } = useParams<{ id: string }>();

  const cinemaQ = useQuery({
    queryKey: ['cinema', cinemaId],
    queryFn: () => api.cinemas.get(cinemaId),
  });
  /*
    The report window is expressed in the CINEMA's calendar, not the reader's. A finance user
    in London pulling "yesterday" for a Hyderabad venue must get the venue's yesterday, or the
    numbers straddle two trading days.
  */
  const timezone = cinemaQ.data?.timezone ?? null;

  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  // Default to the last seven days AT THE CINEMA, once its zone is known.
  useEffect(() => {
    if (!timezone || from) return;
    const at = (offsetDays: number) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(
        new Date(Date.now() + offsetDays * 86_400_000),
      );
    setFrom(at(-7));
    setTo(at(0));
  }, [timezone, from]);
  const [kindFilter, setKindFilter] = useState('');
  const [actorFilter, setActorFilter] = useState('');

  const reportQ = useQuery({
    queryKey: ['cinema', cinemaId, 'override-report', from, to, timezone],
    enabled: !!from && !!to && !!timezone,
    // From the first local midnight to the end of the last local day at the cinema. This asked
    // for UTC days, which cut a US cinema's evening off one day and onto the next.
    queryFn: () =>
      api.theaterOps.overrideReport(
        cinemaId,
        localDayBounds(from, timezone as string).from,
        localDayBounds(to, timezone as string).to,
      ),
  });

  const report = reportQ.data;

  // Filtering is client-side over an already-bounded window. The server caps at 500 and says
  // so; narrowing here does not hide that, because the banner is driven by the API's flag.
  const rows = useMemo(() => {
    if (!report) return [];
    return report.timeline.filter(
      (r) => (!kindFilter || r.kind === kindFilter) && (!actorFilter || r.actor === actorFilter),
    );
  }, [report, kindFilter, actorFilter]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Seat override history"
        description="Every manual seat action at this cinema, with who made it and why."
        breadcrumbs={[
          { label: 'Venues & seating', href: '/organizer/venues' },
          ...(cinemaQ.data
            ? [{ label: cinemaQ.data.name, href: `/organizer/cinemas/${cinemaId}` }]
            : []),
          { label: 'Override history' },
        ]}
      />

      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor="rep-from" className="mb-1 block text-brand-ui font-medium">
              From
            </label>
            <Input
              id="rep-from"
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="rep-to" className="mb-1 block text-brand-ui font-medium">
              To
            </label>
            <Input id="rep-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <label htmlFor="rep-kind" className="mb-1 block text-brand-ui font-medium">
              Reason type
            </label>
            <Select
              id="rep-kind"
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value)}
            >
              <option value="">All types</option>
              {Object.entries(OVERRIDE_LABEL).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="rep-actor" className="mb-1 block text-brand-ui font-medium">
              Operator
            </label>
            <Select
              id="rep-actor"
              value={actorFilter}
              onChange={(e) => setActorFilter(e.target.value)}
            >
              <option value="">All operators</option>
              {(report?.byOperator ?? []).map((o) => (
                <option key={o.actor} value={o.actor}>
                  {o.actor}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </Card>

      {reportQ.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : reportQ.isError ? (
        <ErrorState message={errorMessage(reportQ.error)} onRetry={() => void reportQ.refetch()} />
      ) : !report ? null : (
        <>
          {report.truncated ? (
            /*
              Never silent. A capped audit report that does not say so reads as "that is all
              that happened", which is the one impression it must never give.
            */
            <p role="status" className="rounded-md bg-status-warning/10 p-3 text-brand-ui">
              This window hit the server limit, so older entries are not shown. Narrow the date
              range to see them.
            </p>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <MetricCard label="Actions" value={String(report.totalActions)} />
            <MetricCard label="Seats withheld" value={String(report.seatsBlocked)} />
            <MetricCard label="Seats returned" value={String(report.seatsReleased)} />
          </div>

          {report.byKind.length > 0 ? (
            <Card title="By reason type">
              <div className="flex flex-wrap gap-2">
                {report.byKind.map((k) => (
                  <Badge key={k.kind} tone={OVERRIDE_TONE[k.kind]}>
                    {k.label}: {k.count}
                  </Badge>
                ))}
              </div>
            </Card>
          ) : null}

          {report.byReason.length > 0 ? (
            <Card title="Most common reasons">
              {/*
                Free text as entered. A fault recurring eleven times is a maintenance signal,
                not a data-entry problem, and normalising it away would hide that.
              */}
              <ul className="space-y-1 text-brand-ui">
                {report.byReason.slice(0, 8).map((r) => (
                  <li key={r.reason} className="flex justify-between gap-4">
                    <span className="truncate">{r.reason}</span>
                    <span className="tabular-nums text-text-muted">{r.count} seats</span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}

          <Card title="Timeline">
            {rows.length === 0 ? (
              <EmptyState
                title="No seat overrides in this window"
                hint="Widen the date range, or clear the filters."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-brand-ui">
                  <caption className="sr-only">Seat override actions, most recent first</caption>
                  <thead>
                    <tr className="border-b border-border text-left text-text-muted">
                      <th scope="col" className="py-2 pr-4 font-medium">
                        When
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Operator
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Action
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Show
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Screen
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Seats
                      </th>
                      <th scope="col" className="py-2 font-medium">
                        Reason
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={`${r.at}-${i}`} className="border-b border-border/50">
                        <td className="py-2 pr-4 whitespace-nowrap">
                          {/* At the cinema, like the date range above - not the reader's clock. */}
                          {dateTime(r.at, undefined, timezone ?? undefined)}
                        </td>
                        <td className="py-2 pr-4">{r.actor}</td>
                        <td className="py-2 pr-4">
                          {r.kind ? (
                            <Badge tone={OVERRIDE_TONE[r.kind]}>{OVERRIDE_LABEL[r.kind]}</Badge>
                          ) : (
                            <Badge tone="neutral">
                              {r.action === 'SHOW_SEATS_RELEASED_FORCED'
                                ? 'Released (forced)'
                                : 'Released'}
                            </Badge>
                          )}
                        </td>
                        <td className="py-2 pr-4">{r.movieTitle ?? '—'}</td>
                        <td className="py-2 pr-4">{r.screenName ?? '—'}</td>
                        <td className="py-2 pr-4 font-mono text-brand-meta">
                          {r.seats.length > 0 ? r.seats.join(', ') : r.seatCount}
                        </td>
                        <td className="py-2">{r.reason ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
