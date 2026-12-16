import { t, tk } from '@/i18n';
import type { DiscoveryScope } from './api';

/** The country as a place name in a sentence ("the United States"), by key in each language. */
const COUNTRY_NAME: Record<string, string> = {
  IN: tk('mobileAccount.home.country.IN'),
  US: tk('mobileAccount.home.country.US'),
  CA: tk('mobileAccount.home.country.CA'),
};

function countryPlace(scope: DiscoveryScope): string | undefined {
  const key = scope.country ? COUNTRY_NAME[scope.country.toUpperCase()] : undefined;
  return key ? t(key) : undefined;
}

/** "Coming up in Bengaluru", "Coming up in India", or just "Coming up". */
export function comingUpTitle(scope: DiscoveryScope): string {
  if (scope.city) return t('home.sections.upcomingIn', { place: scope.city });
  const country = countryPlace(scope);
  return country ? t('home.sections.upcomingIn', { place: country }) : t('home.sections.upcoming');
}

/**
 * What Home says when its scope has nothing on sale. Without a chosen city, Home is scoped
 * to the visitor's country, so "No events are on sale yet" would be untrue whenever another
 * country has events: name the scope, and point at the city button that reaches the rest.
 */
export function emptyHomeCopy(scope: DiscoveryScope): { title: string; message: string } {
  const other = t('mobileAccount.home.pickAnother');
  if (scope.city) {
    return { title: t('mobileAccount.home.nothingIn', { place: scope.city }), message: other };
  }
  const country = countryPlace(scope);
  if (country) {
    return { title: t('mobileAccount.home.nothingIn', { place: country }), message: other };
  }
  return { title: t('mobileAccount.home.noneTitle'), message: t('home.empty.checkBack') };
}
