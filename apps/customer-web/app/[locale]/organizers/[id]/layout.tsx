import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { JsonLd } from '@/components/json-ld';
import { alternatesFor, localizedPath, shareCards } from '@/lib/seo';
import { organizerRobots, publicProfileGone } from '@/lib/organizer-indexing';
import { canonicalSiteUrl } from '@/lib/site-url';
import { buildOrganizerJsonLd } from '@/lib/structured-data';
import { apiBase, loadOrganizer, upcomingCount } from './load-organizer';

/**
 * An organizer's page named after the organizer, with its own canonical URL and Organization
 * markup.
 *
 * It was a client component only: the HTML said "Organizer" and held a grey box, so a search
 * engine (or a link preview) saw nothing of who the organizer is. An unknown id answered 200 with
 * "We couldn't load this organizer", a soft 404. Now a definite 404 from the API is a 404 here;
 * a network failure is not (the page renders and the browser tries again).
 *
 * Indexed only when the profile is approved, has a real name, a description or a logo, and has
 * put at least one event out to the public, upcoming or past (`lib/organizer-indexing.ts`).
 * Otherwise noindex, follow: the page stays, its links are still followed.
 *
 * A suspended, pending or rejected organizer has no page at all: the API answers 404 for them
 * (owner rule, 2026-12), and so does this page. `approved: false` from an API older than that
 * rule is read the same way (`publicProfileGone`).
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}): Promise<Metadata> {
  const { locale, id } = await params;
  const path = `/organizers/${id}`;
  const result = await loadOrganizer(id);
  if (publicProfileGone(result)) return { title: 'Organizer not found', alternates: {} };
  const org = result.kind === 'ok' ? result.data : null;
  if (!org?.name) return { title: 'Organizer', alternates: alternatesFor(locale, path) };
  const upcoming = upcomingCount(org);
  /*
    The organizer's own description, trimmed. Without one, what the page shows as fact: the name
    and how many events are coming up, never a sentence about them we made up.
  */
  const description =
    org.description?.trim().slice(0, 200) ||
    (upcoming > 0
      ? `Events by ${org.name} on ETicketsGo: ${upcoming} upcoming event${upcoming === 1 ? '' : 's'}.`
      : `Events by ${org.name} on ETicketsGo.`);
  return {
    title: org.name,
    description,
    robots: organizerRobots(org),
    alternates: alternatesFor(locale, path),
    ...shareCards({ locale, path, title: `${org.name} - ETicketsGo`, description }),
  };
}

export default async function OrganizerLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  const result = await loadOrganizer(id);
  if (publicProfileGone(result)) notFound();
  const jsonLd =
    result.kind === 'ok'
      ? buildOrganizerJsonLd(result.data, {
          pageUrl: `${canonicalSiteUrl()}${localizedPath(locale, `/organizers/${id}`)}`,
          apiUrl: apiBase(),
        })
      : null;
  return (
    <>
      {jsonLd ? <JsonLd data={jsonLd} /> : null}
      {children}
    </>
  );
}
