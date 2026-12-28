'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  BarChart3,
  BellRing,
  Mail,
  Megaphone,
  Share2,
  Sparkles,
  Ticket,
  TicketPercent,
  type LucideIcon,
} from 'lucide-react';
import {
  api,
  ButtonLink,
  Card,
  ErrorState,
  PageHeader,
  Select,
  Skeleton,
  StatCard,
} from '@eticketsgo/web-kit';
import { useOrg } from '@/components/org-context';

/** One clear action: what it does, and the button that does it. */
function ActionCard({
  icon: Icon,
  title,
  text,
  action,
  children,
}: {
  icon: LucideIcon;
  title: string;
  text: string;
  action: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex h-full flex-col rounded-2xl border border-border bg-background-surface p-5">
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-background-subtle text-text-primary">
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <h2 className="text-brand-ui font-semibold text-text-primary">{title}</h2>
      </div>
      <p className="mt-3 flex-1 text-brand-meta text-text-secondary">{text}</p>
      {children}
      <div className="mt-4">{action}</div>
    </div>
  );
}

/**
 * Marketing: the few things an organizer does to sell more, each one click away, and three
 * honest numbers. Everything here already exists elsewhere in the console; this page is the
 * map, not new machinery (discount codes, email to followers, share links and artwork on each
 * event's Promote page, results).
 */
export default function MarketingPage() {
  const { activeOrg } = useOrg();
  const overview = useQuery({
    queryKey: ['marketing-overview', activeOrg.id],
    queryFn: () => api.marketing.overview(activeOrg.id),
  });
  const events = useQuery({
    queryKey: ['marketing-events', activeOrg.id],
    queryFn: () => api.events.list(activeOrg.id),
  });
  const published = (events.data ?? []).filter((e) => e.status === 'PUBLISHED');
  const [eventId, setEventId] = useState('');
  useEffect(() => {
    if (!eventId && published[0]) setEventId(published[0].id);
  }, [eventId, published]);

  const picker = (
    <Select
      label="Choose an event"
      value={eventId}
      onChange={(e) => setEventId(e.target.value)}
      disabled={published.length === 0}
    >
      {published.length === 0 && <option value="">No published events yet</option>}
      {published.map((e) => (
        <option key={e.id} value={e.id}>
          {e.title}
        </option>
      ))}
    </Select>
  );
  const eventLink = (suffix: string) => `/organizer/events/${eventId}/${suffix}`;
  // "Tell your followers" for the chosen event: shown only while the feature is switched on.
  const push = useQuery({
    queryKey: ['follower-push', activeOrg.id, eventId],
    queryFn: () => api.marketing.followerPush(activeOrg.id, eventId),
    enabled: Boolean(eventId),
  });
  const pushPreview = push.data?.enabled ? push.data : null;

  return (
    <div className="space-y-8">
      <PageHeader
        title="Marketing"
        description="Get more people to your events. Pick an action, or see what is already working."
      />

      <section aria-label="Your numbers">
        {overview.isError ? (
          <ErrorState
            message="We could not load your numbers. Please try again."
            onRetry={() => overview.refetch()}
          />
        ) : overview.isLoading || !overview.data ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <StatCard
              label="Active discount codes"
              value={overview.data.activeCoupons}
              icon={TicketPercent}
              href="/organizer/promotions"
            />
            <StatCard
              label="Followers (all)"
              value={overview.data.followers}
              icon={Megaphone}
              href="/organizer/audience"
              hint="Everyone who follows you. Email reaches only those who agreed."
            />
            <StatCard
              label="Campaigns sent, last 30 days"
              value={overview.data.campaignsLast30Days}
              icon={Mail}
              href="/organizer/campaigns"
            />
          </div>
        )}
      </section>

      <section aria-label="Choose an event" className="max-w-md">
        {picker}
        <p className="mt-1 text-brand-meta text-text-muted">
          Used by the event actions below: promote, featured spot and early-bird tickets.
        </p>
      </section>

      <section
        aria-label="Actions"
        className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
      >
        <ActionCard
          icon={TicketPercent}
          title="Create a discount code"
          text="Give buyers a percentage or an amount off at checkout, for a launch, a partner or a loyal crowd."
          action={
            <ButtonLink href="/organizer/promotions" variant="primary">
              Create a coupon
            </ButtonLink>
          }
        />
        <ActionCard
          icon={Share2}
          title="Promote an event"
          text="For the chosen event: tracked links for WhatsApp, Instagram, Facebook, X and email, a QR code, and ready-made artwork."
          action={
            <ButtonLink
              href={eventId ? eventLink('promote') : '/organizer/events'}
              variant="primary"
            >
              Open the promote page
            </ButtonLink>
          }
        />
        <ActionCard
          icon={Mail}
          title="Email your followers"
          text="Send an update to followers who agreed to hear from you. You see counts, never names."
          action={
            <ButtonLink href="/organizer/campaigns/new" variant="primary">
              Write an email
            </ButtonLink>
          }
        />
        {pushPreview && (
          <ActionCard
            icon={BellRing}
            title="Tell your followers"
            text={
              pushPreview.announcement
                ? 'You have already sent the follower push for this event. See how it did on its promote page.'
                : `One push to the app of followers who said yes to your news. ${
                    pushPreview.recipients === 1
                      ? '1 follower'
                      : `${pushPreview.recipients} followers`
                  } can get it for the chosen event.`
            }
            action={
              <ButtonLink href={`${eventLink('promote')}#follower-push`} variant="primary">
                {pushPreview.announcement ? 'See the push' : 'Tell your followers'}
              </ButtonLink>
            }
          />
        )}
        <ActionCard
          icon={Sparkles}
          title="Request a featured spot"
          text="Ask to be shown in the Featured row on the home page. Free; we review each request."
          action={
            <ButtonLink
              href={eventId ? `${eventLink('promote')}#featured` : '/organizer/events'}
              variant="outline"
            >
              Request a spot for this event
            </ButtonLink>
          }
        />
        <ActionCard
          icon={BarChart3}
          title="See results"
          text="How your emails did, and which share links brought confirmed sales."
          action={
            <ButtonLink href="/organizer/campaigns/analytics" variant="outline">
              See results
            </ButtonLink>
          }
        />
        <ActionCard
          icon={Ticket}
          title="Early-bird tickets"
          text="Offer a cheaper ticket for a limited time: add a ticket type with its own price and sales dates, then close it when the window ends."
          action={
            <ButtonLink
              href={eventId ? eventLink('tickets') : '/organizer/events'}
              variant="outline"
            >
              Open the tickets page
            </ButtonLink>
          }
        />
      </section>

      <Card title="Good to know">
        <ul className="list-disc space-y-1 pl-5 text-brand-meta text-text-secondary">
          <li>
            Each channel link adds a tag (such as <code>?src=whatsapp</code>), so you can see which
            one brought buyers.
          </li>
          <li>
            Email goes only to followers who agreed to hear from you.{' '}
            <Link className="underline" href="/organizer/audience">
              See your audience
            </Link>
            .
          </li>
        </ul>
      </Card>
    </div>
  );
}
