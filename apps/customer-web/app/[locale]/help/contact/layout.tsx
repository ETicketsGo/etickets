import { localizedMetadata } from '@/lib/seo';

/*
  This page's own name and canonical URL. Without this layout it inherited the Help section's,
  so /help/contact told search engines that /help was the real version of it.
*/
export const generateMetadata = localizedMetadata('/help/contact', {
  title: 'Contact us',
  description: 'Send a message to the ETicketsGo team.',
});

export default function HelpPageLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
