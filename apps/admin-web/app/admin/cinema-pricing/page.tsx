'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  api,
  Button,
  Card,
  DataTable,
  EmptyState,
  Pagination,
  Input,
  Select,
  Dialog,
  PageHeader,
  ButtonLink,
  ErrorState,
  useToast,
  errorMessage,
  money,
  dateOnly,
  type Column,
  type CinemaPricingPolicyRow,
  MARKETS,
  marketFor,
} from '@eticketsgo/web-kit';
import { NO_READ_ACCESS, READ_ONLY_NOTE, useConfigAccess } from '@/lib/capabilities';
import { CLIMATE_OPTIONS, FORMAT_OPTIONS, LOCAL_BODY_OPTIONS } from '@/lib/cinema-legal-type';
import {
  OPENING_FILTER,
  changeCountry,
  changeRegion,
  clearedFilter,
  emptyListCopy,
  inspectParams,
  listParams,
  placeLabel,
  reconcileFilter,
  visibleControls,
  type PlaceFilter,
} from '@/lib/cinema-pricing-filters';

/**
 * The cinema pricing rule table, as an administrator edits it.
 *
 * ── WHY THERE IS NO EDIT BUTTON ON AN ACTIVE ROW ───────────────────────────────────
 * Editing an ACTIVE policy would rewrite the financial interpretation of every order sold
 * under it. Bookings carry their own snapshot so totals stay safe, but the audit trail would
 * then disagree with invoices already in customers' hands, which is a worse problem than the
 * one in-place editing solves. ACTIVE rows offer Supersede and Disable; DRAFT rows offer
 * Edit and Activate. The server refuses the rest regardless — this only stops an admin being
 * offered a button that will fail.
 *
 * ── WHY THE NUMBERS ARE NOT VALIDATED HERE ─────────────────────────────────────────
 * They are law, and this screen has no opinion about law. What it does have is the shape:
 * a CAPPED policy needs a cap, an amount needs a treatment. Those the server and the database
 * both refuse, and the errors they return are shown verbatim because they are written for
 * the person reading this page.
 */
// Opaque tint tokens, not a 10% wash of the status colour: on the dark console surface the wash
// left "DISABLED" at 4.39:1 (QA axe sweep, 2026-10-10). The token-contrast test holds these pairs to AA.
const STATUS_TONE: Record<string, string> = {
  ACTIVE: 'bg-tint-success text-status-success',
  DRAFT: 'bg-tint-warning text-status-warning',
  SUPERSEDED: 'bg-background-subtle text-text-secondary',
  DISABLED: 'bg-tint-error text-status-error',
};

/**
 * The currency a policy's amounts are in. Was hardcoded to rupees, which would have shown a
 * future United States ceiling as INR; a wildcard policy falls back to the country's currency.
 */
const currencyOf = (p: Pick<CinemaPricingPolicyRow, 'currency' | 'country'>, fallback?: string) =>
  p.currency && p.currency !== '*'
    ? p.currency
    : (fallback ?? marketFor(p.country)?.currency ?? 'INR');

const scopeOf = (p: CinemaPricingPolicyRow) =>
  [
    p.region !== '*' ? p.region : p.country,
    p.district !== '*' ? p.district : null,
    p.city !== '*' ? p.city : null,
    p.localBodyType?.replace(/_/g, ' ').toLowerCase(),
    p.cinemaFormat?.replace(/_/g, ' ').toLowerCase(),
    p.climateType?.replace(/_/g, '-').toLowerCase(),
    p.seatCategory?.replace(/_/g, '-').toLowerCase(),
  ]
    .filter(Boolean)
    .join(' · ');

const LOCAL_BODIES = [
  'MUNICIPAL_CORPORATION',
  'MUNICIPALITY',
  'NAGAR_PANCHAYAT',
  'GRAM_PANCHAYAT',
  'OTHER',
] as const;
const FORMATS = ['MULTIPLEX', 'SINGLE_SCREEN', 'SPECIAL_THEATRE'] as const;
const CLIMATES = ['AC', 'AIR_COOLED', 'NON_AC'] as const;
const TREATMENTS = [
  'NOT_APPLICABLE',
  'INCLUDED_IN_TICKET_PRICE',
  'ADDED_TO_TICKET_PRICE',
  'UNCONFIRMED',
] as const;
const FEE_POLICIES = [
  'ALLOWED',
  'CAPPED',
  'INCLUDED_IN_TICKET_PRICE',
  'PROHIBITED',
  'REQUIRES_APPROVAL',
] as const;

