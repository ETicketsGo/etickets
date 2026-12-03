import { localizedMetadata } from '@/lib/seo';

/*
  This page's own name and canonical URL. Without this layout it inherited the Help section's,
  so /help/feature told search engines that /help was the real version of it.
*/
export const generateMetadata = localizedMetadata('/help/feature', {
  title: 'Request a feature',
  description: 'Tell us what you would like ETicketsGo to do.',
});

export default function HelpPageLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
