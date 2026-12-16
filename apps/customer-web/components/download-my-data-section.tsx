'use client';

import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { BrandButton, errorMessage, api as wk } from '@eticketsgo/web-kit';
import { ACCOUNT_PANEL, PANEL_TITLE } from './account-brand';

/**
 * "Download your data" on the signed-in account page (right of access, DPDP / GDPR-style).
 *
 * One button: the API builds the file for the signed-in account only, and the browser saves it.
 * The API allows three files an hour per account; its "try again later" message is shown as it
 * comes. The Android app links here (`#your-data`) rather than saving a file itself.
 */
export function DownloadMyDataSection() {
  const t = useTranslations('storefront.profile');
  const download = useMutation({ mutationFn: () => wk.users.downloadMyData() });

  return (
    <section
      id="your-data"
      className={`${ACCOUNT_PANEL} scroll-mt-24 space-y-3 p-5 sm:p-6`}
      data-testid="download-my-data"
    >
      <h2 className={PANEL_TITLE}>{t('dataHeading')}</h2>
      <p className="text-brand-ui text-brand-ink-2">{t('dataLead')}</p>
      <BrandButton
        variant="secondary"
        data-testid="download-my-data-button"
        aria-busy={download.isPending || undefined}
        disabled={download.isPending}
        onClick={() => download.mutate()}
      >
        {download.isPending ? t('dataDownloading') : t('dataDownload')}
      </BrandButton>
      {download.isSuccess ? (
        <p role="status" className="text-brand-meta text-brand-ink-2">
          {t('dataDone')}
        </p>
      ) : null}
      {download.isError ? (
        <p role="alert" className="text-brand-meta font-medium text-brand-critical">
          {errorMessage(download.error) || t('dataFailed')}
        </p>
      ) : null}
    </section>
  );
}
