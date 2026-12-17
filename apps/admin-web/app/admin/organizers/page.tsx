'use client';

import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  api,
  Badge,
  Card,
  DataTable,
  Select,
  SearchInput,
  Pagination,
  PageHeader,
  GroupedSummary,
  type GroupSelection,
  EmptyState,
  dateOnly,
  type Column,
  type Organization,
} from '@eticketsgo/web-kit';
import { ORGANIZER_STAGE_LABEL, type OrganizerApplicationStage } from '@eticketsgo/shared-types';
import { StatusBadge } from '@/components/status-badge';
import { statusWords } from '@/lib/words';
import { CountryFilter, CountryLabel, useCountryParam } from '../../../components/country-filter';

/**
 * The organizer queue.
 *
 * ── WHAT WAS WRONG WITH IT ─────────────────────────────────────────────────────────
 * Three things, all of which made it read like a list rather than a queue:
 *
 *  - The search box filtered the FETCHED PAGE in the browser. Typing a name that was on page
 *    two returned "no organizers match" while the pager underneath still counted every one.
 *  - A column headed "Review" showed the words "Reviewed" and "Skips review" in grey. It names
 *    a flag rather than saying what the flag DOES, and both readings look like the same thing
 *    happened rather than opposite futures.
 *  - Two organizations can be called the same thing, and the list had nothing to tell them
 *    apart: the same name twice, one pending and one approved, with no way to know which is
 *    which until you open both.
 */
const STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'];
/*
  The working list: every organizer that is not suspended. A suspended organizer (a retired
  test organization, or one stopped for a compliance question) keeps every record and is one
  choice away under Suspended or Every status.
*/
const ACTIVE = 'ACTIVE';
type ApplicationFilter = 'SUBMITTED' | 'CORRECTIONS' | 'NOT_SUBMITTED';
const APPLICATION_FILTERS: ApplicationFilter[] = ['SUBMITTED', 'CORRECTIONS', 'NOT_SUBMITTED'];
const STAGE_TONE: Partial<
  Record<OrganizerApplicationStage, 'warning' | 'info' | 'error' | 'neutral' | 'success'>
> = {
  SETUP_INCOMPLETE: 'neutral',
  READY_TO_SUBMIT: 'neutral',
  UNDER_REVIEW: 'info',
  ACTION_REQUIRED: 'warning',
};

const listTitle = (status: string) =>
  status === ACTIVE
    ? 'Active organizers'
    : status
      ? `${statusWords(status)} organizers`
      : 'All organizers';

