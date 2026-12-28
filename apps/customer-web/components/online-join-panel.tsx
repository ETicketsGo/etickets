'use client';

import { useTranslations } from 'next-intl';
import { ExternalLink } from 'lucide-react';
import { brandButtonClasses } from '@eticketsgo/web-kit';
import type { OnlineJoinAccess } from '@eticketsgo/shared-types';
import { BRAND_EYEBROW, BRAND_PANEL } from './booking-brand';

/**
 * "Join online": an online or hybrid event's join link, on the holder's own booking.
 *
 * The API sends `onlineAccess` only to a reader who holds the booking and is still entitled
 * (confirmed, or partly refunded with a ticket left), so this draws whatever it is given and
 * nothing when it is null. The link opens in a new tab with no referrer and no opener: the
 * meeting site does not need to learn which booking page sent the person.
 */
export function OnlineJoinPanel({ access }: { access?: OnlineJoinAccess | null }) {
  const t = useTranslations('storefront.onlineJoin');
  // The server only stores https links; checked again here so nothing else is ever rendered.
  if (!access?.joinUrl || !/^https:\/\//i.test(access.joinUrl)) return null;
  return (
    <section
      aria-labelledby="online-join-heading"
      className={`${BRAND_PANEL} space-y-3 p-4 sm:p-6`}
      data-testid="online-join"
    >
      <h2 id="online-join-heading" className={BRAND_EYEBROW}>
        {t('heading')}
      </h2>
      <p className="text-brand-ui text-brand-ink-2">{t('lead')}</p>
      <a
        href={access.joinUrl}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        className={`${brandButtonClasses('primary', 'lg')} w-full sm:w-auto`}
        data-testid="online-join-link"
      >
        <ExternalLink className="h-4 w-4" aria-hidden /> {t('join')}
      </a>
      <p className="break-all text-brand-meta text-brand-ink-3">{access.joinUrl}</p>
      {access.instructions ? (
        <div className="space-y-1">
          <h3 className="text-brand-ui font-semibold text-brand-ink">{t('instructions')}</h3>
          <p className="whitespace-pre-line text-brand-ui text-brand-ink-2">
            {access.instructions}
          </p>
        </div>
      ) : null}
      <p className="text-brand-meta text-brand-ink-3">{t('private')}</p>
    </section>
  );
}
