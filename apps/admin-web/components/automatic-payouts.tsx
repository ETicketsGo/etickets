'use client';

/*
  ── AUTOMATIC PAYOUTS FOR ONE ORGANIZER ─────────────────────────────────────────────────
  Automatic payouts are ON by default: once the provider verifies an approved organizer, the
  automatic payout job switches them on (new events only). This card shows that state and is the
  Super Admin's exception switch: OFF stays off (the job never switches it back on) until a Super
  Admin turns it on again. Events that already had sales stay on manual payouts: nothing owed or
  paid is moved. The API refuses ON until the provider has verified the account, and needs a
  recent second factor.

  Super Admin override: connect a Razorpay linked account that already exists (made by hand in
  the Razorpay dashboard). Organizers never type account ids; theirs is created for them.
*/
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  Badge,
  Button,
  Card,
  errorMessage,
  Input,
  recordedAt,
  useToast,
} from '@eticketsgo/web-kit';
import { useHolds } from '@/lib/capabilities';

const PROVIDER_LABEL: Record<string, string> = {
  stripe: 'Stripe (US)',
  razorpay: 'Razorpay Route (India)',
};

export function AutomaticPayoutsCard({ organizationId }: { organizationId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mayExecute = useHolds('PAYOUT_EXECUTE');
  const q = useQuery({
    queryKey: ['admin', 'automatic-payouts', organizationId],
    queryFn: () => api.admin.settlements.automaticPayoutsFor(organizationId),
  });
  const toggle = useMutation({
    mutationFn: (body: { provider: 'stripe' | 'razorpay'; enabled: boolean }) =>
      api.admin.settlements.setAutomaticPayouts(organizationId, body),
    onSuccess: (_r, body) => {
      toast.push(
        body.enabled
          ? 'Automatic payouts are on for new events of this organizer.'
          : 'Automatic payouts are off for new events. Events already automatic stay automatic.',
        'success',
      );
      void qc.invalidateQueries({ queryKey: ['admin', 'automatic-payouts', organizationId] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });
  const [linkedId, setLinkedId] = useState('');
  const link = useMutation({
    mutationFn: () => api.admin.settlements.linkRazorpayAccount(organizationId, linkedId.trim()),
    onSuccess: () => {
      toast.push('Razorpay account connected for this organizer.', 'success');
      setLinkedId('');
      void qc.invalidateQueries({ queryKey: ['admin', 'automatic-payouts', organizationId] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const data = q.data;
  if (!data) return null;
  return (
    <div data-testid="automatic-payouts-card">
      <Card title="Automatic payouts">
        <div className="space-y-3 text-brand-ui text-text-secondary">
          <p className="max-w-prose">
            On by default once the provider verifies this organizer: each new event is then paid by
            the provider after the show and the holding period, with no manual bank transfer. Paid
            only when the provider confirms. Events that already had sales stay on manual payouts.
            Turning it off here keeps it off.
          </p>
          {!data.platformEnabled ? (
            <p className="text-text-primary" data-testid="automatic-payouts-platform-off">
              Automatic payouts are switched off on this platform, so nothing is paid automatically
              even where an organizer is switched on.
            </p>
          ) : null}
          <p>
            Events paid automatically: {data.settlements.AUTOMATIC ?? 0} · paid manually:{' '}
            {data.settlements.MANUAL ?? 0}
          </p>
          {data.providers.length === 0 ? (
            <p>This organizer has not connected a Stripe or Razorpay account yet.</p>
          ) : (
            <ul className="divide-y divide-border">
              {data.providers.map((p) => {
                const on = !!p.automaticPayoutsAt;
                const provider = p.provider as 'stripe' | 'razorpay';
                return (
                  <li
                    key={p.provider}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 font-medium text-text-primary">
                        {PROVIDER_LABEL[p.provider] ?? p.provider}
                        <Badge tone={p.verified ? 'success' : 'warning'}>
                          {p.verified ? 'Verified' : 'Not verified'}
                        </Badge>
                        <Badge tone={on ? 'success' : 'neutral'}>{on ? 'On' : 'Off'}</Badge>
                      </div>
                      {on ? (
                        <p className="text-brand-meta">
                          On since {recordedAt(p.automaticPayoutsAt!)}
                        </p>
                      ) : null}
                      {!on && p.switchedOffAt ? (
                        <p className="text-brand-meta">
                          Turned off by a Super Admin {recordedAt(p.switchedOffAt)}. Stays off until
                          turned on here.
                        </p>
                      ) : null}
                      {p.accountId ? (
                        <p className="text-brand-meta">
                          Account <span className="font-mono">{p.accountId}</span>
                          {p.accountSource === 'API'
                            ? ' (created by ETicketsGo)'
                            : p.accountSource === 'ADMIN'
                              ? ' (connected by a Super Admin)'
                              : ''}
                        </p>
                      ) : null}
                      {provider === 'razorpay' && !data.routeEnabled ? (
                        <p className="text-brand-meta">Razorpay Route is off on this platform.</p>
                      ) : null}
                    </div>
                    {mayExecute ? (
                      <Button
                        size="sm"
                        variant={on ? 'outline' : 'primary'}
                        disabled={!on && !p.verified}
                        loading={toggle.isPending && toggle.variables?.provider === provider}
                        onClick={() => toggle.mutate({ provider, enabled: !on })}
                      >
                        {on ? 'Turn off' : 'Turn on'}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {mayExecute ? (
            <form
              className="space-y-2 border-t border-border pt-3"
              data-testid="admin-razorpay-link"
              onSubmit={(e) => {
                e.preventDefault();
                if (linkedId.trim()) link.mutate();
              }}
            >
              <Input
                id="admin-razorpay-linked-account"
                label="Override: connect an existing Razorpay linked account"
                placeholder="acc_..."
                autoComplete="off"
                value={linkedId}
                onChange={(e) => setLinkedId(e.target.value)}
                hint="Only for an account made by hand in the Razorpay dashboard. Organizers get theirs created from the Payouts page. Super Admin and a recent second factor."
              />
              <Button
                type="submit"
                size="sm"
                variant="outline"
                loading={link.isPending}
                disabled={!linkedId.trim()}
              >
                Connect account
              </Button>
            </form>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
