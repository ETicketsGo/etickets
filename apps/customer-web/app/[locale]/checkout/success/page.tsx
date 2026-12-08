'use client';

import { useSearchParams } from 'next/navigation';
import { useRouter } from '@/i18n/navigation';
import { Suspense, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, Smartphone } from 'lucide-react';
import { brandButtonClasses } from '@eticketsgo/web-kit';
import { Link } from '@/i18n/navigation';
import {
  BRAND_LEAD,
  BRAND_PAGE_TITLE,
  BrandCenteredPage,
  BrandFormPanel,
  BrandSkeleton,
} from '@/components/brand-forms';
import { appReturnUrl } from '@/lib/app-return';

/**
 * Stripe returns the buyer here after a hosted Checkout session. The URL carries
 * `?booking=<id>` (from the success_url) — we use it ONLY to route the buyer to
 * the confirmation page, which polls the backend for the real booking status.
 * The session_id / return itself is NEVER treated as proof of payment; the
 * booking is confirmed only by the signed Stripe webhook.
 */
function CheckoutSuccess() {
  const r = useTranslations('storefront.checkoutReturn');
  const router = useRouter();
  const params = useSearchParams();
  const bookingId = params.get('booking');
  /*
    A checkout opened from the native app goes back to the app, which asks the server. Worked
    out in the browser (it depends on the browser's platform), so the server render and the
    first client render agree.
  */
  const [appUrl, setAppUrl] = useState<string | null>(null);

  useEffect(() => {
    const toApp = appReturnUrl(params, 'return');
    setAppUrl(toApp);
    if (toApp) {
      window.location.replace(toApp);
    } else if (bookingId) {
      // Replace so the browser Back button doesn't return to the Stripe redirect.
      router.replace(`/booking/${bookingId}/confirmation`);
    }
  }, [params, bookingId, router]);

  if (appUrl) {
    /*
      The app is waiting for this booking. This browser has no session for it, so the website's
      confirmation page would only say the booking is not open here. If the browser did not
      hand over by itself, the button does (a tap always may); if the app is not on this
      phone, the note says where the booking is.
    */
    return (
      <BrandCenteredPage>
        <BrandFormPanel className="space-y-4 text-center">
          <div className="flex justify-center" aria-hidden>
            <Smartphone className="h-8 w-8 text-brand-ink-3" />
          </div>
          <h1 className={BRAND_PAGE_TITLE}>{r('appReturnTitle')}</h1>
          <p className={BRAND_LEAD} aria-live="polite">
            {r('appReturnBody')}
          </p>
          <a href={appUrl} className={`${brandButtonClasses('primary', 'lg')} w-full`}>
            {r('openApp')}
          </a>
          <p className="text-brand-ui text-brand-ink-3">{r('appNotOpening')}</p>
        </BrandFormPanel>
      </BrandCenteredPage>
    );
  }

  if (!bookingId) {
    return (
      <BrandCenteredPage>
        <BrandFormPanel className="space-y-4 text-center">
          <h1 className={BRAND_PAGE_TITLE}>{r('thanksTitle')}</h1>
          <p className={BRAND_LEAD}>{r('thanksBody')}</p>
          {/* The bookings list, which is what the button says. It used to open the tickets page. */}
          <Link
            href="/account/bookings"
            className={`${brandButtonClasses('primary', 'lg')} w-full`}
          >
            {r('goToBookings')}
          </Link>
        </BrandFormPanel>
      </BrandCenteredPage>
    );
  }

  return (
    <BrandCenteredPage>
      <BrandFormPanel className="space-y-4 text-center">
        <div className="flex justify-center" aria-hidden>
          <Loader2 className="h-8 w-8 text-brand-ink-3 motion-safe:animate-spin" />
        </div>
        <h1 className={BRAND_PAGE_TITLE}>{r('paymentReceived')}</h1>
        <p className={BRAND_LEAD} aria-live="polite">
          {r('finalizing')}
        </p>
        <Link
          href={`/booking/${bookingId}/confirmation`}
          className={`${brandButtonClasses('secondary', 'lg')} w-full`}
        >
          {r('viewConfirmationNow')}
        </Link>
      </BrandFormPanel>
    </BrandCenteredPage>
  );
}

export default function CheckoutSuccessPage() {
  return (
    <Suspense
      fallback={
        <BrandCenteredPage>
          <BrandSkeleton className="h-48 w-full" />
        </BrandCenteredPage>
      }
    >
      <CheckoutSuccess />
    </Suspense>
  );
}
