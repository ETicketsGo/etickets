'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Pagination,
  PageHeader,
  Select,
  Skeleton,
  type AuditFilters,
  type AuditRow,
  useAuthUser,
  zoneShortName,
} from '@eticketsgo/web-kit';
import { viewerTimeZone } from '@eticketsgo/shared-types';
import { accountContactText } from '../../../components/account-contact';
import { holds } from '../../../lib/capabilities';
import { FilterBar, useFilterDescription, useUrlFilters } from '../../../components/list-filters';

/**
 * The audit log, with a way in.
 *
 * ── WHY THE FLAT LIST WAS THE PROBLEM ──────────────────────────────────────────────
 * Every privileged action on the platform, twenty rows to a page, newest first, filtered only by
 * action name. Correct and unusable: a confirmed booking in Vijayawada sat between a fee rule
 * change and a check-in in Hyderabad, and answering "what did this organizer do last week" meant
 * paging through everything that was not them.
 *
 * So the page opens on WHO rather than on WHAT. The panel lists the organizers active in the
 * window with a count each, grouped by the country they are registered in, and picking one
 * filters the list. The entries themselves are still one row per action - grouping them away
 * would destroy the record the log exists to keep - but they are now grouped under the day they
 * happened on, which is how somebody reads a log.
 *
 * ── WHAT THE COUNTRY HERE IS, AND IS NOT ───────────────────────────────────────────
 * The organizer's registered country. An audit row records an action, not a sale, so it has no
 * place of supply; nothing financial is derived from this grouping and the money reports do not
 * read it.
 */
/** Shown instead of the log to somebody without the duty. ASCII only. */
const NO_AUDIT_ACCESS =
  'You do not have access to this page. Reading the audit log needs the See the audit log duty.';

const ISO = (d: Date) => d.toISOString().slice(0, 10);
const TODAY = ISO(new Date());
const THIRTY_DAYS_AGO = ISO(new Date(Date.now() - 30 * 86_400_000));

/*
  The reader's own calendar day. Entries were grouped by their UTC date and timed on the
  reader's clock, so in Denver an entry at 7 pm sat under the next day's heading.
*/
const localDay = (at: Date | string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: viewerTimeZone() }).format(new Date(at));

/** A heading a person recognises: "Today", "Yesterday", then the date. */
function dayHeading(day: string): string {
  if (day === localDay(new Date())) return 'Today';
  if (day === localDay(new Date(Date.now() - 86_400_000))) return 'Yesterday';
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * "Ticket checked in", not "TICKET CHECKED IN".
 *
 * `titleCase` only replaces the underscores, so every action shouted in capitals - forty rows of
 * it down one column. An action is a sentence about something that happened, and it is read as
 * one.
 */
function actionLabel(action: string): string {
  const words = action.toLowerCase().split('_').filter(Boolean);
  if (words.length === 0) return action;
  return [words[0][0].toUpperCase() + words[0].slice(1), ...words.slice(1)].join(' ');
}

/** "7:05 pm MDT": the reader's clock, named, like every other recorded time in the console. */
function timeOfDay(iso: string): string {
  const zone = viewerTimeZone();
  const time = new Date(iso).toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: zone,
  });
  const name = zoneShortName(iso, zone);
  return name ? `${time} ${name}` : time;
}

/**
 * One entry.
 *
 * Laid out as a line rather than five table columns. The columns were action, entity, actor,
 * correlation id and time, which is what made this page - and most of the admin console - wider
 * than the screen. Read down the page it is: what happened, to what, who did it.
 */
