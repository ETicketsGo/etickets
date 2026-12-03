import { localizedMetadata } from '@/lib/seo';

/*
  This page's own name and canonical URL. Without this layout it inherited the Help section's,
  so /help/complaint told search engines that /help was the real version of it.
*/
export const generateMetadata = localizedMetadata('/help/complaint', {
  title: 'Raise a complaint',
  description: 'Raise a complaint about an organizer or an event you booked.',
});

export default function HelpPageLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
