'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  ApiRequestError,
  api,
  Button,
  Card,
  Input,
  Textarea,
  useToast,
  type AppVersionSetting,
} from '@eticketsgo/web-kit';
import { useHolds } from '@/lib/capabilities';
import { appVersionFormProblem, needsLiveTick } from '@/lib/app-versions';

const LABEL = { android: 'Android', ios: 'iOS' } as const;

function saveFailure(err: unknown): string {
  if (!(err instanceof ApiRequestError)) {
    return 'Could not save: the server could not be reached. Nothing was changed.';
  }
  if (err.code === 'MFA_STEP_UP_REQUIRED') return 'Confirm it is you first. Nothing was changed.';
  if (err.status === 403) return 'Only a Super Admin can change the app versions.';
  return err.message || 'Could not save. Nothing was changed.';
}

/**
 * The newest and the oldest app version people may use, per store. Nothing set means the app
 * never shows an update prompt. Roll out in order: publish in the store, set the latest version
 * (tick "live in the store"), and only later raise the minimum.
 */
export function AppVersionsCard() {
  const mayChange = useHolds('PLATFORM_CONFIG');
  const q = useQuery({
    queryKey: ['admin', 'app-versions'],
    queryFn: () => api.admin.appVersions.list(),
  });
  return (
    <Card title="App versions (mobile)">
      <p className="mb-4 text-brand-ui text-text-secondary">
        What the mobile app is told about its own version. The latest version shows people an
        optional update message. The minimum version blocks older apps until they update, and only
        while the Mandatory updates switch is on (the emergency switch). Leave a platform empty and
        the app shows nothing. The same for every market.
      </p>
      {q.isLoading && <p className="text-brand-ui text-text-secondary">Loading...</p>}
      {q.isError && <p className="text-brand-ui text-status-error">Could not load the versions.</p>}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {(q.data?.platforms ?? []).map((p) => (
          <PlatformBlock key={p.platform} p={p} mayChange={mayChange} />
        ))}
      </div>
    </Card>
  );
}

function PlatformBlock({ p, mayChange }: { p: AppVersionSetting; mayChange: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [latest, setLatest] = useState(p.latestVersion);
  const [minimum, setMinimum] = useState(p.minimumSupportedVersion);
  const [storeUrl, setStoreUrl] = useState(p.storeUrl);
  const [mandatory, setMandatory] = useState(p.mandatoryEnabled);
  const [message, setMessage] = useState(p.message ?? '');
  const [live, setLive] = useState(false);

  const form = {
    latestVersion: latest,
    minimumSupportedVersion: minimum,
    storeUrl,
    liveInStore: live,
  };
  const problem = appVersionFormProblem(form, p.confirmedLatestVersion);
  const tickNeeded = needsLiveTick(form, p.confirmedLatestVersion);
  const name = LABEL[p.platform];

  const save = useMutation({
    mutationFn: () =>
      api.admin.appVersions.update(p.platform, {
        latestVersion: latest.trim(),
        minimumSupportedVersion: minimum.trim(),
        storeUrl: storeUrl.trim(),
        mandatoryEnabled: mandatory,
        message: message.trim() ? message.trim() : null,
        liveInStore: live,
      }),
    onSuccess: () => {
      toast.push(`${name} app versions saved.`, 'success');
      setLive(false);
      void qc.invalidateQueries({ queryKey: ['admin', 'app-versions'] });
    },
    onError: (err) => toast.push(saveFailure(err), 'error'),
  });

  return (
    <section
      aria-label={`${name} app versions`}
      className="space-y-3 rounded-md border border-border p-4"
      data-testid={`app-versions-${p.platform}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-brand-ui font-semibold text-text-primary">{name}</h3>
        <span className="text-brand-meta text-text-muted">
          {p.configured
            ? `Last confirmed live in the store: ${p.confirmedLatestVersion ?? 'none'}`
            : 'Not set: no update prompt is shown.'}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-brand-ui text-text-primary">
          <span>Latest version</span>
          <Input
            value={latest}
            onChange={(e) => setLatest(e.target.value)}
            placeholder="1.2.0"
            disabled={!mayChange}
          />
        </label>
        <label className="space-y-1 text-brand-ui text-text-primary">
          <span>Minimum supported version</span>
          <Input
            value={minimum}
            onChange={(e) => setMinimum(e.target.value)}
            placeholder="1.0.0"
            disabled={!mayChange}
          />
        </label>
      </div>
      <label className="block space-y-1 text-brand-ui text-text-primary">
        <span>Store link</span>
        <Input
          value={storeUrl}
          onChange={(e) => setStoreUrl(e.target.value)}
          placeholder="https://play.google.com/store/apps/details?id=..."
          disabled={!mayChange}
        />
      </label>
      <label className="block space-y-1 text-brand-ui text-text-primary">
        <span>Message (optional)</span>
        <Textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={2}
          maxLength={300}
          disabled={!mayChange}
        />
      </label>
      <label className="flex items-center gap-2 text-brand-ui text-text-primary">
        <input
          type="checkbox"
          checked={mandatory}
          onChange={(e) => setMandatory(e.target.checked)}
          disabled={!mayChange}
        />
        <span>Mandatory updates on (turn off to stop blocking old apps at once)</span>
      </label>
      {tickNeeded && (
        <label className="flex items-center gap-2 text-brand-ui text-text-primary">
          <input
            type="checkbox"
            checked={live}
            onChange={(e) => setLive(e.target.checked)}
            disabled={!mayChange}
          />
          <span>This version is live in the store</span>
        </label>
      )}
      {mayChange && problem && (
        <p className="text-brand-meta text-status-error" data-testid="problem">
          {problem}
        </p>
      )}
      {mayChange ? (
        <Button onClick={() => save.mutate()} disabled={!!problem || save.isPending}>
          {save.isPending ? 'Saving...' : `Save ${name}`}
        </Button>
      ) : (
        <p className="text-brand-meta text-text-muted">Only a Super Admin can change this.</p>
      )}
    </section>
  );
}