function Entry({ row }: { row: AuditRow }) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-2.5 text-brand-ui">
      {/* Wide enough for "12:58 am GMT+5:30" in one line, so the zone never runs into the action. */}
      <span className="w-32 shrink-0 whitespace-nowrap tabular-nums text-text-muted">
        {timeOfDay(row.createdAt)}
      </span>
      <span className="font-medium text-text-primary">{actionLabel(row.action)}</span>
      <span className="text-text-secondary">
        {row.entityType}
        {row.entityId ? (
          <span className="ml-1 font-mono text-brand-meta text-text-muted">
            {row.entityId.slice(0, 8)}
          </span>
        ) : null}
      </span>
      {row.organizationName && (
        <span className="text-text-secondary">· {row.organizationName}</span>
      )}
      <span className="text-brand-meta text-text-muted">
        ·{' '}
        {row.actor ? (accountContactText(row.actor.email) ?? 'an account') : 'the platform itself'}
      </span>
      {row.correlationId && (
        <span className="font-mono text-brand-meta text-text-muted" title="Correlation id">
          · {row.correlationId.slice(0, 8)}
        </span>
      )}
    </li>
  );
}

const FILTER_KEYS = ['country', 'organizationId', 'eventId', 'action', 'from', 'to'] as const;

export default function AuditPage() {
  /*
    The log needs AUDIT_READ (it left BOOKING_READ). Somebody who reaches this page by URL without
    it is told so, rather than shown a refused request as "could not load".
  */
  const { user, isLoading: userLoading } = useAuthUser();
  const known = !userLoading && !!user;
  const mayRead = holds(user, 'AUDIT_READ');
  const [page, setPage] = useState(1);
  /*
    Every filter lives in the URL, so "what this organizer did last week" can be refreshed and
    sent on. The window still opens on the last 30 days; a link that names no dates means that.
    The audit log has no status of its own - the action is what a row IS - so the action list
    stands where the other queues have their status.
  */
  const url = useUrlFilters(FILTER_KEYS, { from: THIRTY_DAYS_AGO, to: TODAY });
  const v = url.values;
  const filters: AuditFilters = {
    from: v.from || undefined,
    to: v.to || undefined,
    action: v.action || undefined,
    organizationId: v.organizationId || undefined,
    country: v.country || undefined,
    eventId: v.eventId || undefined,
  };
  const set = (patch: AuditFilters) => url.set(patch);
  const described = useFilterDescription(v, [{ name: 'Action', value: v.action || undefined }]);

  useEffect(() => setPage(1), [url.signature]);

  /*
    The summary is asked WITHOUT the organization filter, so the panel keeps showing every
    organizer in the window after somebody picks one. A panel that narrows to the single row you
    just clicked gives you no way back to the others.
  */
  const summaryFilters: AuditFilters = {
    from: filters.from,
    to: filters.to,
    action: filters.action,
    entityType: filters.entityType,
    country: filters.country,
    eventId: filters.eventId,
  };
  const summary = useQuery({
    queryKey: ['admin', 'audit-summary', summaryFilters],
    enabled: mayRead && !url.invalidWindow,
    queryFn: () => api.admin.auditSummary(summaryFilters),
  });

  const list = useQuery({
    queryKey: ['admin', 'audit', page, filters],
    enabled: mayRead && !url.invalidWindow,
    queryFn: () => api.admin.audit({ page, pageSize: 50, ...filters }),
  });

  /** Organizers grouped under the country they are registered in, busiest country first. */
  const byCountry = useMemo(() => {
    const groups = new Map<string, { name: string; orgs: typeof rows }>();
    const rows = summary.data?.byOrganization ?? [];
    for (const org of rows) {
      const key = org.country ?? (org.organizationId ? 'Country not stated' : 'Platform');
      const found = groups.get(key);
      if (found) found.orgs.push(org);
      else groups.set(key, { name: key, orgs: [org] });
    }
    return [...groups.values()]
      .map((g) => ({ ...g, count: g.orgs.reduce((n, o) => n + o.count, 0) }))
      .sort((a, b) => b.count - a.count);
  }, [summary.data]);

  /** Entries grouped under their day, newest day first, in the order the API returned them. */
  const days = useMemo(() => {
    const groups: { day: string; rows: AuditRow[] }[] = [];
    for (const row of list.data?.data ?? []) {
      const day = localDay(row.createdAt);
      const last = groups[groups.length - 1];
      if (last?.day === day) last.rows.push(row);
      else groups.push({ day, rows: [row] });
    }
    return groups;
  }, [list.data]);

  const activeOrg = summary.data?.byOrganization.find(
    (o) => o.organizationId === filters.organizationId,
  );

  if (!known || !mayRead) {
    return (
      <div className="space-y-6">
        <PageHeader title="Audit log" />
        <Card>
          <p className="text-brand-ui text-text-secondary">
            {known ? NO_AUDIT_ACCESS : 'Loading...'}
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Audit log"
        description="Every privileged action, as it was recorded. Nothing here can be edited or removed."
      />

      <Card>
        <FilterBar
          filters={url}
          countryHint="Where the acting organizer is registered. Platform actions are in no country."
        >
          <Select
            label="Action"
            value={v.action ?? ''}
            onChange={(e) => set({ action: e.target.value || undefined })}
          >
            <option value="">Every action</option>
            {/* The actions the log actually holds, not a list typed into this page. */}
            {(summary.data?.actions ?? []).map((a) => (
              <option key={a} value={a}>
                {actionLabel(a)}
              </option>
            ))}
          </Select>
        </FilterBar>
      </Card>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <Card title="Who was active">
          {summary.isLoading ? (
            <Skeleton className="h-48 w-full" />
          ) : (summary.data?.byOrganization.length ?? 0) === 0 ? (
            <p className="text-brand-ui text-text-secondary">
              Nothing was recorded in this window.
            </p>
          ) : (
            <div className="space-y-4">
              {byCountry.map((group) => (
                <div key={group.name}>
                  <p className="mb-1.5 text-brand-eyebrow uppercase text-text-muted">
                    {group.name} · {group.count}
                  </p>
                  <ul className="space-y-0.5">
                    {group.orgs.map((org) => {
                      const selected = org.organizationId === filters.organizationId;
                      return (
                        <li key={org.organizationId ?? 'platform'}>
                          <button
                            type="button"
                            aria-pressed={selected}
                            onClick={() =>
                              set({
                                organizationId: selected
                                  ? undefined
                                  : (org.organizationId ?? undefined),
                              })
                            }
                            className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-brand-ui transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                              selected
                                ? 'bg-tint-primary font-medium text-action-primary'
                                : 'text-text-secondary hover:bg-background-subtle hover:text-text-primary'
                            }`}
                          >
                            <span className="min-w-0 truncate">{org.name}</span>
                            <span className="flex shrink-0 items-center gap-1 tabular-nums text-text-muted">
                              {org.count}
                              <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card
          title={activeOrg ? `What ${activeOrg.name} did` : 'What happened'}
          action={
            list.data ? (
              <Badge tone="neutral">
                {list.data.meta.total} entr{list.data.meta.total === 1 ? 'y' : 'ies'}
              </Badge>
            ) : undefined
          }
        >
          {list.isLoading ? (
            <Skeleton className="h-64 w-full" />
          ) : list.isError ? (
            <ErrorState message="We couldn't load this." onRetry={() => list.refetch()} />
          ) : days.length === 0 ? (
            <EmptyState
              title="Nothing recorded"
              hint={
                described
                  ? `No privileged action matches ${described}.`
                  : 'No privileged action matched these filters in this window.'
              }
              action={
                url.active ? (
                  <Button variant="outline" onClick={url.clear}>
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="space-y-5">
              {days.map((group) => (
                <div key={group.day}>
                  <p className="mb-1 border-b border-border pb-1.5 text-brand-eyebrow uppercase text-text-muted">
                    {dayHeading(group.day)}
                  </p>
                  <ul className="divide-y divide-border/60">
                    {group.rows.map((row) => (
                      <Entry key={row.id} row={row} />
                    ))}
                  </ul>
                </div>
              ))}
              {list.data && list.data.meta.totalPages > 1 && (
                <Pagination
                  page={list.data.meta.page}
                  totalPages={list.data.meta.totalPages}
                  onChange={setPage}
                />
              )}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
