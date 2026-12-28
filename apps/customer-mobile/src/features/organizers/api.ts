import { useQuery } from '@tanstack/react-query';
import { getParsed } from '@/services/http';
import { ORGANIZER_ID, organizerProfileSchema } from './schema';

export const organizerKeys = {
  all: ['organizer'] as const,
  detail: (id: string) => [...organizerKeys.all, id] as const,
};

/** An organizer's public profile and their live events. */
export function useOrganizer(id: string) {
  return useQuery({
    queryKey: organizerKeys.detail(id),
    queryFn: () =>
      getParsed(`/public/organizers/${encodeURIComponent(id)}`, organizerProfileSchema),
    enabled: ORGANIZER_ID.test(id),
    staleTime: 60_000,
  });
}
