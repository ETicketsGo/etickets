import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { getParsed, postParsed } from '@/services/http';
import { bookingKeys } from './api';
import {
  resolvedShareSchema,
  shareActivitySchema,
  shareCreatedSchema,
  type ShareExpiry,
  type SharePermission,
} from './transfer';

/**
 * The transfer endpoints the website uses. The app adds no rule of its own: the server decides
 * who may make a link, whether a ticket can still be given away, and who may accept it.
 */
export const transferKeys = {
  shares: (ticketId: string) => ['shares', ticketId] as const,
  share: (token: string) => ['share', token] as const,
};

/** The holder's links for one ticket (GET /tickets/:id/shares). */
export function useShareActivity(ticketId: string, enabled: boolean) {
  return useQuery({
    queryKey: transferKeys.shares(ticketId),
    queryFn: () =>
      getParsed(`/tickets/${encodeURIComponent(ticketId)}/shares`, shareActivitySchema),
    enabled: enabled && ticketId.length > 0,
    staleTime: 0,
  });
}

/** Make a share or transfer link (POST /tickets/:id/share), as the website's dialog. */
export function useCreateShareLink(ticketId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ permission, expiry }: { permission: SharePermission; expiry: ShareExpiry }) =>
      postParsed(
        `/tickets/${encodeURIComponent(ticketId)}/share`,
        { permission, expiry },
        shareCreatedSchema,
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: transferKeys.shares(ticketId) });
    },
  });
}

/** Revoke a link that has not been used (POST /shares/:id/revoke). */
export function useRevokeShare(ticketId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (shareId: string) =>
      postParsed(
        `/shares/${encodeURIComponent(shareId)}/revoke`,
        {},
        z.object({ id: z.string() }).passthrough(),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: transferKeys.shares(ticketId) });
    },
  });
}

/**
 * What a share link grants, read the way the website's /share/<token> page reads it (POST
 * /public/share/:token, no sign-in needed). Not retried: a revoked or expired link answers the
 * same way every time, and each read counts as an open.
 */
export function useResolveShare(token: string) {
  return useQuery({
    queryKey: transferKeys.share(token),
    queryFn: () =>
      postParsed(`/public/share/${encodeURIComponent(token)}`, {}, resolvedShareSchema),
    enabled: token.length > 0,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
}

/**
 * Accept a transfer link (POST /attendee-invites/:token/accept), signed in. The server moves the
 * ticket to this account and rotates its QR. The wallet is read again so the ticket appears.
 */
export function useAcceptTransfer(token: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      postParsed(
        `/attendee-invites/${encodeURIComponent(token)}/accept`,
        {},
        z.object({ id: z.string() }).passthrough(),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: bookingKeys.tickets() });
      void queryClient.invalidateQueries({ queryKey: bookingKeys.all });
    },
  });
}
