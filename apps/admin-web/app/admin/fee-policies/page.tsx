'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { BadgePercent, Plus } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  DataTable,
  Dialog,
  Drawer,
  EmptyState,
  Input,
  PageHeader,
  Pagination,
  SearchInput,
  Select,
  Skeleton,
  Textarea,
  dateTime,
  errorMessage,
  money,
  useToast,
  type Column,
} from '@eticketsgo/web-kit';
import { NO_READ_ACCESS, READ_ONLY_NOTE, useConfigAccess, useHolds } from '@/lib/capabilities';
import {
  BLANK_DRAFT,
  HISTORY_LABEL,
  KIND_LABEL,
  MIN_REASON,
  STATUS_LABEL,
  STATUS_TONE,
  canDeactivate,
  canEmergencyDeactivate,
  conflictingPolicyId,
  currencyRequired,
  currencyScopeLabel,
  draftToCreateBody,
  draftToTerms,
  feePolicyApi,
  impactDirectionLabel,
  isConflict,
  ordersLabel,
  previewSummary,
  termsLabel,
  toMinorUnits,
  type DraftErrors,
  type FeeLines,
  type FeeMode,
  type FeePolicyDraft,
  type FeePolicyEffectiveStatus,
  type FeePolicyKind,
  type FeePolicyPreview,
  type FeePolicyScope,
  type PlatformFeePolicyDetail,
  type PlatformFeePolicyView,
  draftFromLink,
} from '@/lib/fee-policies';

/**
 * Platform fee policies: an exception to the booking fee schedule for one event or one
 * organizer. Waive the booking fee, charge a fixed one, or charge a different percentage, for a
 * window of time and optionally a number of orders.
 *
 * The page opens with PLATFORM_CONFIG_READ (list, history, preview). Proposing a policy, and
 * asking to switch one off, need PLATFORM_CONFIG; neither changes a price until a second
 * administrator holding FEE_SCHEDULE_APPROVE, who did not propose it, approves it (AR-10).
 * Approving and the emergency switch-off need a fresh authenticator code; the code is asked for
 * by the console's step-up dialog when the API says so (`lib/fee-policies.ts`,
 * `lib/step-up-bridge.ts`).
 *
 * A policy is never edited. To change terms, switch it off and create a new one, so every
 * booking can still be explained by the policy it was charged under.
 */

const PAGE_SIZE = 25;
const STATUSES: FeePolicyEffectiveStatus[] = [
  'PENDING_APPROVAL',
  'ACTIVE',
  'SCHEDULED',
  'EXPIRED',
  'EXHAUSTED',
  'INACTIVE',
  'REJECTED',
  'WITHDRAWN',
];

function PolicyStatus({ status }: { status: FeePolicyEffectiveStatus }) {
  return <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>;
}

function ScopeBadge({ scope }: { scope: FeePolicyScope }) {
  return <Badge tone="info">{scope === 'EVENT' ? 'Event' : 'Organizer'}</Badge>;
}

function targetName(p: PlatformFeePolicyView): string {
  if (p.scope === 'EVENT') return p.eventTitle ?? p.eventId ?? 'Unknown event';
  return p.organizationName ?? p.organizationId;
}