/**
 * Write down a rate order.
 *
 * ── WHY THIS SCREEN COULD NOT CREATE ONE ───────────────────────────────
 * It could activate and disable policies and had no way to add one, so every policy on the
 * platform came from a seed script and a regulator issuing a new order meant a deployment.
 * The endpoint existed the whole time; only the form was missing.
 *
 * ── WHY IT MAKES A DRAFT ──────────────────────────────────────────
 * An ACTIVE policy decides what a cinema may charge and how a maintenance charge is treated
 * on an invoice. The service refuses to edit one, because editing would rewrite the financial
 * interpretation of orders already sold under it — so writing a policy and putting it into
 * force are two separate acts, with the resolver above available in between to check it.
 *
 * ── WHAT IS DELIBERATELY NOT PREFILLED ──────────────────────────────
 * No rates, no caps, no defaults that look like law. Every number here comes off a government
 * order, and the reference to that order is required — a policy nobody can trace to a
 * document is a number somebody invented.
 */
function NewPolicyDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState({
    country: 'India',
    region: '',
    district: '',
    city: '',
    localBodyType: 'MUNICIPAL_CORPORATION',
    cinemaFormat: 'MULTIPLEX',
    climateType: 'AC',
    seatCategory: '',
    maintenanceChargeMinor: '',
    maintenanceTreatment: 'UNCONFIRMED',
    onlineFeePolicy: 'REQUIRES_APPROVAL',
    onlineFeeCapMinor: '',
    ticketPriceMaxMinor: '',
    effectiveFrom: '',
    regulatoryReference: '',
    regulatoryDocumentUrl: '',
  });
  const market = marketFor(form.country);
  const currency = market?.currency ?? 'INR';
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));

  const create = useMutation({
    mutationFn: () =>
      api.admin.createCinemaPricingPolicy({
        country: form.country,
        region: form.region,
        district: form.district,
        city: form.city,
        // Follows the country, like every other price on this platform.
        currency,
        localBodyType: form.localBodyType,
        cinemaFormat: form.cinemaFormat,
        climateType: form.climateType,
        seatCategory: form.seatCategory.trim() || null,
        maintenanceChargeMinor: Number(form.maintenanceChargeMinor || 0),
        maintenanceTreatment: form.maintenanceTreatment,
        onlineFeePolicy: form.onlineFeePolicy,
        onlineFeeCapMinor:
          form.onlineFeePolicy === 'CAPPED' ? Number(form.onlineFeeCapMinor || 0) : null,
        ticketPriceMaxMinor: form.ticketPriceMaxMinor ? Number(form.ticketPriceMaxMinor) : null,
        effectiveFrom: form.effectiveFrom,
        regulatoryReference: form.regulatoryReference.trim(),
        regulatoryDocumentUrl: form.regulatoryDocumentUrl.trim() || null,
      }),
    onSuccess: async () => {
      toast.push('Draft policy created. Review it, then activate.');
      await qc.invalidateQueries({ queryKey: ['cinema-pricing-policies'] });
      onClose();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  /* The scope and the paper trail. Without either it cannot be resolved or defended. */
  const invalid = !form.region.trim() || !form.effectiveFrom || !form.regulatoryReference.trim();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New pricing policy (draft)"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => create.mutate()} disabled={invalid} loading={create.isPending}>
            Create draft
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <p className="text-brand-meta text-text-secondary">
          Creates a DRAFT. Nothing changes what a customer is charged until it is activated, and an
          active policy can only be replaced — never edited.
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Select
            label="Country"
            value={form.country}
            // A district or city typed for the old country or state is not a place in the new one.
            onChange={(e) => set({ country: e.target.value, region: '', district: '', city: '' })}
          >
            {MARKETS.map((m) => (
              <option key={m.code} value={m.name}>
                {m.name}
              </option>
            ))}
          </Select>
          <Select
            label={market?.regionLabel ?? 'State'}
            value={form.region}
            onChange={(e) => set({ region: e.target.value, district: '', city: '' })}
          >
            <option value="">Select…</option>
            {(market?.regions ?? []).map((r) => (
              <option key={r.name} value={r.name}>
                {r.name}
              </option>
            ))}
          </Select>
          <Input
            label="District"
            hint="Blank applies it to the whole state."
            value={form.district}
            onChange={(e) => set({ district: e.target.value })}
          />
          <Input
            label="City"
            hint="Blank applies it to the whole district."
            value={form.city}
            onChange={(e) => set({ city: e.target.value })}
          />
          <Select
            label="Local body"
            value={form.localBodyType}
            onChange={(e) => set({ localBodyType: e.target.value })}
          >
            {LOCAL_BODIES.map((v) => (
              <option key={v} value={v}>
                {v.replace(/_/g, ' ')}
              </option>
            ))}
          </Select>
          <Select
            label="Format"
            value={form.cinemaFormat}
            onChange={(e) => set({ cinemaFormat: e.target.value })}
          >
            {FORMATS.map((v) => (
              <option key={v} value={v}>
                {v.replace(/_/g, ' ')}
              </option>
            ))}
          </Select>
          <Select
            label="Climate"
            value={form.climateType}
            onChange={(e) => set({ climateType: e.target.value })}
          >
            {CLIMATES.map((v) => (
              <option key={v} value={v}>
                {v.replace(/_/g, ' ')}
              </option>
            ))}
          </Select>
          <Input
            label="Seat class"
            placeholder="e.g. REGULAR"
            hint="Blank applies it to every class."
            value={form.seatCategory}
            onChange={(e) => set({ seatCategory: e.target.value })}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Input
            label={`Maximum ticket price (minor units, ${currency})`}
            inputMode="numeric"
            hint="Blank if the order sets no ceiling."
            value={form.ticketPriceMaxMinor}
            onChange={(e) => set({ ticketPriceMaxMinor: e.target.value })}
          />
          <Input
            label={`Maintenance charge (minor units, ${currency})`}
            inputMode="numeric"
            value={form.maintenanceChargeMinor}
            onChange={(e) => set({ maintenanceChargeMinor: e.target.value })}
          />
          <Select
            label="Maintenance treatment"
            value={form.maintenanceTreatment}
            hint="Whether the charge sits inside the ticket price or is added to it."
            onChange={(e) => set({ maintenanceTreatment: e.target.value })}
          >
            {TREATMENTS.map((v) => (
              <option key={v} value={v}>
                {v.replace(/_/g, ' ')}
              </option>
            ))}
          </Select>
          <Select
            label="Online booking fee"
            value={form.onlineFeePolicy}
            onChange={(e) => set({ onlineFeePolicy: e.target.value })}
          >
            {FEE_POLICIES.map((v) => (
              <option key={v} value={v}>
                {v.replace(/_/g, ' ')}
              </option>
            ))}
          </Select>
          {form.onlineFeePolicy === 'CAPPED' && (
            <Input
              label={`Fee cap (minor units, ${currency})`}
              inputMode="numeric"
              hint="A cap of zero means no fee may be charged, which is not the same as no cap."
              value={form.onlineFeeCapMinor}
              onChange={(e) => set({ onlineFeeCapMinor: e.target.value })}
            />
          )}
          <Input
            label="Effective from"
            type="date"
            value={form.effectiveFrom}
            onChange={(e) => set({ effectiveFrom: e.target.value })}
          />
        </div>

        <Input
          label="Regulatory reference"
          placeholder="e.g. G.O.Ms.No.13, Home (General-A) Department, dated 07-03-2022"
          hint="Required. A policy nobody can trace to a document is a number somebody invented."
          value={form.regulatoryReference}
          onChange={(e) => set({ regulatoryReference: e.target.value })}
        />
        <Input
          label="Link to the order (optional)"
          value={form.regulatoryDocumentUrl}
          onChange={(e) => set({ regulatoryDocumentUrl: e.target.value })}
        />
      </div>
    </Dialog>
  );
}

export default function CinemaPricingPolicies() {
  const qc = useQueryClient();
  const toast = useToast();
  const [drafting, setDrafting] = useState(false);
  // Opened with PLATFORM_CONFIG_READ; drafting, activating and disabling need PLATFORM_CONFIG.
  const access = useConfigAccess();
  const mayEdit = access.mayEdit;
  /*
    ── ONE FILTER FOR THE RESOLVER AND THE LIST ───────────────────────────────────────
    The country, state and city below drive both cards. They used to drive only the resolver:
    the list ignored them and showed Andhra Pradesh under every country, and changing the
    country kept India's local body and seat class. The reset rules live in
    `lib/cinema-pricing-filters.ts`, where they are tested.
  */
  const [filter, setFilter] = useState<PlaceFilter>(OPENING_FILTER);
  const [page, setPage] = useState(1);
  const update = (next: PlaceFilter) => {
    setFilter(next);
    setPage(1);
  };

  const q = useQuery({
    queryKey: ['cinema-pricing-policies', listParams(filter, page)],
    queryFn: () => api.admin.cinemaPricingPolicyPage(listParams(filter, page)),
    enabled: access.mayRead,
    // Paging keeps the old rows on screen; `isPlaceholderData` says they are not this filter's.
    placeholderData: keepPreviousData,
  });
  // The facets that belong to THIS filter, never the previous country's.
  const facets = q.data && !q.isPlaceholderData ? q.data.facets : undefined;
  const show = visibleControls(facets ?? q.data?.facets);
  const market = marketFor(filter.country);

  // Clear whatever the jurisdiction turned out not to offer (a city, a seat class, a control).
  useEffect(() => {
    if (facets) setFilter((f) => reconcileFilter(f, facets));
  }, [facets]);

  const inspectArgs = inspectParams(filter, facets);
  const inspectQ = useQuery({
    queryKey: ['cinema-pricing-inspect', inspectArgs],
    queryFn: () => api.admin.inspectCinemaPricing(inspectArgs),
    // Asked only once the form is known to describe a real place, so it never answers for one
    // that is about to be cleared.
    enabled: access.mayRead && !!facets && reconcileFilter(filter, facets) === filter,
  });

  const act = useMutation({
    mutationFn: ({ id, what }: { id: string; what: 'activate' | 'disable' }) =>
      what === 'activate'
        ? api.admin.activateCinemaPricingPolicy(id)
        : api.admin.disableCinemaPricingPolicy(id),
    onSuccess: async (_r, v) => {
      toast.push(v.what === 'activate' ? 'Policy activated.' : 'Policy disabled.');
      await qc.invalidateQueries({ queryKey: ['cinema-pricing-policies'] });
      await qc.invalidateQueries({ queryKey: ['cinema-pricing-inspect'] });
    },
    // Shown verbatim: the server's refusals name the order and say what to fix.
    onError: (e) => toast.push(errorMessage(e)),
  });

  const allColumns: Column<CinemaPricingPolicyRow>[] = [
    {
      key: 'scope',
      header: 'Scope',
      render: (p) => (
        <div>
          <div className="font-medium text-text-primary">{scopeOf(p)}</div>
          <div className="text-brand-meta text-text-muted">{p.regulatoryReference}</div>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (p) => (
        <span
          className={`rounded-md px-2 py-0.5 text-brand-meta font-medium ${STATUS_TONE[p.status]}`}
        >
          {p.status} · v{p.version}
        </span>
      ),
    },
    {
      key: 'effective',
      header: 'Effective',
      render: (p) => (
        <span className="text-brand-meta">
          {dateOnly(p.effectiveFrom)}
          {p.effectiveTo ? ` → ${dateOnly(p.effectiveTo)}` : ''}
        </span>
      ),
    },
    {
      key: 'maintenance',
      header: 'Maintenance',
      render: (p) =>
        p.maintenanceChargeMinor > 0 ? (
          <span
            className={p.maintenanceTreatment === 'UNCONFIRMED' ? 'text-status-warning' : undefined}
          >
            {money(p.maintenanceChargeMinor, currencyOf(p))}{' '}
            {p.maintenanceTreatment === 'INCLUDED_IN_TICKET_PRICE'
              ? 'included'
              : p.maintenanceTreatment === 'ADDED_TO_TICKET_PRICE'
                ? 'added'
                : /* The state that exists so nobody has to invent one. */ 'treatment unconfirmed'}
          </span>
        ) : (
          <span className="text-text-muted">—</span>
        ),
    },
    {
      key: 'fee',
      numeric: true,
      header: 'Online fee',
      render: (p) => (
        <span className="text-brand-meta">
          {p.onlineFeePolicy.replace(/_/g, ' ').toLowerCase()}
          {p.onlineFeeCapMinor != null ? ` · max ${money(p.onlineFeeCapMinor, currencyOf(p))}` : ''}
        </span>
      ),
    },
    {
      key: 'ceiling',
      header: 'Max price',
      render: (p) =>
        p.ticketPriceMaxMinor != null ? (
          money(p.ticketPriceMaxMinor, currencyOf(p))
        ) : (
          // Said in words, because a blank cell reads as "no limit" and this means
          // "no limit recorded" — which is a different and much more dangerous thing.
          <span className="text-text-muted">not recorded</span>
        ),
    },
    {
      key: 'updated',
      header: 'Last changed',
      render: (p) => (
        <span className="text-brand-meta text-text-muted">{dateOnly(p.updatedAt)}</span>
      ),
    },
    {
      key: 'actions',
      header: '',
      render: (p) => (
        <div className="flex gap-2">
          {/* DRAFT rows can become live. Nothing else can be edited into being live. */}
          {p.status === 'DRAFT' && (
            <Button
              size="sm"
              loading={act.isPending}
              onClick={() => act.mutate({ id: p.id, what: 'activate' })}
            >
              Activate
            </Button>
          )}
          {p.status === 'ACTIVE' && (
            <Button
              size="sm"
              variant="secondary"
              loading={act.isPending}
              onClick={() => act.mutate({ id: p.id, what: 'disable' })}
            >
              Disable
            </Button>
          )}
        </div>
      ),
    },
  ];

  const columns = mayEdit ? allColumns : allColumns.filter((c) => c.key !== 'actions');

  // Until the operator is known nothing is fetched, so say so rather than show an empty list.
  if (!access.known || !access.mayRead) {
    return (
      <div className="space-y-6">
        <PageHeader title="Cinema pricing policies" />
        <Card>
          <p className="text-brand-ui text-text-secondary">
            {access.known ? NO_READ_ACCESS : 'Loading...'}
          </p>
        </Card>
      </div>
    );
  }

  if (q.isError)
    return <ErrorState message={errorMessage(q.error)} onRetry={() => void q.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Cinema pricing policies"
        description="Government orders as configuration. History is superseded, never edited."
        action={
          <div className="flex flex-wrap gap-2">
            {/*
              Each cinema's legal type is what these policies match on (local body, format,
              cooling), so it is set from here rather than from a nav entry of its own.
            */}
            <ButtonLink href="/admin/cinema-pricing/legal-types" variant="secondary">
              Cinema legal types
            </ButtonLink>
            {mayEdit && <Button onClick={() => setDrafting(true)}>New policy</Button>}
          </div>
        }
      />

      {!mayEdit && <p className="text-brand-ui text-text-secondary">{READ_ONLY_NOTE}</p>}

      {/*
        ── THERE WAS NO WAY TO ADD ONE ───────────────────────────────────────────────
        The screen could activate and disable policies and could not create one, so every
        policy on the platform came from a seed script. A regulator issuing a new order meant
        a deployment.

        It creates a DRAFT, deliberately. An ACTIVE policy rewrites the financial
        interpretation of every order sold under it, which is why the service refuses to edit
        one — so a new policy is written, checked with the resolver above, and activated as a
        separate act.
      */}
      <NewPolicyDialog open={drafting} onClose={() => setDrafting(false)} />

      <Card title="Jurisdiction">
        {/*
          ── COUNTRY FIRST, AND ONLY REAL PLACES ───────────────────────────────────────
          This screen opened on India with a typed "State" box and no country at all, which
          reads as "this feature is for India". It is not: the model is country/region/city,
          and a rate order is a thing several jurisdictions issue.

          The city was then a free-text box, so "Vijayawada" under Telangana was accepted and
          the resolver answered for a place that does not exist. It is now chosen from the
          cities a cinema is in or a policy names in the chosen state, and is cleared when the
          state changes.
        */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Select
            label="Country"
            value={filter.country}
            onChange={(e) => update(changeCountry(filter, e.target.value))}
          >
            {MARKETS.map((m) => (
              <option key={m.code} value={m.name}>
                {m.name}
              </option>
            ))}
          </Select>
          <Select
            label={market?.regionLabel ?? 'State'}
            value={filter.region}
            onChange={(e) => update(changeRegion(filter, e.target.value))}
          >
            <option value="">Whole country</option>
            {(market?.regions ?? []).map((r) => (
              <option key={r.name} value={r.name}>
                {r.name}
              </option>
            ))}
          </Select>
          <Select
            label="City"
            value={filter.city}
            disabled={!filter.region}
            hint={
              !filter.region
                ? `Choose a ${(market?.regionLabel ?? 'state').toLowerCase()} first.`
                : facets && facets.cities.length === 0
                  ? 'No cinema or policy names a city here yet.'
                  : 'Cities a cinema is in or a policy names.'
            }
            onChange={(e) => update({ ...filter, city: e.target.value })}
          >
            <option value="">{filter.region ? `All of ${filter.region}` : 'Any city'}</option>
            {(facets?.cities ?? []).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>
        </div>
        <div className="mt-3 flex justify-end">
          <Button variant="secondary" size="sm" onClick={() => update(clearedFilter())}>
            Clear filters
          </Button>
        </div>
      </Card>

      <Card title="What applies right now">
        <p className="mb-3 text-brand-meta text-text-secondary">
          Answers the question an organizer asks as &quot;why can&apos;t I publish?&quot;. It reads
          the same resolver the checkout uses, so it cannot disagree with what a customer would be
          charged.
        </p>
        {/*
          ── ONE PLACE HERE, A JURISDICTION BELOW ──────────────────────────────────────
          The resolver answers for one exact place and one kind of cinema, and picks a single
          winning policy. The list below shows every policy recorded anywhere in the chosen
          jurisdiction, in every status. They read the same filter but answer different
          questions, so the difference is said in words rather than left to look like a
          disagreement.
        */}
        <p className="mb-3 text-brand-meta text-text-secondary">
          This answers for one exact place, <strong>{placeLabel(filter)}</strong>
          {show.localBodyType || show.cinemaFormat || show.climateType || show.seatCategory
            ? ', for a cinema of the type chosen here'
            : ''}
          . The list below shows every policy in the selected jurisdiction, in any status, so it can
          include policies that would not apply to this one cinema.
        </p>

        {/*
          India-only questions. Local body, format, climate and seat class are asked only where
          a policy in the country prices by them, which today is India. Elsewhere they asked
          about a regulation that does not exist there and were sent to the resolver anyway.
        */}
        {(show.localBodyType || show.cinemaFormat || show.climateType || show.seatCategory) && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {show.localBodyType && (
              <Select
                label="Local body"
                value={filter.localBodyType}
                onChange={(e) => setFilter({ ...filter, localBodyType: e.target.value })}
              >
                <option value="">Not set</option>
                {LOCAL_BODY_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
            {show.cinemaFormat && (
              <Select
                label="Format"
                value={filter.cinemaFormat}
                onChange={(e) => setFilter({ ...filter, cinemaFormat: e.target.value })}
              >
                <option value="">Not set</option>
                {FORMAT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
            {show.climateType && (
              <Select
                label="Climate"
                value={filter.climateType}
                onChange={(e) => setFilter({ ...filter, climateType: e.target.value })}
              >
                <option value="">Not set</option>
                {CLIMATE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
            {show.seatCategory && (
              <Select
                label="Seat class"
                value={filter.seatCategory}
                hint="The classes the policies in this country price."
                onChange={(e) => setFilter({ ...filter, seatCategory: e.target.value })}
              >
                <option value="">Any class</option>
                {(facets ?? q.data?.facets)?.classifications.seatCategories.map((c) => (
                  <option key={c} value={c}>
                    {c.replace(/_/g, ' ')}
                  </option>
                ))}
              </Select>
            )}
          </div>
        )}

        {inspectQ.data && (
          <div className="mt-4 rounded-md border border-border bg-background-subtle p-3">
            <p className="font-medium text-text-primary">{inspectQ.data.status}</p>
            <p className="mt-1 text-brand-meta text-text-secondary">{inspectQ.data.explanation}</p>
            {inspectQ.data.policy?.ticketPriceMaxMinor != null && (
              <p className="mt-2 text-brand-meta text-text-secondary">
                Maximum permitted ticket price:{' '}
                <strong>
                  {money(
                    inspectQ.data.policy.ticketPriceMaxMinor,
                    currencyOf(inspectQ.data.policy, market?.currency),
                  )}
                </strong>
              </p>
            )}
          </div>
        )}
      </Card>

      <Card title={`Policies in ${placeLabel(filter)}`}>
        <p className="mb-3 text-brand-meta text-text-secondary">
          Every policy that applies anywhere in the selected jurisdiction, including nationwide and
          statewide ones, in every status.
        </p>
        <DataTable
          columns={columns}
          rows={q.data?.data}
          loading={q.isLoading}
          rowKey={(p) => p.id}
          empty={
            <EmptyState
              compact
              {...emptyListCopy(filter, facets ?? q.data?.facets)}
              action={
                <Button variant="secondary" size="sm" onClick={() => update(clearedFilter())}>
                  Clear filters
                </Button>
              }
            />
          }
        />
        {q.data && (
          <div className="mt-3">
            <Pagination page={page} totalPages={q.data.meta.totalPages} onChange={setPage} />
          </div>
        )}
        <p className="mt-3 text-brand-meta text-text-muted">
          An ACTIVE policy cannot be edited. Replace it with a new version instead, so what was
          already sold under it stays readable.
        </p>
      </Card>
    </div>
  );
}
