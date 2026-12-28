import { WifiOff } from 'lucide-react';
import { ButtonLink, EmptyState } from '@eticketsgo/web-kit';

/** Shown where an offline check-in page would load, when the feature is not switched on. */
export function OfflineCheckinOff({ eventId }: { eventId: string }) {
  return (
    <EmptyState
      icon={WifiOff}
      title="Offline check-in is not switched on for your account."
      hint="Ordinary check-in works as usual."
      action={
        <ButtonLink href={`/organizer/events/${eventId}/checkin`} variant="outline">
          Go to check-in
        </ButtonLink>
      }
    />
  );
}
