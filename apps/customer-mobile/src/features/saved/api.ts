import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { apiClient } from '@/services/api-client';
import { getParsed } from '@/services/http';
import { useAuth } from '@/hooks/use-auth';
import { eventPageSchema, type EventSummary } from '@/features/discovery/schema';
import { chunk, orderByIds, toggledIds } from './saved-events';

/** What `GET /users/me/saved-events` answers (ids only, newest first). */
const savedListSchema = z.object({
  data: z.array(z.object({ eventId: z.string(), savedAt: z.string() })),
  max: z.number().optional(),
});

export const savedKeys = {
  all: ['saved'] as const,
  ids: () => [...savedKeys.all, 'ids'] as const,
  events: (ids: readonly string[]) => [...savedKeys.all, 'events', ids.join(',')] as const,
};

/**
 * The saved event ids on the signed-in account, newest first. Off for a guest: there is no list
 * to read, and the screens ask them to sign in instead.
 */
export function useSavedIds() {
  const { isAuthenticated } = useAuth();
  return useQuery({
    queryKey: savedKeys.ids(),
    queryFn: () => getParsed('/users/me/saved-events', savedListSchema),
    enabled: isAuthenticated,
    select: (d) => d.data.map((e) => e.eventId),
  });
}

/** Whether one event is saved. False while the list loads and for a guest. */
export function useIsSaved(eventId: string | undefined): boolean {
  const { data } = useSavedIds();
  return !!eventId && !!data && data.includes(eventId);
}

/**
 * Save or remove one event. The heart changes at once and goes back if the account refuses
 * (offline, full), so it never shows something the account does not hold.
 */
export function useToggleSaved() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ eventId, save }: { eventId: string; save: boolean }) => {
      if (save) await apiClient.put(`/users/me/saved-events/${encodeURIComponent(eventId)}`);
      else await apiClient.delete(`/users/me/saved-events/${encodeURIComponent(eventId)}`);
    },
    onMutate: async ({ eventId }) => {
      await qc.cancelQueries({ queryKey: savedKeys.ids() });
      const previous = qc.getQueryData<z.infer<typeof savedListSchema>>(savedKeys.ids());
      if (previous) {
        const ids = toggledIds(
          previous.data.map((e) => e.eventId),
          eventId,
        );
        qc.setQueryData(savedKeys.ids(), {
          ...previous,
          data: ids.map((id) => ({
            eventId: id,
            savedAt:
              previous.data.find((e) => e.eventId === id)?.savedAt ?? new Date().toISOString(),
          })),
        });
      }
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(savedKeys.ids(), ctx.previous);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: savedKeys.all }),
  });
}

/** The saved events as cards, current and still on sale, in the order they were saved. */
export function useSavedEvents() {
  const ids = useSavedIds();
  const list = ids.data ?? [];
  const events = useQuery<EventSummary[]>({
    queryKey: savedKeys.events(list),
    enabled: list.length > 0,
    queryFn: async () => {
      const pages = await Promise.all(
        chunk(list).map((part) =>
          getParsed('/public/events', eventPageSchema, {
            ids: part.join(','),
            pageSize: part.length,
          }),
        ),
      );
      return orderByIds(
        list,
        pages.flatMap((p) => p.data),
      );
    },
  });
  return { ids, events, savedCount: list.length };
}
