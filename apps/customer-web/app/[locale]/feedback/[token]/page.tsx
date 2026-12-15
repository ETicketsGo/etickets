'use client';

import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CheckCircle2, LinkIcon } from 'lucide-react';
import { RatingStars, brandButtonClasses } from '@eticketsgo/web-kit';
import { api, ApiRequestError, type EventFeedbackLinkPreview } from '@/lib/api';
import { Link } from '@/i18n/navigation';
import { FollowButton } from '@/components/follow-button';
import {
  BRAND_ALERT,
  BRAND_LEAD,
  BRAND_NOTE,
  BRAND_PAGE_TITLE,
  BrandActionButton,
  BrandCenteredPage,
  BrandFormPanel,
  BrandSkeleton,
  BrandTextarea,
} from '@/components/brand-forms';

/**
 * The page behind the 1-5 links in a "How was it?" email.
 *
 * ── OPENING IT RECORDS NOTHING ─────────────────────────────────────────────────────
 * Mail scanners open every link in a message. So the rating in the link only PRESELECTS the
 * stars; the person presses Send to record it. The same reason the unsubscribe page has a
 * button.
 *
 * ── NO SIGN-IN ─────────────────────────────────────────────────────────────────────
 * The link is signed for one person and one event, works once, and expires. The rating is
 * saved as that person's review, so it shows on the event page with their name - the page
 * says so before they send it.
 *
 * ── AFTER SENDING ──────────────────────────────────────────────────────────────────
 * One offer: follow the organizer. Following needs an account, so a signed-out person is
 * sent to sign in first (the follow button does that), and following never turns on email.
 */
export default function EventFeedbackPage() {
  const t = useTranslations('storefront.eventFeedback');
  const { token } = useParams<{ token: string }>();
  const search = useSearchParams();
  const [rating, setRating] = useState(() => preselected(search.get('rating')));
  const [comment, setComment] = useState('');
  const [missingRating, setMissingRating] = useState(false);

  const preview = useQuery({
    queryKey: ['event-feedback', token],
    queryFn: () => api.eventFeedbackPreview(token),
    retry: false,
  });
  const submit = useMutation({
    mutationFn: () =>
      api.eventFeedbackSubmit(token, {
        rating,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      }),
  });

  if (preview.isLoading) {
    return (
      <BrandCenteredPage>
        <BrandSkeleton className="h-72 w-full" />
      </BrandCenteredPage>
    );
  }

  if (preview.isError || !preview.data) {
    return <InvalidLink />;
  }

  const data = preview.data;
  const event = data.event.title;
  const organizer = data.organization.name;
  // Somebody else (or another tab) used the link between opening and sending.
  const usedMeanwhile = submit.error instanceof ApiRequestError && submit.error.status === 409;

  if (submit.isSuccess) {
    return (
      <BrandCenteredPage>
        <BrandFormPanel className="space-y-4 text-center">
          <CheckCircle2 className="mx-auto h-10 w-10 text-brand-positive" aria-hidden />
          <h1 className={BRAND_PAGE_TITLE} data-testid="event-feedback-done">
            {t('doneTitle')}
          </h1>
          <p className={BRAND_LEAD}>{t('doneLead', { event, rating: submit.data.rating })}</p>
          <FollowOffer data={data} />
        </BrandFormPanel>
      </BrandCenteredPage>
    );
  }

  if (data.answered || usedMeanwhile) {
    return (
      <BrandCenteredPage>
        <BrandFormPanel className="space-y-4 text-center">
          <h1 className={BRAND_PAGE_TITLE} data-testid="event-feedback-answered">
            {t('alreadyTitle')}
          </h1>
          <p className={BRAND_LEAD}>{t('alreadyLead', { event })}</p>
          <FollowOffer data={data} />
        </BrandFormPanel>
      </BrandCenteredPage>
    );
  }

  const send = () => {
    if (rating < 1) {
      setMissingRating(true);
      return;
    }
    setMissingRating(false);
    submit.mutate();
  };

  return (
    <BrandCenteredPage>
      <BrandFormPanel className="space-y-5">
        <div>
          <h1 className={BRAND_PAGE_TITLE}>{t('title', { event })}</h1>
          <p className={`mt-2 ${BRAND_LEAD}`}>{t('lead', { organizer })}</p>
        </div>
        <div>
          <p className="text-brand-ui font-semibold text-brand-ink">{t('ratingLabel')}</p>
          <div className="mt-2" data-testid="event-feedback-stars">
            <RatingStars
              value={rating}
              onChange={(v) => {
                setRating(v);
                setMissingRating(false);
              }}
              size="lg"
              brand
              label={t('ratingLabel')}
              starLabel={(n) => t('ratingOption', { rating: n })}
            />
          </div>
          <p className={`mt-1 ${BRAND_NOTE}`}>{t('scaleHint')}</p>
          {missingRating && (
            <p className={`mt-1 ${BRAND_ALERT}`} role="alert">
              {t('chooseRating')}
            </p>
          )}
        </div>
        <BrandTextarea
          id="event-feedback-comment"
          label={t('commentLabel')}
          // Only an account holder's answer is published under their name; a guest's never is.
          hint={t(data.publicReview === false ? 'commentHintPrivate' : 'commentHint')}
          rows={4}
          maxLength={1000}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
        />
        {submit.isError && !usedMeanwhile && (
          <p className={BRAND_ALERT} role="alert">
            {t('error')}
          </p>
        )}
        <BrandActionButton
          size="lg"
          className="w-full"
          loading={submit.isPending}
          onClick={send}
          data-testid="event-feedback-send"
        >
          {t('submit')}
        </BrandActionButton>
      </BrandFormPanel>
    </BrandCenteredPage>
  );
}

/** "Want to hear when <organizer> has a new event?" plus the real follow button. */
function FollowOffer({ data }: { data: EventFeedbackLinkPreview }) {
  const t = useTranslations('storefront.eventFeedback');
  return (
    <div className="space-y-3 border-t border-brand-line pt-4" data-testid="event-feedback-follow">
      <p className={BRAND_LEAD}>{t('followLead', { organizer: data.organization.name })}</p>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <FollowButton
          organizationId={data.organization.id}
          organizationName={data.organization.name}
          source="EVENT_PAGE"
          size="lg"
        />
        <Link href="/events" className={brandButtonClasses('secondary', 'lg')}>
          {t('seeEvents')}
        </Link>
      </div>
    </div>
  );
}

function InvalidLink() {
  const t = useTranslations('storefront.eventFeedback');
  return (
    <BrandCenteredPage>
      <BrandFormPanel className="space-y-4 text-center">
        <LinkIcon className="mx-auto h-8 w-8 text-brand-ink-2" aria-hidden />
        <h1 className={BRAND_PAGE_TITLE} data-testid="event-feedback-invalid">
          {t('invalidTitle')}
        </h1>
        <p className={BRAND_LEAD}>{t('invalidLead')}</p>
        <div>
          <Link href="/account/bookings" className={brandButtonClasses('secondary', 'lg')}>
            {t('openBookings')}
          </Link>
        </div>
      </BrandFormPanel>
    </BrandCenteredPage>
  );
}

/** `?rating=4` from the email link, only when it is a whole number from 1 to 5. */
function preselected(raw: string | null): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 0;
}
