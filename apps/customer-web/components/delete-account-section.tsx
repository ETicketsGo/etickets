'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { BrandButton, errorMessage, api as wk } from '@eticketsgo/web-kit';
import { Dialog } from '@/components/ui';
import { ACCOUNT_PANEL, BrandTextareaField, BrandTextField, PANEL_TITLE } from './account-brand';
import { useSignOut } from '@/lib/use-shell-auth';

/**
 * "Delete your account" on the signed-in account page. Always shown to a signed-in person:
 * deleting an account is a right, not a feature behind a switch. The optional "why are you
 * leaving?" questions appear only while the platform has them switched on
 * (GET /feedback/exit-options), and only then; if that check is off, slow or fails, the
 * dialog simply has no questions. The public /delete-account page remains the way to ask
 * without signing in.
 *
 * The reason and comment are optional and never block deletion: with nothing chosen the
 * request carries no reason and the API deletes the account the same way (one server rule,
 * the same DELETE /users/me the Android app calls). A sole organization owner is refused by
 * the API (409), and its message is shown here as it comes.
 */
export function DeleteAccountSection() {
  const t = useTranslations('storefront.profile');
  const signOut = useSignOut();
  const options = useQuery({
    queryKey: ['exit-options'],
    queryFn: () => wk.retention.exitOptions(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [comment, setComment] = useState('');
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const word = t('deleteConfirmWord');
  // Questions only while switched on. Deletion itself never waits for, or depends on, this.
  const askWhy = options.data?.enabled === true;

  const remove = useMutation({
    mutationFn: () =>
      wk.users.deleteAccount({
        ...(askWhy && reason ? { reason } : {}),
        ...(askWhy && comment.trim() ? { comment: comment.trim() } : {}),
      }),
    onSuccess: () => {
      setOpen(false);
      signOut();
    },
    onError: (e) => setError(errorMessage(e) || t('deleteFailed')),
  });

  const close = () => {
    if (remove.isPending) return;
    setOpen(false);
    setError(null);
  };
  const facts = [
    'deleteFactSignedOut',
    'deleteFactTickets',
    'deleteFactData',
    'deleteFactRecords',
    'deleteFactNotifications',
  ] as const;

  return (
    <section className={`${ACCOUNT_PANEL} space-y-3 p-5 sm:p-6`} data-testid="delete-account">
      <h2 className={PANEL_TITLE}>{t('deleteHeading')}</h2>
      <p className="text-brand-ui text-brand-ink-2">{t('deleteLead')}</p>
      <BrandButton
        variant="secondary"
        data-testid="delete-account-open"
        onClick={() => {
          setReason('');
          setComment('');
          setTyped('');
          setError(null);
          setOpen(true);
        }}
      >
        {t('deleteOpen')}
      </BrandButton>

      <Dialog
        open={open}
        onClose={close}
        title={t('deleteTitle')}
        footer={
          <>
            <BrandButton variant="secondary" onClick={close} disabled={remove.isPending}>
              {t('deleteCancel')}
            </BrandButton>
            <BrandButton
              data-testid="delete-account-confirm"
              aria-busy={remove.isPending || undefined}
              disabled={remove.isPending || typed.trim() !== word}
              onClick={() => {
                setError(null);
                remove.mutate();
              }}
            >
              {t('deleteSubmit')}
            </BrandButton>
          </>
        }
      >
        <div className="space-y-4">
          <div>
            <p className="text-brand-ui font-medium text-brand-ink">{t('deleteFactsHeading')}</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-brand-ui text-brand-ink-2">
              {facts.map((k) => (
                <li key={k}>{t(k)}</li>
              ))}
            </ul>
          </div>
          {askWhy ? (
            <>
              <fieldset className="space-y-2">
                <legend className="text-brand-ui font-medium text-brand-ink">
                  {t('deleteReasonLegend')}
                </legend>
                {(options.data?.accountDeletionReasons ?? []).map((code) => (
                  <label
                    key={code}
                    className="flex items-center gap-2.5 text-brand-ui text-brand-ink"
                  >
                    <input
                      type="radio"
                      name="delete-reason"
                      value={code}
                      checked={reason === code}
                      onChange={() => setReason(code)}
                    />
                    <span>{t.has(`deleteReason.${code}`) ? t(`deleteReason.${code}`) : code}</span>
                  </label>
                ))}
              </fieldset>
              <BrandTextareaField
                id="delete-comment"
                label={t('deleteCommentLabel')}
                hint={t('deleteCommentHint')}
                rows={3}
                maxLength={1000}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
              />
            </>
          ) : null}
          <BrandTextField
            id="delete-confirm"
            label={t('deleteConfirmLabel', { word })}
            value={typed}
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value)}
          />
          {error ? (
            <p role="alert" className="text-brand-meta font-medium text-brand-critical">
              {error}
            </p>
          ) : null}
        </div>
      </Dialog>
    </section>
  );
}
