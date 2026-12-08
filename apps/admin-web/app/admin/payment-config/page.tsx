'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { AlertTriangle, CheckCircle2, PlugZap, Plus, Trash2, XCircle } from 'lucide-react';
import {
  api,
  Badge,
  Button,
  Card,
  DataTable,
  Dialog,
  Input,
  Select,
  PageHeader,
  ErrorState,
  Skeleton,
  useToast,
  errorMessage,
  money,
  type BadgeTone,
  type Column,
  type PaymentConfigOverview,
  type PaymentEnvValue,
  type PaymentProviderConfigRow,
  type PaymentProviderModeValue,
  type PaymentRouteRow,
  type ProviderHealthRow,
  type SettlementLine,
} from '@eticketsgo/web-kit';
import { NEUTRAL_LINE, legalEntityRows, type LegalEntityRow } from '@/lib/legal-entities';
import { paymentConfigEnv } from '@/lib/payment-config-env';

const ENVS: PaymentEnvValue[] = ['LOCAL', 'DEV', 'QA', 'UAT', 'STAGING', 'PRODUCTION'];
const MODES: PaymentProviderModeValue[] = ['DUMMY', 'TEST', 'LIVE'];

function modeTone(mode: PaymentProviderModeValue): BadgeTone {
  if (mode === 'LIVE') return 'success';
  if (mode === 'TEST') return 'info';
  return 'neutral';
}

export default function PaymentConfigPage() {
  /*
    Which environment the admin is looking at. Null until they choose one, so the first load asks
    the API for THIS deployment's own environment (it defaults to the active one). It used to start
    on LOCAL everywhere, so on UAT the page opened on a dummy provider and a `*.*.* -> dummy` route
    while UAT really runs Razorpay - an admin could read, or edit, the wrong environment.
  */
  const [chosen, setChosen] = useState<PaymentEnvValue | null>(null);
  const qc = useQueryClient();
  const { push } = useToast();

  const { data, isLoading, error } = useQuery({
    queryKey: ['admin', 'payment-config', chosen ?? 'active'],
    queryFn: () => api.admin.paymentConfig.overview(chosen ?? undefined),
  });
  // The environment the data on screen belongs to: every edit below targets this one.
  const env: PaymentEnvValue = paymentConfigEnv(chosen, data);

  const [editing, setEditing] = useState<PaymentProviderConfigRow | null>(null);
  const [routeEditing, setRouteEditing] = useState<PaymentRouteRow | 'new' | null>(null);

  const invalidate = () => qc.invalidateQueries({ queryKey: ['admin', 'payment-config'] });

  const testMutation = useMutation({
    mutationFn: (id: string) => api.admin.paymentConfig.testConnection(id, env),
    onSuccess: (r) =>
      push(
        r.healthy
          ? `Healthy${r.mode ? ` (${r.mode})` : ''}`
          : `Unhealthy: ${r.message ?? 'failed'}`,
        r.healthy ? 'success' : 'error',
      ),
    onError: (e) => push(errorMessage(e), 'error'),
  });

  const deleteRoute = useMutation({
    mutationFn: (id: string) => api.admin.paymentConfig.deleteRoute(id, env),
    onSuccess: () => {
      push('Route deleted', 'success');
      void invalidate();
    },
    onError: (e) => push(errorMessage(e), 'error'),
  });

  if (error) {
    return <ErrorState message={`Could not load payment configuration: ${errorMessage(error)}`} />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payment configuration"
        description="Runtime multi-provider payment settings per environment. Secrets are stored as references only."
      />

      <div className="flex items-center gap-3">
        <Select
          label="Environment"
          value={env}
          onChange={(e) => setChosen(e.target.value as PaymentEnvValue)}
          className="w-48"
        >
          {ENVS.map((e) => (
            <option key={e} value={e}>
              {e}
              {data?.activeEnv === e ? ' (active)' : ''}
            </option>
          ))}
        </Select>
      </div>

      {isLoading || !data ? (
        <Skeleton className="h-40" />
      ) : (
        <>
          <ValidationBanner data={data} />

          <Card
            title="Providers"
            action={
              <span className="text-brand-label text-text-muted">
                Enable a real provider only with valid credentials — production fails closed.
              </span>
            }
          >
            <ProvidersTable
              rows={data.providers}
              onEdit={setEditing}
              onTest={(id) => testMutation.mutate(id)}
              testingId={testMutation.isPending ? testMutation.variables : undefined}
            />
          </Card>

          <Card
            title="Routing"
            action={
              <Button size="sm" variant="secondary" onClick={() => setRouteEditing('new')}>
                <Plus className="h-4 w-4" /> Add route
              </Button>
            }
          >
            <RoutesTable
              rows={data.routes}
              onEdit={setRouteEditing}
              onDelete={(id) => deleteRoute.mutate(id)}
            />
          </Card>

          <OperationsSection />
        </>
      )}

      <LegalEntitiesCard />

      {editing && (
        <ProviderDialog
          env={env}
          config={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void invalidate();
          }}
        />
      )}
      {routeEditing && (
        <RouteDialog
          env={env}
          route={routeEditing === 'new' ? null : routeEditing}
          onClose={() => setRouteEditing(null)}
          onSaved={() => {
            setRouteEditing(null);
            void invalidate();
          }}
        />
      )}
    </div>
  );
}

