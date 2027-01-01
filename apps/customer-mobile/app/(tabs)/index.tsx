import { RefreshControl, ScrollView } from 'react-native';
import { AppHeader } from '@/components/app-header';
import { Screen } from '@/components/screen';
import { OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { DiscoverySections } from '@/features/discovery/discovery-sections';
import { useDiscovery } from '@/features/discovery/api';
import { useCityPreference } from '@/features/location/api';
import { ElsewhereAction } from '@/features/location/elsewhere';
import { CitySuggestionBar, CountryPrompt } from '@/features/location/city-picker';

/**
 * Home: the storefront's front page on a phone. Browsable without an account, and scoped
 * to where the customer is shopping: the chosen city, or else the country the server
 * resolved for them (it shows a customer in the United States nothing from Hyderabad
 * unless they ask for it).
 */
export default function HomeScreen() {
  const online = useOnline();
  const location = useCityPreference();
  const scope = {
    city: location.city,
    country: location.scopeCountry,
    cityCountry: location.cityCountry,
  };
  // Same query DiscoverySections reads, so pull-to-refresh reloads the sections in place.
  // No market known yet: ask for a country rather than load a guessed one.
  const loadable = location.ready && !location.needsCountry;
  const { refetch, isRefetching } = useDiscovery(scope, loadable);

  return (
    <Screen padded={false} edges={['top']}>
      <AppHeader location={location} />
      {!online ? <OfflineBanner /> : null}
      <CitySuggestionBar preference={location} />
      <ScrollView
        className="flex-1"
        contentContainerClassName="pb-10"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isRefetching}
            onRefresh={() => {
              // refetch() ignores `enabled`: never ask for an unscoped catalogue.
              if (loadable) void refetch();
            }}
          />
        }
      >
        {location.ready && location.needsCountry ? (
          <CountryPrompt preference={location} />
        ) : (
          <DiscoverySections
            scope={scope}
            ready={loadable}
            emptyAction={<ElsewhereAction preference={location} />}
          />
        )}
      </ScrollView>
    </Screen>
  );
}
