import type { Metadata } from 'next';
import { PRIVATE_ROBOTS } from '@/lib/seo';

/*
  The rating page is somebody's own link from a "How was it?" email: never a search result.
  A layout because the page is a client component and `metadata` is a server export.
*/
export const metadata: Metadata = {
  title: 'Rate your event',
  description: 'Tell the organizer how the event went.',
  robots: PRIVATE_ROBOTS,
};

export default function FeedbackLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
