import type { DiscoveryScope } from './api';

const COUNTRY_NAME: Record<string, string> = { IN: 'India', US: 'the United States', CA: 'Canada' };

/** "Coming up in Bengaluru", "Coming up in India", or just "Coming up". */
export function comingUpTitle(scope: DiscoveryScope): string {
  if (scope.city) return `Coming up in ${scope.city}`;
  const country = scope.country ? COUNTRY_NAME[scope.country.toUpperCase()] : undefined;
  return country ? `Coming up in ${country}` : 'Coming up';
}

/**
 * What Home says when its scope has nothing on sale. Without a chosen city, Home is scoped
 * to the visitor's country, so "No events are on sale yet" would be untrue whenever another
 * country has events: name the scope, and point at the city button that reaches the rest.
 */
export function emptyHomeCopy(scope: DiscoveryScope): { title: string; message: string } {
  const other = 'Pick another city or country from the button at the top.';
  if (scope.city) return { title: `Nothing on sale in ${scope.city} yet`, message: other };
  const country = scope.country ? COUNTRY_NAME[scope.country.toUpperCase()] : undefined;
  if (country) return { title: `Nothing on sale in ${country} yet`, message: other };
  return { title: 'No events are on sale yet', message: 'Check back soon.' };
}
