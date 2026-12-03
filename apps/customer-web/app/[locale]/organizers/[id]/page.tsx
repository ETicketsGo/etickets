import { HydrationBoundary } from '@tanstack/react-query';
import { prefetchPublic } from '@/lib/prefetch';
import { organizerQuery } from '@/lib/storefront-queries';
import { OrganizerProfilePage } from './organizer-page';

/**
 * An organizer's page, drawn with the organizer.
 *
 * The profile is read here with the key `OrganizerProfilePage` asks for, so the first paint (and
 * the HTML a crawler reads) is the name, the description and the events, not a grey box. A slow
 * or failed read leaves it to the browser, as before (`lib/prefetch.ts`).
 */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const state = await prefetchPublic((client) => client.prefetchQuery(organizerQuery(id)));
  return (
    <HydrationBoundary state={state}>
      <OrganizerProfilePage />
    </HydrationBoundary>
  );
}
