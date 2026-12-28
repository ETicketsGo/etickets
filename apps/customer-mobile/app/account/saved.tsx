import { FlatList, View } from 'react-native';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { AuthGate } from '@/components/auth-gate';
import { EmptyState, ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { useT } from '@/i18n';
import { Text } from '@/ui';
import { EventRow } from '@/features/discovery/event-card';
import { useSavedEvents } from '@/features/saved/api';
import { noLongerOnSaleNote } from '@/features/saved/saved-events';

/**
 * The events a signed-in person saved, on their account, so the list is the same here as on
 * the website. A guest is asked to sign in (the list belongs to an account).
 */
export default function SavedEventsScreen() {
  const t = useT();
  const online = useOnline();
  return (
    <Screen padded={false} edges={['top']}>
      <TopBar title={t('storefront.accountHome.links.saved.label')} />
      {!online ? <OfflineBanner /> : null}
      <AuthGate
        title={t('mobileAccount.saved.gateTitle')}
        message={t('mobileAccount.saved.gateMessage')}
      >
        <SavedList />
      </AuthGate>
    </Screen>
  );
}

function SavedList() {
  const t = useT();
  const { ids, events, savedCount } = useSavedEvents();

  if (ids.isPending || (savedCount > 0 && events.isPending)) {
    return <LoadingState label={t('mobileAccount.saved.loading')} />;
  }
  if (ids.isError || events.isError) {
    return (
      <ErrorState
        title={t('mobileAccount.saved.loadError')}
        message={t('mobileAccount.common.tryAgain')}
        onRetry={() => {
          void ids.refetch();
          void events.refetch();
        }}
      />
    );
  }
  const shown = events.data ?? [];
  if (savedCount === 0) {
    return (
      <EmptyState
        title={t('mobileAccount.saved.emptyTitle')}
        message={t('mobileAccount.saved.emptyMessage')}
      />
    );
  }
  const note = noLongerOnSaleNote(savedCount, shown.length);
  return (
    <FlatList
      data={shown}
      keyExtractor={(e) => e.id}
      contentContainerClassName="px-4 pb-12"
      renderItem={({ item }) => <EventRow event={item} />}
      ListHeaderComponent={
        note ? (
          <View className="pb-2">
            <Text variant="meta" tone="muted">
              {note}
            </Text>
          </View>
        ) : null
      }
    />
  );
}
