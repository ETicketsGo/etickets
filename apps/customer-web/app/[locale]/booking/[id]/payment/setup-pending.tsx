'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

/*
  ── "STILL CONFIRMING THE PAYMENT SET-UP" ──────────────────────────────────────────────────

  The API answers 503 PAYMENT_SETUP_UNCONFIRMED when it asked the payment provider to open a
  payment for this booking and did not get a clear answer (a timeout, a lost response). Until
  the provider's answer is known the API opens nothing new for the booking, so pressing Pay
  again cannot start a second payment - but a buyer hammering the button learns nothing either.

  So the screen treats it as STATE, not failure:
  - never "Payment failed": nothing failed, and nothing was declined;
  - never "you have not been charged": the screen cannot know that. What it does know is that
    no payment window was opened by this attempt, so no new payment was started from it;
  - Pay rests for RETRY_AFTER_SECONDS with a visible countdown, then the buyer may press it
    again. The server's answer is the same however often it is asked.
*/
export const RETRY_AFTER_SECONDS = 20;

export function isSetupUnconfirmed(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'PAYMENT_SETUP_UNCONFIRMED';
}

export function useSetupPending(now: () => number = Date.now) {
  const [until, setUntil] = useState<number | null>(null);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (until === null) return;
    const tick = () => {
      const s = Math.max(0, Math.ceil((until - now()) / 1000));
      setLeft(s);
      if (s === 0) setUntil(null);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [until, now]);
  const start = useCallback(() => setUntil(now() + RETRY_AFTER_SECONDS * 1000), [now]);
  const clear = useCallback(() => {
    setUntil(null);
    setLeft(0);
  }, []);
  // `shown` outlives the countdown: the explanation stays until the next attempt replaces it.
  const [shown, setShown] = useState(false);
  return {
    /** Pay is resting: a press now would only be told the same thing. */
    resting: until !== null && left > 0,
    secondsLeft: left,
    shown,
    begin: () => {
      setShown(true);
      start();
    },
    end: () => {
      setShown(false);
      clear();
    },
  };
}

export function SetupPendingNotice() {
  const k = useTranslations('storefront.checkout');
  return (
    <div
      id="setup-pending-notice"
      data-testid="setup-pending-notice"
      role="status"
      aria-live="polite"
      className="mt-5 space-y-1 rounded-brand-control bg-brand-info-tint p-4"
    >
      <p className="text-brand-ui font-semibold text-brand-ink">{k('setupUnconfirmedTitle')}</p>
      <p className="text-brand-ui text-brand-ink-2">{k('setupUnconfirmed')}</p>
    </div>
  );
}
