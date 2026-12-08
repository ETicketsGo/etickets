'use client';

/*
  ── RECORD A PAYMENT ALREADY MADE ───────────────────────────────────────────────────────
  For money that has already left: the owner paid the organizer by UPI, PhonePe or a bank
  transfer outside ETicketsGo. This page RECORDS that payment against the bookings it covered,
  with its reference, date, funding and receipt. It never sends money, and it never marks the
  payment provider's settlement as received - that is tracked separately.

  Super Admin with the payout-execute duty; the API asks for a fresh authenticator code.
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import {
  api,
  Badge,
  Button,
  Card,
  ErrorState,
  EXTERNAL_PAYOUT_METHOD_LABEL,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Textarea,
  errorMessage,
  money,
  recordedAt,
  useToast,
  type ExternalPayoutCandidates,
  type ExternalPayoutMethod,
} from '@eticketsgo/web-kit';
import { useMayRecordExternal } from '@/components/external-payout';
import { toMinor } from '@/lib/money-input';

const METHODS = Object.keys(EXTERNAL_PAYOUT_METHOD_LABEL) as ExternalPayoutMethod[];

export default function RecordExternalPayoutPage() {
  const { orgId } = useParams<{ orgId: string }>();
  const currency = (useSearchParams().get('currency') ?? 'INR').toUpperCase();
  const q = useQuery({
    queryKey: ['admin', 'external-candidates', orgId, currency],
    queryFn: () => api.admin.externalPayoutCandidates(orgId, currency),
  });
  if (q.isLoading) return <Skeleton className="h-96 w-full" />;
  if (q.isError || !q.data)
    return (
      <ErrorState
        message="We couldn't load what this organizer is owed. Please try again."
        onRetry={() => q.refetch()}
      />
    );
  return <RecordForm data={q.data} />;
}

function RecordForm({ data }: { data: ExternalPayoutCandidates }) {
  const router = useRouter();
  const qc = useQueryClient();
  const toast = useToast();
  const mayRecord = useMayRecordExternal();
  const cur = data.currency;
  const m = (minor: number) => money(minor, cur);
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set(data.lines.map((l) => l.bookingId)),
  );
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<ExternalPayoutMethod>('PHONEPE');
  const [methodDetail, setMethodDetail] = useState('');
  const [reference, setReference] = useState('');
  const [paidAt, setPaidAt] = useState('');
  const [funding, setFunding] = useState<'COMPANY' | 'OWNER_FUNDED' | ''>('');
  const [beneficiaryName, setBeneficiaryName] = useState('');
  const [beneficiaryAccount, setBeneficiaryAccount] = useState('');
  const [reason, setReason] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [attested, setAttested] = useState(false);

  const selectedMinor = useMemo(
    () => data.lines.filter((l) => chosen.has(l.bookingId)).reduce((t, l) => t + l.netMinor, 0),
    [data.lines, chosen],
  );
  const typed = toMinor(amount);
  const amountError =
    amount && typed === null
      ? 'Enter an amount like 5535.00'
      : typed !== null && typed !== selectedMinor
        ? `Must equal the chosen bookings: ${m(selectedMinor)}. For a partial payment, choose only the bookings it covered.`
        : undefined;
  const ready =
    mayRecord &&
    chosen.size > 0 &&
    typed !== null &&
    typed === selectedMinor &&
    selectedMinor > 0 &&
    reference.trim().length >= 4 &&
    !!paidAt &&
    !!funding &&
    beneficiaryName.trim().length >= 2 &&
    beneficiaryAccount.trim().length >= 3 &&
    reason.trim().length >= 10 &&
    (method !== 'OTHER' || methodDetail.trim().length > 0) &&
    !!file &&
    attested;

  const record = useMutation({
    mutationFn: async () => {
      const receipt = await api.admin.uploadExternalPayoutReceipt(file!, file!.name);
      return api.admin.recordExternalPayout(data.organizationId, {
        currency: cur,
        bookingIds: [...chosen],
        amountMinor: typed!,
        method,
        methodDetail: method === 'OTHER' ? methodDetail.trim() : null,
        reference: reference.trim(),
        paidAt: new Date(paidAt).toISOString(),
        fundingSource: funding as 'COMPANY' | 'OWNER_FUNDED',
        beneficiaryName: beneficiaryName.trim(),
        beneficiaryAccount: beneficiaryAccount.trim(),
        reason: reason.trim(),
        receiptId: receipt.id,
        attestation: true,
      });
    },
    onSuccess: (payout) => {
      toast.push('Payment recorded. Nothing was sent; those bookings are now paid.', 'success');
      void qc.invalidateQueries({ queryKey: ['admin', 'payout-desk'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'payouts'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'external-candidates'] });
      router.push(`/admin/payouts/${payout.id}`);
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Record a payment already made"
        description={`${data.organizationName} · ${cur}`}
        breadcrumbs={[
          { label: 'Payouts', href: '/admin/payouts' },
          {
            label: data.organizationName,
            href: `/admin/payouts/organizations/${data.organizationId}`,
          },
          { label: 'Record a payment already made' },
        ]}
      />

      <Card>
        <div className="space-y-2 text-brand-ui text-text-secondary" data-testid="external-notice">
          <p className="font-medium text-text-primary">
            This records a payment you have already made outside ETicketsGo. It does not send any
            money.
          </p>
          <p>
            Use it only after the money has left (UPI, PhonePe, NEFT, IMPS, RTGS or another bank
            transfer) and you have the receipt. The bookings you choose are marked paid and will not
            be included in any later payout. What the payment provider still owes the platform stays
            tracked separately until it settles.
          </p>
          {!mayRecord ? (
            <p className="font-medium text-status-warning">
              Only a Super Admin with the payout-execute duty can record a payment.
            </p>
          ) : null}
        </div>
      </Card>

      <Card title="What it was for">
        {data.lines.length === 0 ? (
          <p className="text-brand-ui text-text-muted">
            Nothing is owed to this organizer in {cur} for finished events, so there is no payment
            to record against.
          </p>
        ) : (
          <div className="space-y-3">
            <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-brand-ui sm:grid-cols-4">
              {(
                [
                  ['Owed for finished events', data.outstandingMinor],
                  ['Past the holding period', data.holdPassedMinor],
                  ['Still in the holding period', data.inHoldMinor],
                  ['Provider not yet paid the platform', data.providerPendingMinor],
                ] as const
              ).map(([k, v]) => (
                <div key={k}>
                  <dt className="text-brand-meta text-text-muted">{k}</dt>
                  <dd className="font-semibold tabular-nums text-text-primary">{m(v)}</dd>
                </div>
              ))}
            </dl>
            <div className="flex flex-wrap items-center gap-3 text-brand-ui">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setChosen(new Set(data.lines.map((l) => l.bookingId)))}
              >
                Choose all
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setChosen(new Set())}>
                Clear
              </Button>
              <span data-testid="external-selected">
                {chosen.size} of {data.lines.length} chosen ·{' '}
                <strong className="tabular-nums text-text-primary">{m(selectedMinor)}</strong>
              </span>
            </div>
            <ul className="max-h-96 divide-y divide-border overflow-y-auto rounded-md border border-border">
              {data.lines.map((l) => (
                <li key={l.bookingId} className="flex items-start gap-3 px-3 py-2 text-brand-ui">
                  <input
                    type="checkbox"
                    className="mt-1 h-4 w-4"
                    aria-label={`Booking ${l.reference ?? l.bookingId}`}
                    checked={chosen.has(l.bookingId)}
                    onChange={() => toggle(l.bookingId)}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-text-primary">
                      {l.reference ?? l.bookingId}{' '}
                      <span className="text-text-muted">· {l.eventTitle ?? 'Event'}</span>
                    </p>
                    <p className="flex flex-wrap gap-2 text-brand-meta text-text-muted">
                      {l.kind === 'DEDUCTION' ? (
                        <Badge tone="warning">Deduction (refund)</Badge>
                      ) : null}
                      <Badge tone={l.holdPassed ? 'success' : 'neutral'}>
                        {l.holdPassed ? 'Past holding period' : 'In holding period'}
                      </Badge>
                      <Badge tone={l.providerFunds === 'SETTLED' ? 'success' : 'neutral'}>
                        {l.providerFunds === 'SETTLED'
                          ? 'Provider settled'
                          : l.providerFunds === 'PENDING'
                            ? 'Provider pending'
                            : l.providerFunds === 'NO_PAYMENT'
                              ? 'No payment on record'
                              : 'No provider money'}
                      </Badge>
                    </p>
                  </div>
                  <span className="shrink-0 tabular-nums text-text-primary">{m(l.netMinor)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <Card title="The payment">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Input
            label={`Amount paid (${cur})`}
            inputMode="decimal"
            placeholder={(selectedMinor / 100).toFixed(2)}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={amountError}
            hint="Typed from the receipt. It must equal what the chosen bookings are owed."
          />
          <Select
            label="Paid by"
            value={method}
            onChange={(e) => setMethod(e.target.value as ExternalPayoutMethod)}
          >
            {METHODS.map((k) => (
              <option key={k} value={k}>
                {EXTERNAL_PAYOUT_METHOD_LABEL[k]}
              </option>
            ))}
          </Select>
          {method === 'OTHER' ? (
            <Input
              label="Which method"
              value={methodDetail}
              onChange={(e) => setMethodDetail(e.target.value)}
            />
          ) : null}
          <Input
            label="Transaction reference"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            hint="Exactly as the receipt shows it (UTR or transaction id). One reference, one payment."
          />
          <Input
            label="When it was paid"
            type="datetime-local"
            value={paidAt}
            onChange={(e) => setPaidAt(e.target.value)}
          />
          <Select
            label="Whose money"
            value={funding}
            onChange={(e) => setFunding(e.target.value as 'COMPANY' | 'OWNER_FUNDED' | '')}
            hint="An owner-funded advance is tracked until the company pays the owner back."
          >
            <option value="">Choose…</option>
            <option value="COMPANY">The company&rsquo;s account</option>
            <option value="OWNER_FUNDED">The owner&rsquo;s own money (an advance)</option>
          </Select>
          <Input
            label="Paid to (name on the receipt)"
            value={beneficiaryName}
            onChange={(e) => setBeneficiaryName(e.target.value)}
          />
          <Input
            label="Paid to (UPI id, phone or account)"
            value={beneficiaryAccount}
            onChange={(e) => setBeneficiaryAccount(e.target.value)}
            hint="Long numbers are stored with only their last four digits."
          />
        </div>
        <div className="mt-4 space-y-4">
          <Textarea
            label="Why it was paid this way"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <div>
            <label className="text-brand-ui font-medium text-text-primary" htmlFor="receipt">
              Payment receipt (PDF, PNG, JPEG or WebP, up to 5 MB)
            </label>
            <input
              id="receipt"
              type="file"
              accept="application/pdf,image/png,image/jpeg,image/webp"
              className="mt-1 block text-brand-ui"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </div>
          <label className="flex items-start gap-2 text-brand-ui text-text-primary">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4"
              checked={attested}
              onChange={(e) => setAttested(e.target.checked)}
            />
            <span>
              This payment has already been made and I have its receipt. I am recording it, not
              sending it.
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={!ready} loading={record.isPending} onClick={() => record.mutate()}>
              Record payment of {typed !== null ? m(typed) : m(selectedMinor)}
            </Button>
            <span className="text-brand-meta text-text-muted">
              Your authenticator code may be asked for. As of {recordedAt(data.asOf)}.
            </span>
          </div>
        </div>
      </Card>
    </div>
  );
}