export default function OrganizersPage() {
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [group, setGroup] = useState<GroupSelection>({});
  /*
    The status this page opens on can be named in the link.

    The action centre on the landing page counts each queue and links straight to it. Those
    links were landing on an UNFILTERED list, so "3 organizers waiting to be approved" took an operator to a
    page where they had to find those rows again - which is the work the count existed to
    save. The same failing as the search boxes that only ever searched the page you were on.

    Seeded once, then editable: the filter is still a control, not a property of the URL.
  */
  const params = useSearchParams();
  // "Legal details changed" (from the Needs you queue): payouts are held until approved.
  const [legalReview, setLegalReview] = useState(params.get('legalIdentity') === 'PENDING_REVIEW');
  const [status, setStatus] = useState(
    params.get('status') ?? (params.get('legalIdentity') ? '' : ACTIVE),
  );
  // Pending organizers by application: SUBMITTED is the review queue the dashboard counts.
  const [application, setApplication] = useState<ApplicationFilter | ''>(
    (APPLICATION_FILTERS.find((a) => a === params.get('application')) ?? '') as
      ApplicationFilter | '',
  );
  const [q, setQ] = useState('');
  const [applied, setApplied] = useState('');
  const [country, setCountryParam] = useCountryParam();
  const setCountry = (code: string | undefined) => {
    setCountryParam(code);
    setPage(1);
  };

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: [
      'admin',
      'organizers',
      page,
      status,
      applied,
      country,
      legalReview,
      application,
      group.groupBy,
      group.groupKey,
    ],
    queryFn: () =>
      api.admin.organizers({
        page,
        pageSize: 15,
        ...group,
        status: status || undefined,
        q: applied || undefined,
        country,
        legalIdentity: legalReview ? 'PENDING_REVIEW' : undefined,
        application: application || undefined,
      }),
  });

  const columns: Column<Organization>[] = [
    {
      key: 'name',
      header: 'Organization',
      render: (o) => (
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-text-primary">{o.name}</p>
          {/*
            The slug, because the name is not unique and the list had nothing else to go on.
            It is also what appears in their public URL, so it is the thing somebody can check.
          */}
          <p className="font-mono text-brand-meta text-text-muted">{o.slug}</p>
          {(o.openComplaints ?? 0) > 0 && (
            <p className="text-brand-meta text-status-error">
              {o.openComplaints} open complaint{o.openComplaints === 1 ? '' : 's'}
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'country',
      // Where the business is registered - the country approval collects.
      header: 'Country',
      render: (o) => <CountryLabel stored={o.registeredCountry} />,
    },
    {
      key: 'status',
      header: 'Status',
      className: 'whitespace-nowrap',
      render: (o) => (
        <div className="space-y-1">
          {o.status === 'PENDING' && o.applicationStage ? (
            // Never "Pending" for an organizer who has not applied: say where the application is.
            <Badge tone={STAGE_TONE[o.applicationStage] ?? 'neutral'}>
              {ORGANIZER_STAGE_LABEL[o.applicationStage]}
            </Badge>
          ) : (
            <StatusBadge status={o.status} />
          )}
          <p className="text-brand-meta text-text-muted">Joined {dateOnly(o.createdAt)}</p>
        </div>
      ),
    },
    {
      key: 'review',
      /*
        The header asks the question and the cell answers it.

        "Review / Skips review" named the setting; this names the consequence, which is the only
        thing a reader of this queue needs to know about it. The tone matters too: an organizer
        publishing without a reviewer is a standing decision somebody made, not a neutral fact.
      */
      header: 'New events',
      className: 'whitespace-nowrap',
      render: (o) =>
        o.autoApproveEvents ? (
          <Badge tone="warning">Go live at once</Badge>
        ) : (
          <Badge tone="neutral">Wait for review</Badge>
        ),
    },
    {
      key: 'size',
      header: 'Size',
      className: 'whitespace-nowrap',
      render: (o) => (
        <div className="space-y-1 text-brand-meta text-text-secondary">
          <p>
            {o._count?.events ?? 0} event{(o._count?.events ?? 0) === 1 ? '' : 's'}
          </p>
          <p className="text-text-muted">
            {o._count?.members ?? 0} member{(o._count?.members ?? 0) === 1 ? '' : 's'}
          </p>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Organizers"
        description="Everybody who sells on the platform, and whether they may keep doing it."
      />

      <Card>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_200px_200px]">
          <SearchInput
            value={q}
            onChange={setQ}
            onSubmit={() => {
              setApplied(q.trim());
              setPage(1);
            }}
            placeholder="Search name, slug or registered legal name"
          />
          <Select
            aria-label="Status filter"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value={ACTIVE}>Active (not suspended)</option>
            <option value="">Every status</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {statusWords(s)}
              </option>
            ))}
          </Select>
          <CountryFilter value={country} onChange={setCountry} />
          {status === 'PENDING' && (
            <Select
              aria-label="Application filter"
              value={application}
              onChange={(e) => {
                setApplication(e.target.value as ApplicationFilter | '');
                setPage(1);
              }}
            >
              <option value="">Every application stage</option>
              <option value="SUBMITTED">Under review (submitted)</option>
              <option value="CORRECTIONS">Action required (corrections asked)</option>
              <option value="NOT_SUBMITTED">Not submitted yet</option>
            </Select>
          )}
          <label className="flex items-center gap-2 text-brand-ui text-text-secondary">
            <input
              type="checkbox"
              checked={legalReview}
              onChange={(e) => {
                setLegalReview(e.target.checked);
                setPage(1);
              }}
            />
            Only legal details waiting for approval
          </label>
        </div>
      </Card>

      <Card
        title={listTitle(status)}
        action={data ? <Badge tone="neutral">{data.meta.total} matching</Badge> : undefined}
      >
        <GroupedSummary
          resource="organizers"
          options={['country']}
          value={group}
          status={status || undefined}
          q={applied || undefined}
          country={country}
          onChange={(next) => {
            // Page 1: the page number belonged to the previous scope, and page 4 of a group with
            // two rows is an empty table that looks like "no results".
            setGroup(next);
            setPage(1);
          }}
        />
        <DataTable
          columns={columns}
          rows={data?.data}
          loading={isLoading}
          error={isError ? "We couldn't load this. Please try again." : undefined}
          onRetry={() => refetch()}
          empty={
            <EmptyState
              title="No organizer matches"
              hint="Try clearing the status filter, or search by slug."
            />
          }
          rowKey={(o) => o.id}
          onRowClick={(o) => router.push(`/admin/organizers/${o.id}`)}
        />
        {data && data.meta.totalPages > 1 && (
          <div className="mt-4">
            <Pagination
              page={data.meta.page}
              totalPages={data.meta.totalPages}
              onChange={setPage}
            />
          </div>
        )}
      </Card>
    </div>
  );
}
