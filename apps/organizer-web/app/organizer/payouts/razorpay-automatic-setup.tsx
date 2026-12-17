'use client';

/*
  ── AUTOMATIC PAYOUTS IN INDIA (RAZORPAY) ───────────────────────────────────────────────
  ETicketsGo creates the organizer's Razorpay payout account from what they already gave us: legal
  name, legal form, address, contacts, GSTIN or PAN, and the verified rupee bank account. This
  card shows what will be sent (never the full account number or a PAN), asks only for the few
  extra things Razorpay needs, and then shows Razorpay's progress and the exact next step.

  The organizer never sees or types a Razorpay account id.
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Info, AlertTriangle } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  ErrorState,
  Input,
  Select,
  Skeleton,
  errorMessage,
  useToast,
  type RazorpayLinkedAccountView,
} from '@eticketsgo/web-kit';

const STATE_BADGE: Record<
  RazorpayLinkedAccountView['setup']['state'],
  { label: string; tone: 'success' | 'warning' | 'neutral' | 'info' }
> = {
  NOT_STARTED: { label: 'Not set up', tone: 'neutral' },
  IN_PROGRESS: { label: 'Being checked', tone: 'info' },
  ACTION_REQUIRED: { label: 'Action needed', tone: 'warning' },
  VERIFIED: { label: 'Verified', tone: 'success' },
};

export function RazorpayAutomaticSetup({ orgId, isOwner }: { orgId: string; isOwner: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ['org-razorpay-linked-account', orgId],
    queryFn: () => api.organizerPayments.razorpayLinkedAccount(orgId),
  });
  const [form, setForm] = useState({
    categoryKey: '',
    businessPan: '',
    stakeholderName: '',
    stakeholderEmail: '',
    stakeholderPan: '',
    acceptTerms: false,
  });
  const view = q.data;
  useEffect(() => {
    if (!view) return;
    setForm((f) =>
      f.categoryKey
        ? f
        : {
            ...f,
            categoryKey: `${view.prefill.category}/${view.prefill.subcategory}`,
            stakeholderName: view.prefill.stakeholderName,
            stakeholderEmail: view.prefill.stakeholderEmail,
          },
    );
  }, [view]);

  const submit = useMutation({
    mutationFn: () => {
      const [category, subcategory] = form.categoryKey.split('/');
      return api.organizerPayments.submitRazorpayLinkedAccount(orgId, {
        category,
        subcategory,
        businessPan: form.businessPan.trim() || null,
        stakeholderName: form.stakeholderName.trim(),
        stakeholderEmail: form.stakeholderEmail.trim(),
        stakeholderPan: form.stakeholderPan.trim() || null,
        acceptTerms: form.acceptTerms,
      });
    },
    onSuccess: (v) => {
      qc.setQueryData(['org-razorpay-linked-account', orgId], v);
      void qc.invalidateQueries({ queryKey: ['organizer-application'] });
      // The PANs are sent to Razorpay and never kept; clear them from the page too.
      setForm((f) => ({ ...f, businessPan: '', stakeholderPan: '' }));
      toast.push('Sent to Razorpay. We will show their answer here.', 'success');
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  if (q.isLoading) {
    return (
      <Card title="Automatic payouts (India)">
        <Skeleton className="h-28" />
      </Card>
    );
  }
  if (q.isError || !view) {
    return (
      <Card title="Automatic payouts (India)">
        <ErrorState
          message="We could not load your automatic payout setup. Please try again."
          onRetry={() => q.refetch()}
        />
      </Card>
    );
  }

  const badge = STATE_BADGE[view.setup.state];
  const showForm = view.canSubmit && view.setup.state !== 'IN_PROGRESS';
  const resend = view.hasAccount;

  return (
    <Card title="Automatic payouts (India)" action={<Badge tone={badge.tone}>{badge.label}</Badge>}>
      <div className="space-y-4" data-testid="razorpay-automatic-setup">
        <p className="max-w-prose text-brand-ui text-text-secondary">
          We pay your earnings through Razorpay automatically after each event and its holding
          period. We create your Razorpay payout account from the details you already gave us.
          Razorpay then checks it, which usually takes a few days. Until then you are paid by bank
          transfer as usual.
        </p>

        {/*
          Payouts only, never our configuration. The old card read
          "Razorpay Route is not yet enabled for this platform - payouts are held; contact
          support to enable Route settlements", which named OUR setup and sent the organizer to
          support for it.
        */}
        <Status view={view} />

        {view.missing.length > 0 ? (
          <div className="space-y-1.5" data-testid="razorpay-missing">
            <p className="text-brand-meta font-medium text-text-muted">First, please finish</p>
            <ul className="list-disc space-y-1 pl-5 text-brand-ui text-text-secondary">
              {view.missing.map((m) => (
                <li key={m.key}>
                  {m.message}{' '}
                  <Link
                    href={m.fixPath}
                    className="font-medium text-action-primary underline underline-offset-2"
                  >
                    Open
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {view.missing.length === 0 && view.setup.state !== 'VERIFIED' ? (
          <dl className="grid grid-cols-1 gap-3 rounded-md border border-border px-4 py-3 text-brand-ui sm:grid-cols-2">
            <Fact label="Legal name" value={view.prefill.legalName} />
            <Fact label="Legal form" value={view.prefill.legalForm} />
            <Fact label="Registered address" value={view.prefill.address} />
            <Fact
              label="Contact"
              value={[
                view.prefill.email,
                view.prefill.phoneLast4 ? `phone ending ${view.prefill.phoneLast4}` : null,
              ]
                .filter(Boolean)
                .join(', ')}
            />
            <Fact label="Paid into" value={view.prefill.bank} />
            <p className="text-brand-meta text-text-muted sm:col-span-2">
              This is what we send to Razorpay. To change any of it, edit your legal details or bank
              account first.
            </p>
          </dl>
        ) : null}

        {showForm && isOwner ? (
          <form
            className="space-y-3 border-t border-border pt-4"
            data-testid="razorpay-linked-account-form"
            onSubmit={(e) => {
              e.preventDefault();
              submit.mutate();
            }}
          >
            <p className="text-brand-ui font-medium text-text-primary">
              {resend ? 'Check and send again' : 'A few more details for Razorpay'}
            </p>
            <Select
              label="What your business does"
              value={form.categoryKey}
              onChange={(e) => setForm({ ...form, categoryKey: e.target.value })}
            >
              {view.categories.map((c) => (
                <option
                  key={`${c.category}/${c.subcategory}`}
                  value={`${c.category}/${c.subcategory}`}
                >
                  {c.label}
                </option>
              ))}
            </Select>
            {view.needs.businessPan ? (
              <Input
                id="razorpay-business-pan"
                label="Business PAN"
                value={form.businessPan}
                maxLength={10}
                autoComplete="off"
                hint="The PAN of your business, 10 characters. We send it to Razorpay and do not keep it."
                onChange={(e) => setForm({ ...form, businessPan: e.target.value.toUpperCase() })}
              />
            ) : null}
            <Input
              id="razorpay-stakeholder-name"
              label={view.needs.stakeholderPanRequired ? 'Owner name' : 'Authorised signatory name'}
              value={form.stakeholderName}
              maxLength={255}
              hint="As it is on their PAN card."
              onChange={(e) => setForm({ ...form, stakeholderName: e.target.value })}
            />
            <Input
              id="razorpay-stakeholder-email"
              type="email"
              label={view.needs.stakeholderPanRequired ? 'Owner email' : 'Signatory email'}
              value={form.stakeholderEmail}
              maxLength={255}
              onChange={(e) => setForm({ ...form, stakeholderEmail: e.target.value })}
            />
            <Input
              id="razorpay-stakeholder-pan"
              label={
                view.needs.stakeholderPanRequired
                  ? 'Owner PAN'
                  : 'Signatory PAN (optional, speeds up the check)'
              }
              value={form.stakeholderPan}
              maxLength={10}
              autoComplete="off"
              hint="A personal PAN, 10 characters, the 4th one is P. We send it to Razorpay and do not keep it."
              onChange={(e) => setForm({ ...form, stakeholderPan: e.target.value.toUpperCase() })}
            />
            <label className="flex items-start gap-2 text-brand-ui text-text-secondary">
              <input
                type="checkbox"
                className="mt-1"
                checked={form.acceptTerms}
                onChange={(e) => setForm({ ...form, acceptTerms: e.target.checked })}
              />
              <span>
                I agree that ETicketsGo creates a Razorpay payout account in our name with these
                details, and I accept{' '}
                <a
                  href="https://razorpay.com/terms/"
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-action-primary underline underline-offset-2"
                >
                  Razorpay&rsquo;s terms
                </a>
                .
              </span>
            </label>
            <Button type="submit" loading={submit.isPending} disabled={!form.acceptTerms}>
              {resend ? 'Send again' : 'Set up automatic payouts'}
            </Button>
          </form>
        ) : null}
        {showForm && !isOwner ? (
          <p className="text-brand-meta text-text-muted">
            An owner of this organization can set this up.
          </p>
        ) : null}
        <p className="text-brand-meta text-text-muted">
          Payouts are settled via Razorpay Route. Razorpay holds the bank details you give them; we
          keep only the last four digits on this page.
        </p>
      </div>
    </Card>
  );
}

function Status({ view }: { view: RazorpayLinkedAccountView }) {
  const { state, summary, nextAction } = view.setup;
  const Icon =
    state === 'VERIFIED' ? CheckCircle2 : state === 'ACTION_REQUIRED' ? AlertTriangle : Info;
  const colour =
    state === 'VERIFIED'
      ? 'border-status-success/30 bg-status-success/8 text-status-success'
      : state === 'ACTION_REQUIRED'
        ? 'border-status-warning/30 bg-status-warning/8 text-status-warning'
        : 'border-status-info/30 bg-tint-info text-text-secondary';
  return (
    <div
      className={`flex items-start gap-2 rounded-md border px-4 py-3 text-brand-ui ${colour}`}
      data-testid="razorpay-setup-status"
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="space-y-1">
        <p className="font-medium">{summary}</p>
        {nextAction ? <p>{nextAction}</p> : null}
        {state === 'VERIFIED' ? (
          <p>
            {view.automaticPayouts
              ? 'Your new events are paid automatically after each event and its holding period.'
              : 'Automatic payouts start once they are switched on for your account.'}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <dt className="text-brand-meta text-text-muted">{label}</dt>
      <dd className="mt-0.5 text-text-primary">{value || 'Not given'}</dd>
    </div>
  );
}
