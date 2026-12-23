'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Input,
  Select,
  StatusBadge,
  PageHeader,
  Pagination,
  money,
  currencyForCountry,
  currencySymbol,
  dateOnly,
  useToast,
  errorMessage,
  type Column,
  type Coupon,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';
import {
  couponCurrency,
  couponValueError,
  couponValueToApi,
  couponValueToInput,
  sellingCurrencies,
  storedCouponCurrency,
} from '@/lib/coupon-value';

interface FormState {
  code: string;
  type: 'PERCENT' | 'FIXED';
  value: string;
  /** Empty until chosen: a new code is in the currency most of the venues sell in. */
  currency: string;
  maxRedemptions: string;
  startsAt: string;
  endsAt: string;
  isPublic: boolean;
  publicLabel: string;
  /** Empty = all of the organization's events; otherwise the one event the code is for. */
  eventId: string;
}
const EMPTY: FormState = {
  code: '',
  type: 'PERCENT',
  value: '',
  currency: '',
  maxRedemptions: '',
  startsAt: '',
  endsAt: '',
  // Private by default. A code mailed to lapsed customers or given to one partner is worth
  // exactly its scarcity, and a buyer cannot un-see one that was shown by accident.
  isPublic: false,
  publicLabel: '',
  eventId: '',
};

/** Events a code can be limited to: anything not over, cancelled or archived. */
const SCOPABLE = new Set(['DRAFT', 'UNDER_REVIEW', 'PUBLISHED', 'PAUSED', 'SOLD_OUT']);

