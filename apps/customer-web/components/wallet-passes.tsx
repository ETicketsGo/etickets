'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { Wallet } from 'lucide-react';
import { brandButtonClasses, useToast } from '@eticketsgo/web-kit';
import { api } from '@/lib/api';
import { PASS_OUTLINE } from '@/components/pass-brand';

type Provider = 'apple' | 'google';

const LABEL: Record<Provider, string> = {
  apple: 'Add to Apple Wallet',
  google: 'Save to Google Wallet',
};

/** Apple Wallet only exists on Apple devices; everything else gets Google Wallet. */
export function walletProviderForDevice(userAgent: string): Provider {
  return /iPhone|iPad|iPod|Macintosh/.test(userAgent) && !/Android/.test(userAgent)
    ? 'apple'
    : 'google';
}

/**
 * Wallet-pass actions, shown ONLY for an ACTIVE ticket and ONLY for a provider the API says is
 * configured (signing credentials present). Not configured: nothing renders, so there is never
 * a broken button. A pass is a projection of this ticket (same signed QR), never a new ticket.
 * Each device sees the one wallet it can use: Apple Wallet on iOS/macOS, Google Wallet elsewhere.
 */
export function WalletPasses({
  ticketId,
  ticketStatus,
  variant = 'panel',
}: {
  ticketId: string;
  ticketStatus: string;
  /**
   * `pass`: only the outlined buttons, for the dark pass page under the paper ticket (the
   * owner's "ADD TO WALLET"). Same providers, same eligibility, same action.
   */
  variant?: 'panel' | 'pass';
}) {
  const toast = useToast();
  const eligible = ticketStatus === 'ACTIVE';

  const providers = useQuery({
    queryKey: ['wallet-providers'],
    queryFn: () => api.walletProviders(),
    enabled: eligible,
    retry: false,
    staleTime: 5 * 60_000,
  });

  const add = useMutation({
    mutationFn: async (provider: Provider) => {
      if (provider === 'google') {
        const { saveUrl } = await api.googleWalletLink(ticketId);
        window.location.assign(saveUrl);
        return;
      }
      // Safari hands a .pkpass to Wallet when it is opened as a document.
      const blob = await api.appleWalletPass(ticketId);
      window.location.assign(URL.createObjectURL(blob));
    },
    onError: (err) =>
      toast.push(
        err instanceof Error && err.message ? err.message : 'Could not create the wallet pass.',
        'error',
      ),
  });

  if (!eligible || typeof navigator === 'undefined') return null;
  const wanted = walletProviderForDevice(navigator.userAgent);
  const usable = (providers.data?.providers ?? []).filter(
    (p) => p.status === 'configured' && p.provider === wanted,
  );
  if (providers.isLoading || usable.length === 0) return null;

  if (variant === 'pass')
    return (
      <>
        {usable.map((p) => (
          <button
            key={p.provider}
            type="button"
            data-testid={`wallet-btn-${p.provider}`}
            disabled={add.isPending}
            onClick={() => add.mutate(p.provider)}
            className={PASS_OUTLINE}
          >
            <Wallet className="h-4 w-4" aria-hidden />
            {LABEL[p.provider]}
          </button>
        ))}
      </>
    );

  return (
    <section
      aria-label="Wallet passes"
      className="rounded-brand-card border border-brand-line bg-brand-surface p-4"
    >
      <h2 className="mb-1 flex items-center gap-2 font-brand-display text-brand-card text-brand-ink">
        <Wallet className="h-4 w-4" aria-hidden /> Add to your wallet
      </h2>
      <p className="mb-3 text-brand-meta text-brand-ink-2">
        A wallet pass is a shortcut to this ticket - it uses the same secure QR code.
      </p>
      <div className="flex flex-wrap gap-2">
        {usable.map((p) => (
          <button
            key={p.provider}
            data-testid={`wallet-btn-${p.provider}`}
            disabled={add.isPending}
            onClick={() => add.mutate(p.provider)}
            className={brandButtonClasses('secondary', 'md')}
          >
            <Wallet className="h-4 w-4" aria-hidden />
            {LABEL[p.provider]}
          </button>
        ))}
      </div>
    </section>
  );
}
