'use client';

import { useQuery } from '@tanstack/react-query';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Copy, Check, Download, QrCode, Share2, Mail, ExternalLink } from 'lucide-react';
import {
  api,
  apiAssetUrl,
  Card,
  Button,
  Skeleton,
  ErrorState,
  EmptyState,
  useToast,
} from '@eticketsgo/web-kit';
import {
  SHARE_SOURCE_LABELS,
  SHARE_SOURCES,
  withShareSource,
  type ShareSource,
} from '@eticketsgo/shared-types';
import { timeAtVenue } from '@/components/events/event-list-model';
import { useOrg } from '@/components/org-context';
import { ShareResultsCard } from '@/components/marketing/share-results-card';
import { FeaturedRequestCard } from '@/components/marketing/featured-request-card';
import { FollowerPushCard } from '@/components/marketing/follower-push-card';
import {
  ARTWORK_SIZES,
  buildPoster,
  buildSocialArt,
  downloadDataUrl,
  type ArtworkKind,
} from '@/lib/promo-artwork';

export default function PromoteTab() {
  const { id } = useParams<{ id: string }>();
  const toast = useToast();
  const [copied, setCopied] = useState<string | null>(null);
  const { activeOrg } = useOrg();
  const [artBusy, setArtBusy] = useState<ArtworkKind | null>(null);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['event-promotion', id],
    queryFn: () => api.events.promotion(id),
  });
  // The same event the page header shows (cached), for the poster's date and venue.
  const eventQ = useQuery({ queryKey: ['event', id], queryFn: () => api.events.get(id) });

  /*
    The event's OWN organization, not whichever one the switcher is on: an event opened from
    another organization's list belongs to that one, and every call about it is checked against
    membership there. Using the active one made these cards fail with "could not load" for
    exactly those events. Only if the event itself cannot be read do we fall back to the active
    one (the server still decides who may see what).
  */
  const eventOrgId = eventQ.data?.organizationId ?? (eventQ.isError ? activeOrg.id : null);

  if (isError)
    return (
      <ErrorState
        message="We couldn't load your marketing links. Please try again."
        onRetry={() => refetch()}
      />
    );
  if (isLoading || !data) return <Skeleton className="h-64 w-full" />;

  const { title, publicUrl, qrDataUrl, published } = data;

  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setTimeout(() => setCopied((c) => (c === label ? null : c)), 2000);
    } catch {
      toast.push('Copy failed — you can select the text manually.', 'error');
    }
  };

  const shareText = `Get your tickets for ${title}`;
  const enc = encodeURIComponent;
  /** The event link for one channel: the same page, tagged so its sales can be told apart. */
  const linkFor = (src: ShareSource) => withShareSource(publicUrl, src);
  /** Where a channel can be opened directly; Instagram and the QR have no share address. */
  const openFor = (src: ShareSource): string | null => {
    const url = linkFor(src);
    switch (src) {
      case 'whatsapp':
        return `https://wa.me/?text=${enc(`${shareText} ${url}`)}`;
      case 'facebook':
        return `https://www.facebook.com/sharer/sharer.php?u=${enc(url)}`;
      case 'x':
        return `https://twitter.com/intent/tweet?text=${enc(shareText)}&url=${enc(url)}`;
      case 'email':
        return `mailto:?subject=${enc(`You're invited to ${title}`)}&body=${enc(`${shareText}\n${url}`)}`;
      default:
        return null;
    }
  };

  const emailTemplate = `Subject: You're invited to ${title}

Hi there,

I'd love for you to join me at ${title}. Grab your tickets here:
${linkFor('email')}

Hope to see you there!`;

  const makeArtwork = async (kind: ArtworkKind) => {
    setArtBusy(kind);
    try {
      const ev = eventQ.data;
      const next = ev?.sessions
        .filter((x) => x.status !== 'CANCELLED' && new Date(x.endsAt).getTime() > Date.now())
        .sort((x, y) => x.startsAt.localeCompare(y.startsAt))[0];
      const facts = [
        next && ev ? timeAtVenue(next.startsAt, ev.venue) : null,
        ev?.venue ? [ev.venue.name, ev.venue.city].filter(Boolean).join(', ') : null,
      ].filter((f): f is string => Boolean(f));
      const input = {
        title,
        displayUrl: publicUrl,
        qrDataUrl, // already encodes ?src=qr
        facts,
        imageUrl: apiAssetUrl(ev?.imageVariants?.banner ?? ev?.imagePath),
      };
      const png = kind === 'poster' ? await buildPoster(input) : await buildSocialArt(kind, input);
      downloadDataUrl(png, `${data.slug}-${kind}.png`);
    } catch {
      toast.push('Could not generate the artwork. Please try again.', 'error');
    } finally {
      setArtBusy(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-brand-title font-semibold text-text-primary">Promote this event</h2>
          <p className="mt-1 text-brand-meta text-text-secondary">
            Share your event page, download assets, and invite your audience.
          </p>
        </div>
      </div>

      {!published && (
        <div className="rounded-xl border border-status-warning/30 bg-status-warning/5 px-4 py-3 text-brand-meta text-status-warning">
          This event isn&rsquo;t published yet. These links will only work for visitors once
          it&rsquo;s live.
        </div>
      )}

      <Card title="Event link">
        <div className="space-y-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              readOnly
              aria-label="Public event link"
              value={publicUrl}
              className="flex-1 rounded-lg border border-border-strong bg-background-subtle px-3 py-2 text-brand-ui text-text-primary"
              onFocus={(e) => e.currentTarget.select()}
            />
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => copy(publicUrl, 'link')}
                aria-label="Copy event link"
              >
                {copied === 'link' ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied === 'link' ? 'Copied' : 'Copy link'}
              </Button>
              <a href={publicUrl} target="_blank" rel="noopener noreferrer">
                <Button variant="ghost" size="sm">
                  <ExternalLink className="h-4 w-4" />
                  Open
                </Button>
              </a>
            </div>
          </div>

          <div className="pt-1">
            <p className="mb-2 inline-flex items-center gap-1.5 text-brand-meta text-text-muted">
              <Share2 className="h-4 w-4" /> One link for each place you share. Each adds a tag, so
              the results below show which one sold tickets.
            </p>
            <ul className="divide-y divide-border rounded-lg border border-border">
              {SHARE_SOURCES.map((src) => {
                const open = openFor(src);
                const label = SHARE_SOURCE_LABELS[src];
                return (
                  <li
                    key={src}
                    className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <span className="text-brand-ui text-text-primary">{label}</span>
                    <span className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => copy(linkFor(src), src)}
                        aria-label={`Copy ${label} link`}
                      >
                        {copied === src ? (
                          <Check className="h-4 w-4" />
                        ) : (
                          <Copy className="h-4 w-4" />
                        )}
                        {copied === src ? 'Copied' : 'Copy link'}
                      </Button>
                      {open && (
                        <a href={open} target="_blank" rel="noopener noreferrer">
                          <Button variant="ghost" size="sm" aria-label={`Open ${label}`}>
                            <ExternalLink className="h-4 w-4" />
                            Open
                          </Button>
                        </a>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 [&>*]:min-w-0">
        <Card title="QR code & artwork">
          <div className="flex flex-col items-center gap-4">
            {qrDataUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={qrDataUrl}
                alt={`QR code linking to ${title}`}
                className="h-48 w-48 rounded-lg border border-border bg-white p-2"
              />
            ) : (
              <EmptyState icon={QrCode} title="No QR code" hint="Try refreshing." />
            )}
            <div className="flex flex-wrap justify-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => downloadDataUrl(qrDataUrl, `${data.slug}-qr.png`)}
              >
                <Download className="h-4 w-4" />
                Download QR
              </Button>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {(['poster', 'square', 'story'] as const).map((kind) => (
                <Button
                  key={kind}
                  variant={kind === 'poster' ? 'primary' : 'outline'}
                  size="sm"
                  loading={artBusy === kind}
                  disabled={artBusy !== null}
                  onClick={() => makeArtwork(kind)}
                >
                  <Download className="h-4 w-4" />
                  {kind === 'poster' ? 'Download poster' : ARTWORK_SIZES[kind].label}
                </Button>
              ))}
            </div>
            <p className="text-center text-brand-meta text-text-muted">
              The QR code and artwork use your QR link, so scans show up in the results below.
            </p>
          </div>
        </Card>

        <Card title="Email invitation">
          <div className="space-y-3">
            <pre
              tabIndex={0}
              aria-label="Email template"
              className="max-h-56 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg border border-border bg-background-subtle p-3 text-brand-meta text-text-secondary"
            >
              {emailTemplate}
            </pre>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => copy(emailTemplate, 'email')}>
                {copied === 'email' ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied === 'email' ? 'Copied' : 'Copy template'}
              </Button>
              <a
                href={`mailto:?subject=${enc(`You're invited to ${title}`)}&body=${enc(
                  `${shareText}\n${linkFor('email')}`,
                )}`}
              >
                <Button variant="ghost" size="sm">
                  <Mail className="h-4 w-4" />
                  Open in email
                </Button>
              </a>
            </div>
          </div>
        </Card>
      </div>

      {eventOrgId ? (
        <>
          <div id="follower-push" className="scroll-mt-24">
            <FollowerPushCard orgId={eventOrgId} eventId={id} />
          </div>

          <ShareResultsCard orgId={eventOrgId} eventId={id} />
          <FeaturedRequestCard orgId={eventOrgId} eventId={id} published={published} />
        </>
      ) : (
        <Skeleton className="h-40 w-full" />
      )}
    </div>
  );
}
