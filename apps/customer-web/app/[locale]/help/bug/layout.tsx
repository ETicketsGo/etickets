import { localizedMetadata } from '@/lib/seo';

/*
  This page's own name and canonical URL. Without this layout it inherited the Help section's,
  so /help/bug told search engines that /help was the real version of it.
*/
export const generateMetadata = localizedMetadata('/help/bug', {
  title: 'Report a bug',
  description: 'Tell us about something on ETicketsGo that does not work.',
});

export default function HelpPageLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
