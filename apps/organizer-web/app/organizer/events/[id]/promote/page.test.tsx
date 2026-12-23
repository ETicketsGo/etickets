import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'ev1' }) }));
vi.mock('@/components/org-context', () => ({
  useOrg: () => ({ activeOrg: { id: 'orgA' } }),
}));

import PromoteTab from './page';

const promotion = {
  eventId: 'ev1',
  title: 'Jazz Night',
  slug: 'jazz-night',
  published: true,
  publicUrl: 'https://example.test/e/jazz-night',
  qrDataUrl: '',
};

function render(featured: Record<string, unknown>) {
  const qc = new QueryClient();
  qc.setQueryData(['event-promotion', 'ev1'], promotion);
  // The event belongs to orgB; the console is switched to orgA.
  qc.setQueryData(['event', 'ev1'], { id: 'ev1', organizationId: 'orgB', sessions: [] });
  qc.setQueryData(['featured', 'orgB', 'ev1'], {
    eventStatus: 'PUBLISHED',
    featuredFrom: null,
    featuredUntil: null,
    requests: [],
    ...featured,
  });
  qc.setQueryData(['share-results', 'orgB', 'ev1'], { rows: [] });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <PromoteTab />
    </QueryClientProvider>,
  );
  const keys = qc
    .getQueryCache()
    .getAll()
    .map((q) => JSON.stringify(q.queryKey));
  return { html, keys };
}

describe('Promote page for an event of another organization', () => {
  it('asks for follower pushes, share results and featured with the event organization, never the active one', () => {
    const { html, keys } = render({});
    expect(keys).toContain(JSON.stringify(['follower-push', 'orgB', 'ev1']));
    expect(keys).toContain(JSON.stringify(['share-results', 'orgB', 'ev1']));
    expect(keys).toContain(JSON.stringify(['featured', 'orgB', 'ev1']));
    expect(keys.some((k) => k.includes('orgA'))).toBe(false);
    // Seeded under orgB only: it renders, which it could not do under the active org.
    expect(html).toContain('Request a featured spot');
    expect(html).not.toContain('could not load');
  });

  it('offers no featured request for a film, and says why in one plain line', () => {
    const { html } = render({ isFilm: true });
    expect(html).not.toContain('Request a featured spot');
    expect(html).toContain('Films cannot be featured on the home page');
  });
});