export default function AdminFeePolicies() {
  const access = useConfigAccess();
  const mayEdit = access.mayEdit;
  const [scope, setScope] = useState<'' | FeePolicyScope>('');
  const [status, setStatus] = useState<'' | FeePolicyEffectiveStatus>('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [deactivating, setDeactivating] = useState<PlatformFeePolicyView | null>(null);

  /*
    Arriving from an event's or an organizer's page. "Exclude platform fee" opens the ordinary
    New policy drawer aimed at that target as a waiver (it still needs a reason, shows its
    preview, and waits for a second administrator); a policy link opens its history; "charge
    the fee again" opens the ordinary switch-off request for that policy.
  */
  const params = useSearchParams();
  const linkDraft = useMemo(() => draftFromLink(params), [params]);
  const linkCurrency = params.get('currency')?.toUpperCase() ?? null;
  const linkPolicy = params.get('policy');
  const linkSwitchOff = params.get('action') === 'switch-off';
  useEffect(() => {
    if (linkDraft && mayEdit) setCreating(true);
  }, [linkDraft, mayEdit]);
  useEffect(() => {
    if (linkPolicy && !linkSwitchOff) setHistoryId(linkPolicy);
  }, [linkPolicy, linkSwitchOff]);
  const linkedForSwitchOff = useQuery({
    queryKey: ['admin', 'fee-policies', 'linked', linkPolicy],
    queryFn: () => feePolicyApi.get(linkPolicy!),
    enabled: Boolean(linkPolicy && linkSwitchOff && mayEdit),
    retry: false,
  });
  useEffect(() => {
    if (linkedForSwitchOff.data) setDeactivating(linkedForSwitchOff.data);
  }, [linkedForSwitchOff.data]);

  const list = useQuery({
    queryKey: ['admin', 'fee-policies', { scope, status, q, page }],
    queryFn: () =>
      feePolicyApi.list({
        scope: scope || undefined,
        status: status || undefined,
        q: q || undefined,
        page,
        pageSize: PAGE_SIZE,
      }),
    enabled: access.mayRead,
    placeholderData: (prev) => prev,
  });

  if (!access.known || !access.mayRead) {
    return (
      <div className="space-y-6">
        <PageHeader title="Platform fee policies" />
        <Card>
          <p className="text-brand-ui text-text-secondary">
            {access.known ? NO_READ_ACCESS : 'Loading...'}
          </p>
        </Card>
      </div>
    );
  }

  const filtered = !!(scope || status || q);

  const columns: Column<PlatformFeePolicyView>[] = [
    {
      key: 'target',
      header: 'Applies to',
      render: (p) => (
        <div className="min-w-0 space-y-1">
          <ScopeBadge scope={p.scope} />
          <p className="font-medium text-text-primary [overflow-wrap:anywhere]">{targetName(p)}</p>
          {p.scope === 'EVENT' && p.organizationName && (
            <p className="text-brand-label text-text-muted">{p.organizationName}</p>
          )}
        </div>
      ),
    },
    {
      key: 'terms',
      header: 'Terms',
      render: (p) => (
        <div>
          <p className="tabular-nums text-text-primary">{termsLabel(p)}</p>
          <p className="text-brand-label text-text-muted">{currencyScopeLabel(p.currency)}</p>
        </div>
      ),
    },
    {
      key: 'window',
      header: 'Window',
      render: (p) => (
        <div className="text-brand-label text-text-secondary">
          <p>Starts {dateTime(p.startsAt)}</p>
          <p>{p.endsAt ? `Ends ${dateTime(p.endsAt)}` : 'No end date'}</p>
        </div>
      ),
    },
    {
      key: 'orders',
      header: 'Orders',
      render: (p) => (
        <div className="text-brand-label text-text-secondary">
          <p className="tabular-nums">{ordersLabel(p)}</p>
          <p className="tabular-nums text-text-muted">
            {p.bookingCount} booking{p.bookingCount === 1 ? '' : 's'}
          </p>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (p) => <PolicyStatus status={p.effectiveStatus} />,
    },
    {
      key: 'created',
      header: 'Created',
      render: (p) => (
        <div className="text-brand-label text-text-secondary">
          <p>{p.createdByName ?? 'Unknown'}</p>
          <p className="text-text-muted">{dateTime(p.createdAt)}</p>
        </div>
      ),
    },
    {
      key: 'actions',
      header: '',
      render: (p) => (
        <div className="flex flex-wrap justify-end gap-2">
          {p.effectiveStatus === 'PENDING_APPROVAL' || p.deactivationRequest ? (
            <Button size="sm" onClick={() => setHistoryId(p.id)}>
              Review
            </Button>
          ) : (
            <Button size="sm" variant="secondary" onClick={() => setHistoryId(p.id)}>
              History
            </Button>
          )}
          {mayEdit && canDeactivate(p) && (
            <Button size="sm" variant="danger" onClick={() => setDeactivating(p)}>
              Switch off
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Platform fee policies"
        description="Change the booking fee for one event or one organizer. Every change is recorded."
        action={
          mayEdit ? (
            <Button icon={Plus} onClick={() => setCreating(true)}>
              New policy
            </Button>
          ) : undefined
        }
      />

      {!mayEdit && <p className="text-brand-ui text-text-secondary">{READ_ONLY_NOTE}</p>}

      <Card>
        <ul className="list-disc space-y-1 pl-5 text-brand-ui text-text-secondary">
          <li>A policy changes only the platform booking fee.</li>
          <li>Payment processing and tax are not waived.</li>
          <li>An event policy wins over an organizer policy.</li>
          <li>A policy cannot be edited. To change it, switch it off and create a new one.</li>
          <li>
            A new policy, and switching one off, wait for a second administrator. The person who
            asked cannot approve it.
          </li>
        </ul>
      </Card>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_180px_200px]">
        <SearchInput
          value={search}
          onChange={setSearch}
          onSubmit={() => {
            setQ(search.trim());
            setPage(1);
          }}
          placeholder="Search event or organizer"
        />
        <Select
          aria-label="Applies to"
          value={scope}
          onChange={(e) => {
            setScope(e.target.value as '' | FeePolicyScope);
            setPage(1);
          }}
        >
          <option value="">Events and organizers</option>
          <option value="EVENT">Events</option>
          <option value="ORGANIZATION">Organizers</option>
        </Select>
        <Select
          aria-label="Status"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as '' | FeePolicyEffectiveStatus);
            setPage(1);
          }}
        >
          <option value="">All statuses</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </Select>
      </div>

      <DataTable
        columns={columns}
        rows={list.data?.data}
        loading={list.isLoading}
        error={
          list.isError ? `We could not load fee policies. ${errorMessage(list.error)}` : undefined
        }
        onRetry={() => void list.refetch()}
        empty={
          filtered ? (
            <EmptyState compact title="No fee policies match these filters" />
          ) : (
            <EmptyState
              compact
              icon={BadgePercent}
              title="No fee policies yet"
              hint="Every booking pays the normal booking fee schedule."
            />
          )
        }
        rowKey={(p) => p.id}
        mobile="cards"
      />
      {list.data && (
        <Pagination
          page={list.data.meta.page}
          totalPages={list.data.meta.totalPages}
          onChange={setPage}
        />
      )}

      {mayEdit && (
        <NewPolicyDrawer
          open={creating}
          initialDraft={linkDraft}
          initialPreviewCurrency={linkCurrency}
          onClose={() => setCreating(false)}
          onShowPolicy={(id) => {
            // One panel at a time. The draft is kept: "New policy" reopens it as it was.
            setCreating(false);
            setHistoryId(id);
          }}
        />
      )}
      <HistoryDrawer id={historyId} onClose={() => setHistoryId(null)} />
      {mayEdit && <DeactivateDialog policy={deactivating} onClose={() => setDeactivating(null)} />}
    </div>
  );
}

/* ── Choosing the event or organizer ─────────────────────────────────────────────── */

interface TargetOption {
  id: string;
  name: string;
  detail?: string;
}

/**
 * Search for the event or organizer, when this operator can read those lists; the id field is
 * always there too. The event list needs EVENT_REVIEW and the organizer list ORGANIZER_REVIEW,
 * so without them the operator pastes the id from the page that shows it.
 */
function TargetPicker({
  scope,
  value,
  onChange,
  error,
}: {
  scope: FeePolicyScope;
  value: string;
  onChange: (id: string, name: string | null) => void;
  error?: string;
}) {
  const mayFindEvents = useHolds('EVENT_REVIEW');
  const mayFindOrganizers = useHolds('ORGANIZER_REVIEW');
  const maySearch = scope === 'EVENT' ? mayFindEvents : mayFindOrganizers;
  const [text, setText] = useState('');
  const [term, setTerm] = useState('');
  const [picked, setPicked] = useState<TargetOption | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setTerm(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);

  // A new scope is a new kind of target: forget the old search and choice.
  useEffect(() => {
    setText('');
    setTerm('');
    setPicked(null);
  }, [scope]);

  const results = useQuery({
    queryKey: ['admin', 'fee-policies', 'targets', scope, term],
    queryFn: async (): Promise<TargetOption[]> => {
      if (scope === 'EVENT') {
        const r = await api.admin.events({ q: term, page: 1, pageSize: 8 });
        return r.data.map((e) => ({
          id: e.id,
          name: e.title,
          detail: [e.organization?.name, e.venue?.city].filter(Boolean).join(', '),
        }));
      }
      const r = await api.admin.organizers({ q: term, page: 1, pageSize: 8 });
      return r.data.map((o) => ({ id: o.id, name: o.name, detail: o.status }));
    },
    enabled: maySearch && term.length >= 2,
    retry: false,
  });

  /*
    The NAME of whatever id is in the field, so a target that arrived by link (from an event's or
    an organizer's page) or by pasting reads as "Deccan Indie Fest", not as an internal id. The
    same reads that page itself makes; an id that resolves to nothing stays an id, and the API
    still refuses an unknown target when the policy is created.
  */
  const resolved = useQuery({
    queryKey: ['admin', 'fee-policies', 'target-name', scope, value],
    queryFn: async (): Promise<string | null> =>
      scope === 'EVENT'
        ? ((await api.events.get(value)).title ?? null)
        : ((await api.organizations.get(value)).name ?? null),
    enabled: value.trim().length >= 8 && picked?.id !== value,
    retry: false,
  });
  const chosenName = picked?.id === value ? picked.name : (resolved.data ?? null);

  const noun = scope === 'EVENT' ? 'event' : 'organizer';

  if (value && chosenName) {
    return (
      <div className="space-y-2">
        <div className="rounded-md border border-border bg-background-subtle p-3">
          <p className="text-brand-label text-text-muted">
            {scope === 'EVENT' ? 'Event' : 'Organizer'}
          </p>
          <p className="font-medium text-text-primary [overflow-wrap:anywhere]">{chosenName}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setPicked(null);
            onChange('', null);
          }}
        >
          Choose a different {noun}
        </Button>
        {error && <p className="text-brand-ui text-status-error">{error}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {maySearch && (
        <>
          <Input
            label={`Find the ${noun}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={scope === 'EVENT' ? 'Event title' : 'Organizer name'}
            hint="Type at least 2 letters."
          />
          {term.length >= 2 && (
            <div className="rounded-md border border-border">
              {results.isLoading ? (
                <p className="p-3 text-brand-ui text-text-muted">Searching...</p>
              ) : results.isError ? (
                <p className="p-3 text-brand-ui text-status-error">
                  The search did not work. Paste the id below instead.
                </p>
              ) : (results.data ?? []).length === 0 ? (
                <p className="p-3 text-brand-ui text-text-muted">Nothing found.</p>
              ) : (
                <ul className="divide-y divide-border">
                  {(results.data ?? []).map((o) => (
                    <li key={o.id}>
                      <button
                        type="button"
                        className={`w-full px-3 py-2 text-left text-brand-ui hover:bg-background-subtle ${
                          o.id === value ? 'bg-background-subtle' : ''
                        }`}
                        onClick={() => {
                          setPicked(o);
                          onChange(o.id, o.name);
                        }}
                      >
                        <span className="font-medium text-text-primary">{o.name}</span>
                        {o.detail && (
                          <span className="block text-brand-label text-text-muted">{o.detail}</span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
      <Input
        label={
          maySearch ? `Or paste the ${noun} id` : `${scope === 'EVENT' ? 'Event' : 'Organizer'} id`
        }
        value={value}
        onChange={(e) => {
          setPicked(null);
          onChange(e.target.value, null);
        }}
        error={error}
        hint={
          maySearch
            ? undefined
            : `Paste the id of the ${noun}. You can copy it from the ${noun}'s page in this console.`
        }
      />
      {picked && picked.id === value && (
        <p className="text-brand-ui text-text-secondary">
          Chosen: <strong className="text-text-primary">{picked.name}</strong>
        </p>
      )}
    </div>
  );
}

/* ── New policy ──────────────────────────────────────────────────────────────────── */

const FEE_MODES: { value: '' | FeeMode; label: string }[] = [
  { value: '', label: 'Default' },
  { value: 'CUSTOMER_PAYS', label: 'Customer pays the fees' },
  { value: 'ORGANIZER_PAYS', label: 'Organizer pays the fees' },
  { value: 'SHARED', label: 'Fees are shared' },
];

function NewPolicyDrawer({
  open,
  initialDraft,
  initialPreviewCurrency,
  onClose,
  onShowPolicy,
}: {
  open: boolean;
  /** A draft a link asked for: the event or organizer already chosen. */
  initialDraft?: FeePolicyDraft | null;
  initialPreviewCurrency?: string | null;
  onClose: () => void;
  onShowPolicy: (id: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<FeePolicyDraft>(BLANK_DRAFT);
  const [errors, setErrors] = useState<DraftErrors>({});
  const [submitError, setSubmitError] = useState<{ message: string; policyId: string | null }>();
  const [subtotal, setSubtotal] = useState('500.00');
  const [tickets, setTickets] = useState('1');
  const [previewCurrency, setPreviewCurrency] = useState('INR');
  const [feeMode, setFeeMode] = useState<'' | FeeMode>('');
  const [previewError, setPreviewError] = useState<string>();

  useEffect(() => {
    if (!open || !initialDraft) return;
    setDraft(initialDraft);
    if (initialPreviewCurrency && /^[A-Z]{3}$/.test(initialPreviewCurrency)) {
      setPreviewCurrency(initialPreviewCurrency);
    }
  }, [open, initialDraft, initialPreviewCurrency]);

  const set = (patch: Partial<FeePolicyDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setSubmitError(undefined);
  };

  const reset = () => {
    setDraft(BLANK_DRAFT);
    setErrors({});
    setSubmitError(undefined);
    setPreviewError(undefined);
    setSubtotal('500.00');
    setTickets('1');
    setFeeMode('');
    preview.reset();
  };

  const preview = useMutation({
    mutationFn: feePolicyApi.preview,
    onError: (e) => setPreviewError(errorMessage(e)),
  });

  const create = useMutation({
    mutationFn: feePolicyApi.create,
    onSuccess: () => {
      toast.push(
        'Sent for approval. It is not live until another administrator approves it.',
        'success',
      );
      void qc.invalidateQueries({ queryKey: ['admin', 'fee-policies'] });
      reset();
      onClose();
    },
    onError: (e) => {
      const policyId = conflictingPolicyId(e);
      setSubmitError({
        message: isConflict(e)
          ? `${errorMessage(e)} Deactivate the live policy first, or choose dates that do not overlap.`
          : errorMessage(e),
        policyId,
      });
    },
  });

  const currencyForPreview = (draft.currency.trim() || previewCurrency.trim()).toUpperCase();

  const runPreview = () => {
    setPreviewError(undefined);
    const { terms, errors: termErrors } = draftToTerms(draft);
    if (!terms) {
      setErrors(termErrors);
      setPreviewError('Fix the terms above first.');
      return;
    }
    if (!/^[A-Z]{3}$/.test(currencyForPreview)) {
      setPreviewError('Enter a three-letter currency code for the preview, like INR.');
      return;
    }
    const subtotalMinor = toMinorUnits(subtotal, currencyForPreview);
    if (subtotalMinor === null) {
      setPreviewError('Enter the basket subtotal as a number, like 500.00.');
      return;
    }
    const ticketCount = Number(tickets.trim() || '1');
    if (!Number.isInteger(ticketCount) || ticketCount < 0 || ticketCount > 1000) {
      setPreviewError('Enter the number of paid tickets as a whole number, like 1 or 3.');
      return;
    }
    preview.mutate({
      ...terms,
      currency: currencyForPreview,
      subtotalMinor,
      ticketCount,
      ...(feeMode ? { feeMode } : {}),
    });
  };

  const submit = () => {
    const { body, errors: all } = draftToCreateBody(draft);
    setErrors(all);
    if (!body) return;
    create.mutate(body);
  };

  const needsCurrency = currencyRequired(draft);

  return (
    <Drawer
      open={open}
      onClose={() => {
        reset();
        onClose();
      }}
      title="New fee policy"
      description="Change the booking fee for one event or one organizer."
      size="lg"
      footer={
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button loading={create.isPending} onClick={submit}>
            Create policy
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        <fieldset className="space-y-2">
          <legend className="mb-1 text-brand-ui font-medium text-text-primary">Applies to</legend>
          <div className="flex flex-wrap gap-4">
            {(['EVENT', 'ORGANIZATION'] as const).map((s) => (
              <label key={s} className="flex items-center gap-2 text-brand-ui text-text-primary">
                <input
                  type="radio"
                  name="fee-policy-scope"
                  value={s}
                  checked={draft.scope === s}
                  onChange={() => set({ scope: s, targetId: '' })}
                />
                {s === 'EVENT' ? 'One event' : 'Every event of one organizer'}
              </label>
            ))}
          </div>
        </fieldset>

        <TargetPicker
          scope={draft.scope}
          value={draft.targetId}
          onChange={(id) => set({ targetId: id })}
          error={errors.targetId}
        />

        <Select
          label="Booking fee"
          value={draft.kind}
          onChange={(e) => set({ kind: e.target.value as FeePolicyKind })}
        >
          {(Object.keys(KIND_LABEL) as FeePolicyKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </Select>

        {draft.kind === 'FIXED' && (
          <Input
            label="Fee per order"
            inputMode="decimal"
            value={draft.fixedAmount}
            onChange={(e) => set({ fixedAmount: e.target.value })}
            error={errors.fixedAmount}
            hint="In the currency below, like 10.00."
          />
        )}
        {draft.kind === 'COMBINED' && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input
              label="Percentage of the order"
              inputMode="decimal"
              value={draft.percent}
              onChange={(e) => set({ percent: e.target.value })}
              error={errors.percent}
              hint="For example 3 means 3%."
            />
            <Input
              label="Fixed fee per ticket"
              inputMode="decimal"
              value={draft.fixedAmount}
              onChange={(e) => set({ fixedAmount: e.target.value })}
              error={errors.fixedAmount}
              hint="Charged once for each paid ticket, in the currency below, like 5.00."
            />
          </div>
        )}
        {draft.kind === 'FIXED_PER_TICKET' && (
          <Input
            label="Fee per ticket"
            inputMode="decimal"
            value={draft.fixedAmount}
            onChange={(e) => set({ fixedAmount: e.target.value })}
            error={errors.fixedAmount}
            hint="Charged once for each paid ticket, in the currency below, like 5.00. Free tickets pay nothing."
          />
        )}
        {draft.kind === 'PERCENT' && (
          <Input
            label="Percentage of the order"
            inputMode="decimal"
            value={draft.percent}
            onChange={(e) => set({ percent: e.target.value })}
            error={errors.percent}
            hint="For example 2.5 means 2.5%."
          />
        )}
        {/*
          A lowest and highest fee for the whole order. Optional and empty by default for the
          percentage, combined and per-ticket kinds (owner decision 2026-10-29). Applied after
          the fee is worked out, and the policy still never charges more than the schedule.
        */}
        {(draft.kind === 'PERCENT' ||
          draft.kind === 'COMBINED' ||
          draft.kind === 'FIXED_PER_TICKET') && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input
              label="Lowest fee for the order (optional)"
              inputMode="decimal"
              value={draft.minAmount}
              onChange={(e) => set({ minAmount: e.target.value })}
              error={errors.minAmount}
              hint="Leave empty for no lowest fee."
            />
            <Input
              label="Highest fee for the order (optional)"
              inputMode="decimal"
              value={draft.maxAmount}
              onChange={(e) => set({ maxAmount: e.target.value })}
              error={errors.maxAmount}
              hint="Leave empty for no highest fee."
            />
          </div>
        )}

        <Input
          label={needsCurrency ? 'Currency' : 'Currency (optional)'}
          value={draft.currency}
          maxLength={3}
          onChange={(e) => set({ currency: e.target.value.toUpperCase() })}
          error={errors.currency}
          hint={
            needsCurrency
              ? 'The currency of the amounts above, like INR or USD.'
              : 'Leave empty to apply to orders in any currency.'
          }
        />

        <section className="space-y-3 rounded-md border border-border p-4" aria-label="Preview">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-brand-ui font-semibold text-text-primary">
              Preview on a sample order
            </h3>
            <p className="text-brand-label text-text-muted">
              Before tax. Checkout uses the same calculation.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <Input
              label="Order subtotal"
              inputMode="decimal"
              value={subtotal}
              onChange={(e) => setSubtotal(e.target.value)}
            />
            <Input
              label="Paid tickets"
              inputMode="numeric"
              value={tickets}
              onChange={(e) => setTickets(e.target.value)}
            />
            {draft.currency.trim() ? (
              <Input label="Currency" value={draft.currency} disabled />
            ) : (
              <Input
                label="Currency"
                value={previewCurrency}
                maxLength={3}
                onChange={(e) => setPreviewCurrency(e.target.value.toUpperCase())}
              />
            )}
            <Select
              label="Who pays the fees"
              value={feeMode}
              onChange={(e) => setFeeMode(e.target.value as '' | FeeMode)}
            >
              {FEE_MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </Select>
          </div>
          <Button variant="secondary" loading={preview.isPending} onClick={runPreview}>
            Show preview
          </Button>
          {previewError && (
            <p role="alert" className="text-brand-ui text-status-error">
              {previewError}
            </p>
          )}
          {preview.data && !previewError && (
            <PreviewResult preview={preview.data} onShowPolicy={onShowPolicy} />
          )}
        </section>

        {/*
          Optional and rarely used, so folded: the form reads top to bottom as what changes, what
          it costs a buyer, and why - without scrolling past three empty fields first.
        */}
        <details
          className="rounded-md border border-border px-4 py-3"
          open={Boolean(draft.startsAt || draft.endsAt || draft.maxOrders)}
        >
          <summary className="cursor-pointer text-brand-ui font-medium text-text-primary">
            Dates and order limit (optional)
          </summary>
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Input
                label="Starts (optional)"
                type="datetime-local"
                value={draft.startsAt}
                onChange={(e) => set({ startsAt: e.target.value })}
                error={errors.startsAt}
                hint="Empty means now."
              />
              <Input
                label="Ends (optional)"
                type="datetime-local"
                value={draft.endsAt}
                onChange={(e) => set({ endsAt: e.target.value })}
                error={errors.endsAt}
                hint="Empty means no end date."
              />
            </div>

            <Input
              label="Order limit (optional)"
              inputMode="numeric"
              value={draft.maxOrders}
              onChange={(e) => set({ maxOrders: e.target.value })}
              error={errors.maxOrders}
              hint="The policy stops after this many orders. Empty means no limit."
            />
          </div>
        </details>

        <Textarea
          label="Reason"
          rows={3}
          value={draft.reason}
          onChange={(e) => set({ reason: e.target.value })}
          error={errors.reason}
          hint={`Why this organizer or event gets a different fee. At least ${MIN_REASON} characters.`}
        />
        <Input
          label="Approval reference (optional)"
          value={draft.approvalReference}
          onChange={(e) => set({ approvalReference: e.target.value })}
          hint="For example a ticket number or the email that approved it."
        />

        {submitError && (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-status-error/30 bg-status-error/5 p-3"
          >
            <p className="text-brand-ui text-status-error">{submitError.message}</p>
            {submitError.policyId && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onShowPolicy(submitError.policyId!)}
              >
                View the live policy
              </Button>
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}

const PREVIEW_ROWS: { key: keyof FeeLines; label: string }[] = [
  { key: 'bookingFeeMinor', label: 'Booking fee' },
  { key: 'paymentFeeMinor', label: 'Payment processing (never waived)' },
  { key: 'customerFeeMinor', label: 'Customer pays in fees' },
  { key: 'organizerFeeMinor', label: 'Organizer pays in fees' },
  { key: 'totalMinor', label: 'Customer pays in total' },
];

function PreviewResult({
  preview,
  onShowPolicy,
}: {
  preview: FeePolicyPreview;
  onShowPolicy: (id: string) => void;
}) {
  const cur = preview.currency;
  return (
    <div className="space-y-3">
      {preview.currentPolicy && (
        <div className="space-y-2 rounded-md bg-tint-warning p-3 text-brand-ui text-status-warning">
          <p>
            <strong>A live policy already exists for this target:</strong>{' '}
            {termsLabel(preview.currentPolicy)} (
            {STATUS_LABEL[preview.currentPolicy.effectiveStatus]}
            ). A new policy that overlaps it will be refused.
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => onShowPolicy(preview.currentPolicy!.id)}
          >
            View it
          </Button>
        </div>
      )}
      <ul className="list-disc space-y-1 pl-5 text-brand-ui text-text-primary">
        {previewSummary(preview).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <table className="w-full text-brand-ui">
        <thead>
          <tr className="text-left text-brand-label text-text-muted">
            <th className="py-1 font-medium">For a {money(preview.subtotalMinor, cur)} order</th>
            <th className="py-1 text-right font-medium">Normal schedule</th>
            <th className="py-1 text-right font-medium">With this policy</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {PREVIEW_ROWS.map((r) => (
            <tr key={r.key}>
              <td className="py-1.5 text-text-secondary">{r.label}</td>
              <td className="py-1.5 text-right tabular-nums">
                {money(preview.schedule[r.key], cur)}
              </td>
              <td className="py-1.5 text-right tabular-nums text-text-primary">
                {money(preview.withPolicy[r.key], cur)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ── History ─────────────────────────────────────────────────────────────────────── */

function HistoryDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const mayEdit = useHolds('PLATFORM_CONFIG');
  const mayApprove = useHolds('FEE_SCHEDULE_APPROVE');
  const detail = useQuery({
    queryKey: ['admin', 'fee-policies', 'detail', id],
    queryFn: () => feePolicyApi.get(id!),
    enabled: !!id,
  });
  const p = detail.data;

  return (
    <Drawer open={!!id} onClose={onClose} title="Fee policy history">
      {detail.isLoading ? (
        <div className="space-y-3">
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : detail.isError ? (
        <div role="alert" className="space-y-3">
          <p className="text-brand-ui text-status-error">
            We could not load this policy. {errorMessage(detail.error)}
          </p>
          <Button variant="outline" onClick={() => void detail.refetch()}>
            Try again
          </Button>
        </div>
      ) : p ? (
        <div className="space-y-5">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <ScopeBadge scope={p.scope} />
              <PolicyStatus status={p.effectiveStatus} />
            </div>
            <p className="font-medium text-text-primary [overflow-wrap:anywhere]">
              {targetName(p)}
            </p>
          </div>
          <DecisionPanel policy={p} mayEdit={mayEdit} mayApprove={mayApprove} />
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-brand-ui">
            <dt className="text-text-muted">Terms</dt>
            <dd className="tabular-nums">{termsLabel(p)}</dd>
            <dt className="text-text-muted">Currency</dt>
            <dd>{currencyScopeLabel(p.currency)}</dd>
            <dt className="text-text-muted">Starts</dt>
            <dd>{dateTime(p.startsAt)}</dd>
            <dt className="text-text-muted">Ends</dt>
            <dd>{p.endsAt ? dateTime(p.endsAt) : 'No end date'}</dd>
            <dt className="text-text-muted">Orders</dt>
            <dd className="tabular-nums">
              {ordersLabel(p)}, {p.bookingCount} booking{p.bookingCount === 1 ? '' : 's'}
            </dd>
            <dt className="text-text-muted">Reason</dt>
            <dd className="[overflow-wrap:anywhere]">{p.reason}</dd>
            {p.approvalReference && (
              <>
                <dt className="text-text-muted">Approval</dt>
                <dd className="[overflow-wrap:anywhere]">{p.approvalReference}</dd>
              </>
            )}
            <dt className="text-text-muted">Created by</dt>
            <dd>
              {p.createdByName ?? 'Unknown'}, {dateTime(p.createdAt)}
            </dd>
            {p.approvedAt && (
              <>
                <dt className="text-text-muted">Approved by</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {p.approvedByName ?? 'Unknown'}, {dateTime(p.approvedAt)}
                  {p.approvalNote ? `: ${p.approvalNote}` : ''}
                </dd>
              </>
            )}
            {p.rejectedAt && (
              <>
                <dt className="text-text-muted">Not approved by</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {p.rejectedByName ?? 'Unknown'}, {dateTime(p.rejectedAt)}
                  {p.rejectionNote ? `: ${p.rejectionNote}` : ''}
                </dd>
              </>
            )}
            {p.deactivatedAt && (
              <>
                <dt className="text-text-muted">Deactivated</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {dateTime(p.deactivatedAt)}
                  {p.deactivationReason ? `: ${p.deactivationReason}` : ''}
                </dd>
              </>
            )}
          </dl>
          <div>
            <h3 className="mb-2 text-brand-ui font-semibold text-text-primary">What happened</h3>
            {p.history.length === 0 ? (
              <p className="text-brand-ui text-text-muted">Nothing has been recorded yet.</p>
            ) : (
              <ol className="space-y-3">
                {p.history.map((h) => (
                  <li key={h.id} className="flex gap-3 text-brand-ui">
                    <span
                      aria-hidden
                      className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-action-primary"
                    />
                    <div className="min-w-0">
                      <p className="text-text-primary">
                        {HISTORY_LABEL[h.action] ?? h.action} by {h.actorName ?? 'System'}
                      </p>
                      {h.reason && (
                        <p className="text-brand-meta text-text-secondary [overflow-wrap:anywhere]">
                          {h.reason}
                        </p>
                      )}
                      <p className="text-brand-meta text-text-muted">{dateTime(h.createdAt)}</p>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      ) : null}
    </Drawer>
  );
}

/* ── Deactivate ──────────────────────────────────────────────────────────────────── */

function DeactivateDialog({
  policy,
  onClose,
}: {
  policy: PlatformFeePolicyView | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();

  useEffect(() => {
    setReason('');
    setError(undefined);
  }, [policy?.id]);

  const deactivate = useMutation({
    mutationFn: (p: PlatformFeePolicyView) =>
      feePolicyApi.deactivate(p.id, { reason: reason.trim(), version: p.version }),
    onSuccess: () => {
      toast.push('Switch-off requested. Another administrator must approve it.', 'success');
      void qc.invalidateQueries({ queryKey: ['admin', 'fee-policies'] });
      onClose();
    },
    onError: (e) => {
      if (isConflict(e)) {
        // Somebody changed it first. Reload the list so the row shows what is true now.
        void qc.invalidateQueries({ queryKey: ['admin', 'fee-policies'] });
        setError(`${errorMessage(e)} The list has been reloaded. Check the policy and try again.`);
      } else setError(errorMessage(e));
    },
  });

  const tooShort = reason.trim().length < MIN_REASON;

  return (
    <Dialog open={!!policy} onClose={onClose} title="Ask to switch off fee policy">
      {policy && (
        <div className="space-y-3">
          <p className="text-brand-ui text-text-secondary">
            Stop the policy <strong className="text-text-primary">{termsLabel(policy)}</strong> for{' '}
            <strong className="text-text-primary">{targetName(policy)}</strong>. When another
            administrator approves, new orders pay the normal booking fee. Until then the policy
            stays live.
          </p>
          <p className="text-brand-ui text-text-secondary">
            Bookings already made keep the fee they were charged.
          </p>
          <Textarea
            label="Reason"
            rows={3}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setError(undefined);
            }}
            hint={`At least ${MIN_REASON} characters.`}
          />
          {error && (
            <p role="alert" className="text-brand-ui text-status-error">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={deactivate.isPending}
              disabled={tooShort}
              onClick={() => deactivate.mutate(policy)}
            >
              Ask to switch off
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/* ── Approval (maker-checker) ────────────────────────────────────────────────────── */

/*
  What waits for a second administrator on this policy, the estimated effect, and the actions
  the person looking may take. The API decides; this only hides buttons that would be refused
  (the maker cannot approve their own change, whatever their role) and says why.
*/
function DecisionPanel({
  policy,
  mayEdit,
  mayApprove,
}: {
  policy: PlatformFeePolicyDetail;
  mayEdit: boolean;
  mayApprove: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string>();
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  // A Super Admin approving their own change: ticked on purpose, with a reason.
  const [selfConfirmed, setSelfConfirmed] = useState(false);
  const [selfReason, setSelfReason] = useState('');
  const pending = policy.pendingDecision;
  const impact = useQuery({
    queryKey: ['admin', 'fee-policies', 'impact', policy.id, policy.version],
    queryFn: () => feePolicyApi.impact(policy.id),
    enabled: !!pending,
  });

  useEffect(() => {
    setNote('');
    setError(undefined);
    setSelfConfirmed(false);
    setSelfReason('');
  }, [policy.id, policy.version]);

  const act = useMutation({
    mutationFn: (step: 'approve' | 'reject' | 'withdraw' | 'self-approve') => {
      const v = { version: policy.version };
      const n = note.trim();
      if (step === 'self-approve') {
        const self = { ...v, selfApproval: true as const, reason: selfReason.trim() };
        return pending === 'POLICY'
          ? feePolicyApi.approve(policy.id, self)
          : feePolicyApi.approveDeactivation(policy.id, self);
      }
      if (pending === 'POLICY') {
        if (step === 'approve')
          return feePolicyApi.approve(policy.id, { ...v, note: n || undefined });
        if (step === 'reject') return feePolicyApi.reject(policy.id, { ...v, note: n });
        return feePolicyApi.withdraw(policy.id, v);
      }
      if (step === 'approve') {
        return feePolicyApi.approveDeactivation(policy.id, { ...v, note: n || undefined });
      }
      if (step === 'reject') return feePolicyApi.rejectDeactivation(policy.id, { ...v, note: n });
      return feePolicyApi.withdrawDeactivation(policy.id, v);
    },
    onSuccess: (_r, step) => {
      const done =
        step === 'approve' || step === 'self-approve'
          ? pending === 'POLICY'
            ? 'Approved. The policy prices sales from its start time.'
            : 'Approved. The policy is switched off.'
          : step === 'reject'
            ? 'Not approved. Nothing changed for buyers.'
            : 'Withdrawn. Nothing changed for buyers.';
      toast.push(done, 'success');
      void qc.invalidateQueries({ queryKey: ['admin', 'fee-policies'] });
    },
    onError: (e) => {
      if (isConflict(e)) void qc.invalidateQueries({ queryKey: ['admin', 'fee-policies'] });
      setError(errorMessage(e));
    },
  });

  if (!pending) {
    return mayEdit && mayApprove && canEmergencyDeactivate(policy) ? (
      <EmergencySwitchOff policy={policy} open={emergencyOpen} setOpen={setEmergencyOpen} />
    ) : null;
  }

  const blocked = policy.viewerBlockedReason;
  const noteOk = note.trim().length >= 5;
  const what =
    pending === 'POLICY'
      ? 'This policy is waiting for approval. It does not price any sale yet.'
      : 'A request to switch this policy off is waiting for approval. The policy still prices sales.';
  const request = policy.deactivationRequest;

  return (
    <div className="space-y-3 rounded-md border border-status-warning/40 bg-tint-warning p-3">
      <p className="text-brand-ui font-medium text-text-primary">{what}</p>
      {pending === 'DEACTIVATION' && request && (
        <p className="text-brand-ui text-text-secondary [overflow-wrap:anywhere]">
          Asked by {request.requestedByName ?? 'Unknown'}
          {request.requestedAt ? `, ${dateTime(request.requestedAt)}` : ''}
          {request.reason ? `: ${request.reason}` : ''}
        </p>
      )}
      <div className="text-brand-ui">
        <p className="font-medium text-text-primary">Estimated effect (last 30 days of orders)</p>
        {impact.isLoading ? (
          <Skeleton className="h-10 w-full" />
        ) : impact.isError ? (
          <p className="text-status-error">
            We could not estimate the effect. {errorMessage(impact.error)}
          </p>
        ) : impact.data ? (
          <div className="space-y-1">
            <p className="text-text-secondary">{impactDirectionLabel(impact.data.direction)}</p>
            {impact.data.currencies.length === 0 ? (
              <p className="text-text-muted">No confirmed orders for this target in that time.</p>
            ) : (
              <ul className="space-y-0.5 tabular-nums">
                {impact.data.currencies.map((c) => (
                  <li key={c.currency} className="text-text-secondary">
                    {c.currency}: {c.orders} order{c.orders === 1 ? '' : 's'}, booking fees{' '}
                    {money(c.beforeFeeMinor, c.currency)} now, {money(c.afterFeeMinor, c.currency)}{' '}
                    after ({c.deltaMinor >= 0 ? '+' : '-'}
                    {money(Math.abs(c.deltaMinor), c.currency)}). {c.higher} higher, {c.lower}{' '}
                    lower.
                  </li>
                ))}
              </ul>
            )}
            <p className="text-brand-meta text-text-muted">
              An estimate on today&apos;s schedule. Bookings already made keep their fees.
            </p>
          </div>
        ) : null}
      </div>

      {blocked && policy.viewerMaySelfApprove ? (
        <div className="space-y-2 rounded-md border border-border bg-background-surface p-3">
          <p className="text-brand-ui text-text-secondary">
            {blocked === 'CREATOR' ? 'You created this policy.' : 'You asked for this switch-off.'}{' '}
            As Super Admin you may approve it yourself. It needs your authenticator code, a written
            reason and your confirmation, and it is recorded as a self-approval. Other
            administrators still need a second person.
          </p>
          <Textarea
            label="Why are you approving your own change? (at least 20 characters)"
            rows={2}
            value={selfReason}
            onChange={(e) => {
              setSelfReason(e.target.value);
              setError(undefined);
            }}
            hint="Kept with the decision and in the audit log under your name."
          />
          <label className="flex items-start gap-2 text-brand-ui text-text-primary">
            <input
              type="checkbox"
              className="mt-1"
              checked={selfConfirmed}
              onChange={(e) => setSelfConfirmed(e.target.checked)}
            />
            <span>
              I am approving a change I made myself, as Super Admin. Nobody else has checked it.
            </span>
          </label>
          <div className="flex justify-end">
            <Button
              disabled={!selfConfirmed || selfReason.trim().length < 20}
              loading={act.isPending && act.variables === 'self-approve'}
              onClick={() => act.mutate('self-approve')}
            >
              {pending === 'POLICY' ? 'Approve my own policy' : 'Approve my own switch-off'}
            </Button>
          </div>
        </div>
      ) : blocked ? (
        <p className="text-brand-ui text-text-secondary">
          {blocked === 'CREATOR'
            ? 'You created this policy, so another administrator must decide.'
            : 'You asked for this switch-off, so another administrator must decide.'}
        </p>
      ) : !mayApprove ? (
        <p className="text-brand-ui text-text-secondary">
          Deciding needs the Approve booking fees duty.
        </p>
      ) : null}

      {(mayApprove && !blocked) || (blocked && mayEdit) ? (
        <>
          {mayApprove && !blocked && (
            <Textarea
              label="Note"
              rows={2}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                setError(undefined);
              }}
              hint="Optional when you approve. When you reject, say why in at least 5 characters."
            />
          )}
          {error && (
            <p role="alert" className="text-brand-ui text-status-error">
              {error}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {blocked && mayEdit && (
              <Button
                variant="secondary"
                loading={act.isPending && act.variables === 'withdraw'}
                onClick={() => act.mutate('withdraw')}
              >
                Withdraw
              </Button>
            )}
            {mayApprove && !blocked && (
              <>
                <Button
                  variant="danger"
                  disabled={!noteOk}
                  loading={act.isPending && act.variables === 'reject'}
                  onClick={() => act.mutate('reject')}
                >
                  Reject
                </Button>
                <Button
                  loading={act.isPending && act.variables === 'approve'}
                  onClick={() => act.mutate('approve')}
                >
                  Approve
                </Button>
              </>
            )}
          </div>
        </>
      ) : null}

      {pending === 'DEACTIVATION' && mayEdit && mayApprove && (
        <EmergencySwitchOff policy={policy} open={emergencyOpen} setOpen={setEmergencyOpen} />
      )}
    </div>
  );
}

/*
  Break glass: one person switches a policy off now, without a second approval. Sales go back to
  the approved schedule. Needs both duties, a fresh authenticator code and a real reason; every
  other approver is told to review it.
*/
function EmergencySwitchOff({
  policy,
  open,
  setOpen,
}: {
  policy: PlatformFeePolicyDetail;
  open: boolean;
  setOpen: (v: boolean) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const off = useMutation({
    mutationFn: () =>
      feePolicyApi.emergencyDeactivate(policy.id, {
        version: policy.version,
        reason: reason.trim(),
      }),
    onSuccess: () => {
      toast.push('Switched off now. Other approvers have been told to review it.', 'success');
      setOpen(false);
      setReason('');
      void qc.invalidateQueries({ queryKey: ['admin', 'fee-policies'] });
    },
    onError: (e) => {
      if (isConflict(e)) void qc.invalidateQueries({ queryKey: ['admin', 'fee-policies'] });
      setError(errorMessage(e));
    },
  });
  if (!open) {
    return (
      <div className="flex justify-end">
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          Emergency switch-off
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-md border border-status-error/30 bg-status-error/5 p-3">
      <p className="text-brand-ui text-text-primary">
        Switch this policy off now, without a second approval. New orders pay the normal booking
        fee. Use this only when it cannot wait. It is recorded as an emergency.
      </p>
      <Textarea
        label="What went wrong"
        rows={3}
        value={reason}
        onChange={(e) => {
          setReason(e.target.value);
          setError(undefined);
        }}
        hint="At least 20 characters."
      />
      {error && (
        <p role="alert" className="text-brand-ui text-status-error">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => setOpen(false)}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={reason.trim().length < 20}
          loading={off.isPending}
          onClick={() => off.mutate()}
        >
          Switch off now
        </Button>
      </div>
    </div>
  );
}
