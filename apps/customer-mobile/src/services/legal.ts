import { t } from '@/i18n';
import { env } from './env';

/**
 * Legal and support URLs.
 *
 * Derived from ONE configured web host rather than scattered as literals across screens.
 * The reason is concrete: these must differ per environment (a QA build must not link a
 * tester to the production terms), and both app stores require the privacy policy URL
 * in the listing to match the one in the app. Hard-coded strings drift from both.
 *
 * The paths mirror the customer-web routes. If a page moves, it moves here once.
 */
const LEGAL_PATHS = {
  terms: '/terms',
  privacy: '/privacy',
  refunds: '/refunds',
  cancellation: '/cancellation',
  cookies: '/cookies',
  sms: '/sms',
  support: '/contact',
} as const;

export type LegalDocument = keyof typeof LEGAL_PATHS;

/**
 * Fallback host for builds with no EXPO_PUBLIC_WEB_HOST.
 *
 * Production is the safe default here, unlike everywhere else in this app: a legal link
 * that 404s is worse than one pointing at the canonical published document, and these
 * pages are public, static and identical in content across environments.
 */
// www, not the bare domain: eticketsgo.com/privacy is a 404 (only the bare root redirects),
// so every legal link in a production build pointed at a missing page. Checked 2026-10-24.
const FALLBACK_HOST = 'www.eticketsgo.com';

export function legalUrl(document: LegalDocument): string {
  const host = env.webHost ?? FALLBACK_HOST;
  return `https://${host}${LEGAL_PATHS[document]}`;
}

/** Every legal link, for rendering a settings section. */
export function legalLinks(): { key: LegalDocument; label: string; url: string }[] {
  return [
    { key: 'terms', label: t('mobileAccount.legal.terms'), url: legalUrl('terms') },
    { key: 'privacy', label: t('mobileAccount.legal.privacy'), url: legalUrl('privacy') },
    { key: 'refunds', label: t('mobileAccount.legal.refunds'), url: legalUrl('refunds') },
    {
      key: 'cancellation',
      label: t('mobileAccount.legal.cancellation'),
      url: legalUrl('cancellation'),
    },
    { key: 'cookies', label: t('mobileAccount.legal.cookies'), url: legalUrl('cookies') },
    { key: 'sms', label: t('mobileAccount.legal.sms'), url: legalUrl('sms') },
  ];
}

/**
 * A page on the storefront, from the same configured host as the legal links. For flows
 * that live on the website and are not rebuilt in the app (password reset).
 */
export function webUrl(path: `/${string}`): string {
  return `https://${env.webHost ?? FALLBACK_HOST}${path}`;
}