function ValidationBanner({ data }: { data: PaymentConfigOverview }) {
  const { validation } = data;
  if (validation.ok && validation.issues.length === 0) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-status-success/30 bg-status-success/8 px-4 py-3 text-brand-ui text-status-success">
        <CheckCircle2 className="h-4 w-4" /> Configuration is valid for {data.env}.
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-lg border border-status-warning/30 bg-status-warning/8 px-4 py-3">
      <div className="flex items-center gap-2 text-brand-ui font-medium text-status-warning">
        <AlertTriangle className="h-4 w-4" />
        {validation.ok ? 'Warnings' : 'Configuration is invalid'} for {data.env}
      </div>
      <ul className="space-y-1 text-brand-label text-text-secondary">
        {validation.issues.map((issue, i) => (
          <li key={i}>
            <Badge tone={issue.severity === 'ERROR' ? 'error' : 'warning'}>{issue.severity}</Badge>{' '}
            {issue.provider ? <strong>{issue.provider}: </strong> : null}
            {issue.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ProvidersTable({
  rows,
  onEdit,
  onTest,
  testingId,
}: {
  rows: PaymentProviderConfigRow[];
  onEdit: (r: PaymentProviderConfigRow) => void;
  onTest: (id: string) => void;
  testingId?: string;
}) {
  /*
    ── THE KEYS BELONG UNDER THE PROVIDER, NOT BESIDE IT ────────────────────────────
    Provider, enabled, mode, public key, secret reference, priority and two buttons made eight
    columns, two of which hold long opaque identifiers. The table was always wider than the
    screen, so reading one row meant dragging sideways past the key to reach the Edit button.

    The keys are what a provider IS configured with, so they read as its detail lines. What is
    left are the two things somebody scans for - whether it is on, and in what order it is tried.
  */
  const columns: Column<PaymentProviderConfigRow>[] = [
    {
      key: 'provider',
      header: 'Provider',
      render: (r) => (
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-text-primary">{r.provider}</strong>
            <Badge tone={modeTone(r.mode)}>{r.mode}</Badge>
          </div>
          <p className="break-all text-brand-meta text-text-muted">
            Public key: {r.publicKey ?? 'not set'}
          </p>
          <p className="break-all text-brand-meta text-text-muted">
            Secret: {r.secretKeyRef ?? 'not set'}
          </p>
        </div>
      ),
    },
    {
      key: 'enabled',
      header: 'Enabled',
      className: 'whitespace-nowrap',
      render: (r) => (
        <div className="space-y-1">
          <Badge tone={r.enabled ? 'success' : 'neutral'}>{r.enabled ? 'On' : 'Off'}</Badge>
          <PriorityNote priority={r.priority} />
        </div>
      ),
    },
    {
      key: 'actions',
      header: '',
      className: 'whitespace-nowrap',
      render: (r) => (
        <div className="flex justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onTest(r.id)}
            loading={testingId === r.id}
          >
            <PlugZap className="h-4 w-4" /> Test
          </Button>
          <Button size="sm" variant="secondary" onClick={() => onEdit(r)}>
            Edit
          </Button>
        </div>
      ),
    },
  ];
  /* Cards on a phone: a table cut at the card edge hid its Edit and Delete buttons. */
  return <DataTable columns={columns} rows={rows} rowKey={(r) => r.id} mobile="cards" />;
}

/**
 * The priority number, with what it means attached.
 *
 * The column said `1` and nothing said whether 1 wins or loses. It is sorted ascending, so the
 * lowest number is tried first - which is the opposite of what most people assume a "priority"
 * does, and is exactly the kind of thing somebody guesses wrong while editing payment routing.
 *
 * Not rendered as an ordinal: these are sort keys, not positions, and "Tried 100th" is a lie
 * about a list with one entry in it.
 */
function PriorityNote({ priority }: { priority: number }) {
  return (
    <p className="text-brand-meta text-text-muted" title="The lowest number is tried first.">
      Priority {priority} · lowest first
    </p>
  );
}

function RoutesTable({
  rows,
  onEdit,
  onDelete,
}: {
  rows: PaymentRouteRow[];
  onEdit: (r: PaymentRouteRow) => void;
  onDelete: (id: string) => void;
}) {
  /* Same fold: the route is one fact read as a sentence, not five columns. */
  const columns: Column<PaymentRouteRow>[] = [
    {
      key: 'match',
      header: 'When somebody pays',
      render: (r) => (
        <div className="min-w-0 space-y-1">
          <p className="text-text-primary">
            {r.country} · {r.currency} · {r.method}
          </p>
          <p className="text-brand-meta text-text-muted">
            Goes to <strong className="font-medium text-text-secondary">{r.provider}</strong>
            {r.failoverProvider ? `, or ${r.failoverProvider} if that fails` : ', with no failover'}
          </p>
        </div>
      ),
    },
    {
      key: 'active',
      header: 'Active',
      className: 'whitespace-nowrap',
      render: (r) => (
        <div className="space-y-1">
          <Badge tone={r.active ? 'success' : 'neutral'}>{r.active ? 'Yes' : 'No'}</Badge>
          <PriorityNote priority={r.priority} />
        </div>
      ),
    },
    {
      key: 'actions',
      header: '',
      className: 'whitespace-nowrap',
      render: (r) => (
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={() => onEdit(r)}>
            Edit
          </Button>
          {/* An icon alone has no name for a screen reader (axe button-name, critical). */}
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Delete route for ${r.country} ${r.currency} ${r.method}`}
            title="Delete route"
            onClick={() => onDelete(r.id)}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
          </Button>
        </div>
      ),
    },
  ];
  /* Cards on a phone: a table cut at the card edge hid its Edit and Delete buttons. */
  return <DataTable columns={columns} rows={rows} rowKey={(r) => r.id} mobile="cards" />;
}

function ProviderDialog({
  env,
  config,
  onClose,
  onSaved,
}: {
  env: PaymentEnvValue;
  config: PaymentProviderConfigRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { push } = useToast();
  const [form, setForm] = useState({
    enabled: config.enabled,
    mode: config.mode,
    publicKey: config.publicKey ?? '',
    secretKeyRef: config.secretKeyRef ?? '',
    webhookSecretRef: config.webhookSecretRef ?? '',
    apiBaseUrl: config.apiBaseUrl ?? '',
    priority: config.priority,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
  });

  const save = useMutation({
    mutationFn: () =>
      api.admin.paymentConfig.updateProvider(
        config.id,
        {
          enabled: form.enabled,
          mode: form.mode,
          publicKey: form.publicKey || null,
          secretKeyRef: form.secretKeyRef || null,
          webhookSecretRef: form.webhookSecretRef || null,
          apiBaseUrl: form.apiBaseUrl || null,
          priority: Number(form.priority),
          timeoutMs: Number(form.timeoutMs),
          maxRetries: Number(form.maxRetries),
        },
        env,
      ),
    onSuccess: () => {
      push('Provider updated', 'success');
      onSaved();
    },
    onError: (e) => push(errorMessage(e), 'error'),
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit ${config.provider} (${env})`}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} loading={save.isPending}>
            Save
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <label className="flex items-center gap-2 text-brand-ui">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
          />
          Enabled
        </label>
        <Select
          label="Mode"
          value={form.mode}
          onChange={(e) => setForm({ ...form, mode: e.target.value as PaymentProviderModeValue })}
        >
          {MODES.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
        <Input
          label="Public key"
          value={form.publicKey}
          onChange={(e) => setForm({ ...form, publicKey: e.target.value })}
        />
        <Input
          label="Secret key reference"
          value={form.secretKeyRef}
          placeholder="payments/stripe/live/secret-key"
          onChange={(e) => setForm({ ...form, secretKeyRef: e.target.value })}
        />
        <Input
          label="Webhook secret reference"
          value={form.webhookSecretRef}
          onChange={(e) => setForm({ ...form, webhookSecretRef: e.target.value })}
        />
        <Input
          label="API base URL (optional)"
          value={form.apiBaseUrl}
          onChange={(e) => setForm({ ...form, apiBaseUrl: e.target.value })}
        />
        <div className="grid grid-cols-3 gap-3">
          <Input
            label="Priority"
            type="number"
            value={form.priority}
            onChange={(e) => setForm({ ...form, priority: Number(e.target.value) })}
          />
          <Input
            label="Timeout (ms)"
            type="number"
            value={form.timeoutMs}
            onChange={(e) => setForm({ ...form, timeoutMs: Number(e.target.value) })}
          />
          <Input
            label="Max retries"
            type="number"
            value={form.maxRetries}
            onChange={(e) => setForm({ ...form, maxRetries: Number(e.target.value) })}
          />
        </div>
        <p className="text-brand-label text-text-muted">
          Store secret <em>references</em> (a path in the secret manager), never raw secret values.
        </p>
      </div>
    </Dialog>
  );
}

function RouteDialog({
  env,
  route,
  onClose,
  onSaved,
}: {
  env: PaymentEnvValue;
  route: PaymentRouteRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { push } = useToast();
  const [form, setForm] = useState({
    country: route?.country ?? '*',
    currency: route?.currency ?? '*',
    method: route?.method ?? '*',
    provider: route?.provider ?? '',
    failoverProvider: route?.failoverProvider ?? '',
    priority: route?.priority ?? 100,
    active: route?.active ?? true,
  });

  const save = useMutation({
    mutationFn: () => {
      const input = {
        country: form.country,
        currency: form.currency,
        method: form.method,
        provider: form.provider,
        failoverProvider: form.failoverProvider || null,
        priority: Number(form.priority),
        active: form.active,
      };
      return route
        ? api.admin.paymentConfig.updateRoute(route.id, input, env)
        : api.admin.paymentConfig.createRoute(input, env);
    },
    onSuccess: () => {
      push(route ? 'Route updated' : 'Route created', 'success');
      onSaved();
    },
    onError: (e) => push(errorMessage(e), 'error'),
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={route ? `Edit route (${env})` : `Add route (${env})`}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} loading={save.isPending}>
            Save
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-3 gap-3">
          <Input
            label="Country"
            value={form.country}
            onChange={(e) => setForm({ ...form, country: e.target.value })}
          />
          <Input
            label="Currency"
            value={form.currency}
            onChange={(e) => setForm({ ...form, currency: e.target.value })}
          />
          <Input
            label="Method"
            value={form.method}
            onChange={(e) => setForm({ ...form, method: e.target.value })}
          />
        </div>
        <Input
          label="Provider"
          value={form.provider}
          onChange={(e) => setForm({ ...form, provider: e.target.value })}
        />
        <Input
          label="Failover provider (optional)"
          value={form.failoverProvider}
          onChange={(e) => setForm({ ...form, failoverProvider: e.target.value })}
        />
        <div className="grid grid-cols-2 gap-3">
          <Input
            label="Priority"
            type="number"
            value={form.priority}
            onChange={(e) => setForm({ ...form, priority: Number(e.target.value) })}
          />
          <label className="mt-6 flex items-center gap-2 text-brand-ui">
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => setForm({ ...form, active: e.target.checked })}
            />
            Active
          </label>
        </div>
        <p className="text-brand-label text-text-muted">
          Use <code>*</code> as a wildcard. The most specific active route wins.
        </p>
      </div>
    </Dialog>
  );
}

function OperationsSection() {
  const { push } = useToast();
  const health = useQuery({
    queryKey: ['admin', 'payment-health'],
    queryFn: () => api.admin.paymentConfig.health(),
  });
  const settlement = useQuery({
    queryKey: ['admin', 'payment-settlement'],
    queryFn: () => api.admin.paymentConfig.settlement(),
  });
  const reconcile = useMutation({
    mutationFn: () => api.admin.paymentConfig.reconciliation(),
    onSuccess: (r) =>
      push(
        `Reconciled ${r.checked}: ${r.matched} matched, ${r.mismatched} mismatched, ${r.unverifiable} unverifiable`,
        r.mismatched > 0 ? 'warning' : 'success',
      ),
    onError: (e) => push(errorMessage(e), 'error'),
  });

  const healthColumns: Column<ProviderHealthRow>[] = [
    { key: 'provider', header: 'Provider', render: (r) => <strong>{r.provider}</strong> },
    {
      key: 'healthy',
      header: 'Status',
      render: (r) => (
        <Badge tone={r.healthy ? 'success' : 'error'}>{r.healthy ? 'Healthy' : 'Unhealthy'}</Badge>
      ),
    },
    { key: 'mode', header: 'Mode', render: (r) => r.mode ?? '—' },
    { key: 'message', header: 'Detail', render: (r) => r.message ?? '—' },
  ];

  const settlementColumns: Column<SettlementLine>[] = [
    { key: 'provider', header: 'Provider', render: (r) => <strong>{r.provider}</strong> },
    { key: 'currency', header: 'Currency', render: (r) => r.currency },
    {
      numeric: true,
      key: 'gross',
      header: 'Gross',
      render: (r) => money(r.grossMinor, r.currency),
    },
    {
      numeric: true,
      key: 'refunded',
      header: 'Refunded',
      render: (r) => money(r.refundedMinor, r.currency),
    },
    {
      numeric: true,
      key: 'net',
      header: 'Net',
      render: (r) => <strong>{money(r.netMinor, r.currency)}</strong>,
    },
    { key: 'count', header: 'Payments', render: (r) => r.count },
  ];

  return (
    <>
      <Card
        title="Provider health"
        action={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => reconcile.mutate()}
            loading={reconcile.isPending}
          >
            Run reconciliation
          </Button>
        }
      >
        <DataTable
          columns={healthColumns}
          rows={health.data?.providers}
          loading={health.isLoading}
          rowKey={(r) => r.provider}
          mobile="cards"
        />
      </Card>

      <Card title="Settlement (last 30 days)">
        <DataTable
          columns={settlementColumns}
          rows={settlement.data}
          loading={settlement.isLoading}
          rowKey={(r) => `${r.provider}-${r.currency}`}
          mobile="cards"
        />
      </Card>

      <LiveReadinessCard />
    </>
  );
}

function LiveReadinessCard() {
  const readiness = useQuery({
    queryKey: ['admin', 'payment-live-readiness'],
    queryFn: () => api.admin.paymentConfig.liveReadiness(),
  });
  const r = readiness.data;
  const Row = ({ passed, label, detail }: { passed: boolean; label: string; detail?: string }) => (
    <li className="flex items-start gap-2 text-brand-ui">
      {passed ? (
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-status-success" />
      ) : (
        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-status-error" />
      )}
      {/* A detail can be one long secret path; it wraps instead of widening the page. */}
      <span className="min-w-0 break-words">
        <span className={passed ? '' : 'text-status-error'}>{label}</span>
        {detail && <span className="text-brand-label text-text-muted"> - {detail}</span>}
      </span>
    </li>
  );
  return (
    <Card
      title="Payment-live readiness"
      action={
        r ? <Badge tone={r.ok ? 'success' : 'error'}>{r.ok ? 'GO' : 'NO-GO'}</Badge> : undefined
      }
    >
      {readiness.isLoading || !r ? (
        <Skeleton className="h-24" />
      ) : (
        <div className="space-y-3">
          <ul className="space-y-1">
            {r.global.map((c) => (
              <Row key={c.key} passed={c.passed} label={c.label} detail={c.detail} />
            ))}
          </ul>
          {r.providers.map((p) => (
            <div key={p.provider}>
              <p className="mb-1 text-brand-label font-medium text-text-muted">
                {p.provider} {p.ok ? '✓' : '✗'}
              </p>
              <ul className="space-y-1 pl-2">
                {p.checks.map((c) => (
                  <Row key={c.key} passed={c.passed} label={c.label} detail={c.detail} />
                ))}
              </ul>
            </div>
          ))}
          <p className="text-brand-label text-text-muted">
            Never exposes secrets — booleans only. Production only becomes live when every check is
            green.
          </p>
        </div>
      )}
    </Card>
  );
}

/**
 * Which DeepTrics company operates ETicketsGo where, read-only.
 *
 * The same registry every receipt, invoice, email footer and public page reads. Shown here
 * beside the routing because the two must agree: INR routes to the Indian account and names
 * the Indian company, USD routes to the US account and names DeepTrics LLC. Changing a name
 * is a code change with a review, so there is nothing to edit.
 */
function LegalEntitiesCard() {
  const columns: Column<LegalEntityRow>[] = [
    {
      key: 'entity',
      header: 'Company',
      render: (r) => (
        <div className="min-w-0 space-y-1">
          <p className="text-text-primary">
            {r.legalName} <span className="text-text-muted">({r.country})</span>
          </p>
          <p className="text-brand-meta text-text-muted">Short form: {r.shortName}</p>
          <p className="text-brand-meta text-text-muted">{r.publicLine}</p>
        </div>
      ),
    },
    {
      key: 'usedFor',
      header: 'Named on',
      render: (r) => <p className="text-brand-meta text-text-secondary">{r.usedFor}</p>,
    },
    {
      key: 'record',
      header: 'Company record',
      render: (r) => (
        <p className="text-brand-meta text-text-muted">
          Registered office: {r.registeredOffice}. Company ID: {r.companyId}. Tax ID: {r.taxId}.
        </p>
      ),
    },
  ];
  return (
    <Card
      title="Operating entities"
      action={<span className="text-brand-label text-text-muted">Read-only. Set in code.</span>}
    >
      <div data-testid="legal-entities">
        <DataTable
          columns={columns}
          rows={legalEntityRows()}
          rowKey={(r) => r.legalName}
          mobile="cards"
        />
        <p className="mt-3 text-brand-meta text-text-muted">
          A public page with no market selected says: {NEUTRAL_LINE}
        </p>
      </div>
    </Card>
  );
}