export default function PromotionsPage() {
  const { activeOrg } = useOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [page, setPage] = useState(1);
  const [dialog, setDialog] = useState<'create' | 'edit' | null>(null);
  const [editing, setEditing] = useState<Coupon | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState<Coupon | null>(null);

  const invalidate = () => qc.invalidateQueries({ queryKey: ['coupons', activeOrg.id] });

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['coupons', activeOrg.id, page],
    queryFn: () => api.coupons.list(activeOrg.id, { page, pageSize: 20 }),
  });
  /*
    The currencies a fixed amount can be written in: the ones the organization's venues sell in,
    most venues first. A fixed code comes off only bookings in its own currency, so a code in any
    other would be accepted and then refused at every checkout — the API refuses it too.
  */
  const venuesQ = useQuery({
    queryKey: ['venues', activeOrg.id],
    queryFn: () => api.venues.list(activeOrg.id),
  });
  const eventsQ = useQuery({
    queryKey: ['events', activeOrg.id],
    queryFn: () => api.events.list(activeOrg.id),
  });
  // The event a code being edited is for stays on the list even if that event has finished.
  const eventOptions = (eventsQ.data ?? []).filter(
    (e) => SCOPABLE.has(e.status) || e.id === form.eventId,
  );
  const venueCurrencies = (venuesQ.data ?? []).map((v) => currencyForCountry(v.country));
  const { currency: mainCurrency } = couponCurrency(venueCurrencies);
  // The currency the form is in: the one chosen, or the main one for a new code.
  const formCurrency = form.currency || mainCurrency;
  // A code being edited keeps its own currency on the list even if no venue sells in it now.
  const currencyOptions = [...new Set([...sellingCurrencies(venueCurrencies), formCurrency])];

  const validate = (): boolean => {
    const e: Record<string, string> = {};
    if (dialog === 'create') {
      if (!/^[A-Za-z0-9_-]{3,40}$/.test(form.code.trim()))
        e.code = '3–40 letters, numbers, hyphen or underscore.';
    }
    const valueError = couponValueError(form.type, form.value);
    if (valueError) e.value = valueError;
    if (form.maxRedemptions && Number(form.maxRedemptions) <= 0)
      e.maxRedemptions = 'Must be greater than 0.';
    if (form.startsAt && form.endsAt && new Date(form.endsAt) < new Date(form.startsAt))
      e.endsAt = 'End must be on or after start.';
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const save = useMutation({
    mutationFn: async () => {
      const iso = (s: string) => (s ? new Date(s).toISOString() : undefined);
      // Only a fixed amount is money; a percentage means the same in every currency.
      const currency = form.type === 'FIXED' ? { currency: formCurrency } : {};
      if (dialog === 'create') {
        return api.coupons.create({
          organizationId: activeOrg.id,
          code: form.code.trim(),
          type: form.type,
          // Minor units for a fixed amount — see `couponValueToApi`.
          value: couponValueToApi(form.type, form.value),
          ...currency,
          maxRedemptions: form.maxRedemptions ? Number(form.maxRedemptions) : undefined,
          startsAt: iso(form.startsAt),
          endsAt: iso(form.endsAt),
          isPublic: form.isPublic,
          publicLabel: form.publicLabel.trim() || undefined,
          // Omitted = all events, the same as every code made before codes could be limited.
          ...(form.eventId ? { eventId: form.eventId } : {}),
        });
      }
      return api.coupons.update(editing!.id, {
        value: couponValueToApi(form.type, form.value),
        ...currency,
        maxRedemptions: form.maxRedemptions ? Number(form.maxRedemptions) : null,
        startsAt: form.startsAt ? new Date(form.startsAt).toISOString() : null,
        endsAt: form.endsAt ? new Date(form.endsAt).toISOString() : null,
        isPublic: form.isPublic,
        publicLabel: form.publicLabel.trim() || null,
        eventId: form.eventId || null,
      });
    },
    onSuccess: () => {
      toast.push(
        dialog === 'create' ? 'Discount code created.' : 'Discount code updated.',
        'success',
      );
      setDialog(null);
      invalidate();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const toggleStatus = useMutation({
    mutationFn: (c: Coupon) =>
      api.coupons.update(c.id, { status: c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    onSuccess: () => {
      toast.push('Status updated.', 'success');
      invalidate();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const remove = useMutation({
    mutationFn: (c: Coupon) => api.coupons.remove(c.id),
    onSuccess: () => {
      toast.push('Discount code deleted.', 'success');
      setDeleting(null);
      invalidate();
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY);
    setErrors({});
    setDialog('create');
  };
  const openEdit = (c: Coupon) => {
    setEditing(c);
    setForm({
      code: c.code,
      type: c.type,
      value: couponValueToInput(c.type, c.value),
      currency: c.type === 'FIXED' ? storedCouponCurrency(c.currency) : '',
      maxRedemptions: c.maxRedemptions != null ? String(c.maxRedemptions) : '',
      isPublic: Boolean(c.isPublic),
      publicLabel: c.publicLabel ?? '',
      eventId: c.eventId ?? '',
      startsAt: c.startsAt ? c.startsAt.slice(0, 10) : '',
      endsAt: c.endsAt ? c.endsAt.slice(0, 10) : '',
    });
    setErrors({});
    setDialog('edit');
  };
  const submit = () => {
    if (validate()) save.mutate();
  };

  const columns: Column<Coupon>[] = [
    {
      key: 'code',
      header: 'Code',
      render: (c) => <span className="font-mono font-medium">{c.code}</span>,
    },
    {
      key: 'discount',
      header: 'Discount',
      // Each code in its own currency: a rupee code and a dollar code can sit side by side.
      render: (c) =>
        c.type === 'PERCENT' ? `${c.value}%` : money(c.value, storedCouponCurrency(c.currency)),
    },
    {
      key: 'event',
      header: 'Applies to',
      render: (c) => (
        <span className="text-brand-meta text-text-secondary">
          {c.eventId ? (c.event?.title ?? 'One event') : 'All my events'}
        </span>
      ),
    },
    {
      key: 'used',
      header: 'Redemptions',
      render: (c) => `${c.redemptions}${c.maxRedemptions != null ? ` / ${c.maxRedemptions}` : ''}`,
    },
    {
      key: 'window',
      header: 'Window',
      render: (c) =>
        c.startsAt || c.endsAt
          ? `${c.startsAt ? dateOnly(c.startsAt) : '…'} – ${c.endsAt ? dateOnly(c.endsAt) : '…'}`
          : 'Always',
    },
    {
      key: 'visibility',
      header: 'Visibility',
      // Worth a column of its own: whether a code is being advertised is the difference
      // between a promotion and a leak, and it should be readable at a glance rather than
      // only by opening the edit dialog.
      render: (c) => (
        <span className="text-brand-meta text-text-secondary">
          {c.isPublic ? 'Shown at checkout' : 'Private — typed only'}
        </span>
      ),
    },
    { key: 'status', header: 'Status', render: (c) => <StatusBadge status={c.status} /> },
    {
      key: 'actions',
      header: '',
      render: (c) => (
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={() => openEdit(c)}>
            Edit
          </Button>
          <Button
            size="sm"
            variant="outline"
            loading={toggleStatus.isPending}
            onClick={() => toggleStatus.mutate(c)}
          >
            {c.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={c.redemptions > 0}
            title={
              c.redemptions > 0
                ? 'Redeemed codes cannot be deleted — deactivate instead.'
                : undefined
            }
            onClick={() => setDeleting(c)}
          >
            Delete
          </Button>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Discount codes"
        description="Create and manage discount codes buyers can apply at checkout, for all your events or just one."
        action={<Button onClick={openCreate}>New discount code</Button>}
      />

      <DataTable
        columns={columns}
        rows={data?.data ?? []}
        rowKey={(c) => c.id}
        loading={isLoading}
        error={isError ? 'We couldn’t load discount codes.' : undefined}
        onRetry={refetch}
        empty={
          <EmptyState
            title="No discount codes yet"
            hint="Create a code to offer a percentage or fixed discount at checkout."
          />
        }
      />
      {data && data.meta.totalPages > 1 && (
        <Pagination page={data.meta.page} totalPages={data.meta.totalPages} onChange={setPage} />
      )}

      <Dialog
        open={dialog !== null}
        onClose={() => setDialog(null)}
        title={dialog === 'create' ? 'New discount code' : 'Edit discount code'}
      >
        <div className="space-y-4">
          {dialog === 'create' ? (
            <Input
              id="code"
              label="Code"
              placeholder="SUMMER25"
              value={form.code}
              error={errors.code}
              onChange={(e) => setForm({ ...form, code: e.target.value })}
            />
          ) : (
            <p className="text-brand-meta text-text-muted">
              Code <span className="font-mono font-medium text-text-primary">{editing?.code}</span>{' '}
              (the code and type can’t be changed).
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Select
              id="type"
              label="Type"
              value={form.type}
              disabled={dialog === 'edit'}
              onChange={(e) => setForm({ ...form, type: e.target.value as FormState['type'] })}
            >
              <option value="PERCENT">Percentage</option>
              <option value="FIXED">Fixed amount</option>
            </Select>
            <Input
              id="value"
              label={
                form.type === 'PERCENT'
                  ? 'Percent (1–100)'
                  : `Amount (${currencySymbol(formCurrency)})`
              }
              type="number"
              min={0}
              step={form.type === 'PERCENT' ? 1 : 0.01}
              value={form.value}
              error={errors.value}
              onChange={(e) => setForm({ ...form, value: e.target.value })}
            />
          </div>
          {form.type === 'FIXED' && currencyOptions.length > 1 && (
            <>
              <Select
                id="currency"
                label="Currency"
                value={formCurrency}
                onChange={(e) => setForm({ ...form, currency: e.target.value })}
              >
                {currencyOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
              <p className="text-brand-meta text-text-muted">
                Your venues sell in more than one currency. A fixed amount comes off bookings in
                this currency only &mdash; create a separate code for each currency you want to
                discount.
              </p>
            </>
          )}
          <Select
            id="eventId"
            label="Applies to"
            value={form.eventId}
            // A used code keeps its event: its bookings were priced under it.
            disabled={dialog === 'edit' && (editing?.redemptions ?? 0) > 0}
            onChange={(e) => setForm({ ...form, eventId: e.target.value })}
          >
            <option value="">All my events</option>
            {eventOptions.map((ev) => (
              <option key={ev.id} value={ev.id}>
                {ev.title}
              </option>
            ))}
          </Select>
          <p className="-mt-2 text-brand-meta text-text-muted">
            {dialog === 'edit' && (editing?.redemptions ?? 0) > 0
              ? 'This code has been used, so the event it applies to cannot change. Create a new code for another event.'
              : form.eventId
                ? 'Buyers can use this code for this event only. On your other events it is refused with a short explanation.'
                : 'Buyers can use this code for any of your events.'}
          </p>
          <Input
            id="max"
            label="Max redemptions (optional)"
            type="number"
            value={form.maxRedemptions}
            error={errors.maxRedemptions}
            onChange={(e) => setForm({ ...form, maxRedemptions: e.target.value })}
          />
          <div className="grid grid-cols-2 gap-3">
            <Input
              id="startsAt"
              label="Starts (optional)"
              type="date"
              value={form.startsAt}
              onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
            />
            <Input
              id="endsAt"
              label="Ends (optional)"
              type="date"
              value={form.endsAt}
              error={errors.endsAt}
              onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
            />
          </div>

          {/*
            Publishing is opt-in, and worth pausing over.

            A code you mailed to lapsed customers, gave to one partner, or handed an
            influencer is worth exactly its scarcity. Showing it to every buyer destroys that
            silently, and there is no undo — a code people have already seen cannot be unseen.
            Unpublished codes still work perfectly; buyers type them.
          */}
          <div className="rounded-md border border-border p-3">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={form.isPublic}
                onChange={(e) => setForm({ ...form, isPublic: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-action-primary"
              />
              <span>
                <span className="text-brand-control font-medium text-text-primary">
                  Show this code to every buyer at checkout
                </span>
                <span className="mt-0.5 block text-brand-meta text-text-muted">
                  Off by default. Leave it off for a code you sent to specific people — it still
                  works when they type it, and stays worth something.
                </span>
              </span>
            </label>
            {form.isPublic && (
              <Input
                id="publicLabel"
                className="mt-3"
                label="How to describe it (optional)"
                placeholder="e.g. 10% off your first booking"
                value={form.publicLabel}
                onChange={(e) => setForm({ ...form, publicLabel: e.target.value })}
              />
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button loading={save.isPending} onClick={submit}>
              {dialog === 'create' ? 'Create' : 'Save'}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete discount code?"
      >
        <div className="space-y-4">
          <p className="text-brand-control text-text-secondary">
            Delete <span className="font-mono font-medium">{deleting?.code}</span>? This can’t be
            undone.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={remove.isPending}
              onClick={() => remove.mutate(deleting!)}
            >
              Delete
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
