'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'next/navigation';
import { Link, useRouter } from '@/i18n/navigation';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Images, MapPin, Share2 } from 'lucide-react';
import { ImageLightbox } from '@/components/image-lightbox';
import { heroState } from '@/lib/event-hero';
import { eventIsSoldOut, showIsSoldOut } from '@/lib/event-availability';
import { BOOK_LINK_ID, CONTINUE_ANCHOR_ID, StickyContinue } from '@/components/sticky-continue';
import {
  BRAND_FOCUS,
  BUSINESS_DETAILS,
  BrandButton,
  BrandStatusPill,
  RatingStars,
  apiAssetUrl,
  brandButtonClasses,
  eventImageSource,
  publishedDetail,
  sessionOnSale,
  sessionRunningOnSale,
  showDurationMinutes,
  useToast,
  errorMessage,
  venueAddressLine,
  venueMapQuery,
  allInFeesMinor,
  cardPriceFromTicket,
  headlinePriceMinor,
  isAllInDisplay,
  preQuoteTotalMinor,
  ticketIncludesFees,
} from '@eticketsgo/web-kit';
import { api, ApiRequestError } from '@/lib/api';
import { useFormat } from '@/lib/format';
import { pushRecent } from '@/lib/recent';
import { eventZone, sessionZone } from '@/lib/event-when';
import { BrandEmpty } from '@/components/storefront-brand';
import {
  BrandLoadError,
  BrandSkeleton,
  BrandStatePage,
  BrandTextarea,
} from '@/components/brand-forms';
import { BrandEventCard } from '@/components/brand-event-card';
import { ContentLabelBadge } from '@/components/content-label-badge';
import { PriceBreakdown } from '@/components/price-breakdown';
import { nextStepAfterBooking } from '@/lib/after-booking';
import { GuestBuyerFields, useGuestBuyer } from '@/components/guest-buyer';
import { startGuestBooking } from '@/lib/guest-session';
import { useLocale, useTranslations } from 'next-intl';
import {
  BuyerRegionField,
  Wordmark,
  formatFor,
  whenAlreadyFailed,
  moneyFractionDigits,
  useAuthUser,
  useIsAuthenticated,
} from '@eticketsgo/web-kit';
import { currentPageUrl } from '@/lib/site-url';
import { useReaderZone } from '@/lib/reader-zone';
import {
  addOnsQuery,
  bundlesQuery,
  eventQuery,
  recommendationsQuery,
  reviewsQuery,
  upcomingAlternativesQuery,
} from '@/lib/storefront-queries';
import {
  ArrivalFacts,
  ArtistsCard,
  EventFacts,
  OrganizerCard,
  TermsAgreeNote,
  TermsRow,
  useDurationText,
  useTermsDialog,
} from '@/components/event-details';
import {
  SeatPriceList,
  TicketTypeChooser,
  selectedTicketId,
  type ChooserTicket,
} from '@/components/event-reservation';
import { arrivalFacts, isEveningShow, longVenueDate } from '@/lib/event-editorial';
import {
  BRAND_EYEBROW,
  BRAND_LINK,
  QuantityStepper,
  AvailabilityBadgePill,
  TicketAvailability,
  useVenueWhen,
} from '@/components/booking-brand';
import { useEventPlace } from '@/lib/event-place';
import { eventKind } from '@/lib/event-kind';
import { cityPagePath } from '@/lib/city-pages';

export function EventDetailPage() {
  // `tx` is the shared vocabulary (Free, Sold out); `sf` is storefront copy.
  const tx = useTranslations('common');
  const place = useEventPlace();
  const sf = useTranslations('storefront');
  const b = useTranslations('storefront.booking');
  const { money, dateOnly } = useFormat();
  // The venue's clock, in parts, for the hero, the booking panel and the date chips.
  const venueWhen = useVenueWhen();
  // The reader's zone as the server rendered it, so the page hydrates (`lib/reader-zone.tsx`).
  const readerZone = useReaderZone();
  // The written-out date ("Thursday 5 November") in the storefront's English, never the browser's.
  const locale = formatFor(useLocale()).locale ?? 'en-IN';
  const durationText = useDurationText();
  const { slug } = useParams<{ slug: string }>();
  const router = useRouter();
  const {
    data: event,
    isLoading,
    isError,
    error: eventError,
    refetch,
  } = useQuery(eventQuery(slug));

  const [sessionId, setSessionId] = useState<string | null>(null);
  /* Which of the event's images the hero shows. The cover (0) until the buyer picks another. */
  const [activeImage, setActiveImage] = useState(0);
  /* Which image is open full screen, or null. */
  const [lightbox, setLightbox] = useState<number | null>(null);
  /* Images that failed to load, by their full-size URL. See `lib/event-hero.ts`. */
  const [failedImages, setFailedImages] = useState<string[]>([]);
  const markImageFailed = (full: string) =>
    setFailedImages((failed) => (failed.includes(full) ? failed : [...failed, full]));
  /*
    Optional, only rendered for Indian venues, and PREFILLED from the last answer.

    It used to start empty every time, so a returning customer was asked the same optional
    question on every purchase — a form that is not paying attention. `lastBuyerRegion` comes
    back with the profile; `touched` stops a late-arriving profile overwriting a choice the
    customer has already made on this screen. See BuyerRegionField.
  */
  const { user } = useAuthUser();
  const [buyerRegion, setBuyerRegion] = useState('');
  const [regionTouched, setRegionTouched] = useState(false);
  useEffect(() => {
    if (!regionTouched && !buyerRegion && user?.lastBuyerRegion) {
      setBuyerRegion(user.lastBuyerRegion);
    }
  }, [user?.lastBuyerRegion, regionTouched, buyerRegion]);
  const [qty, setQty] = useState<Record<string, number>>({});
  /* Which ticket the reservation card's guest stepper counts; see components/event-reservation. */
  const [chosenTicket, setChosenTicket] = useState<string | null>(null);
  /*
    Buying without an account.

    `asGuest` is false for a signed-in customer, so nothing below changes for them. For
    everybody else it is what replaces the old silent redirect to /login.
  */
  const guest = useGuestBuyer(user);
  const [error, setError] = useState<string | null>(null);
  /*
    Which button was pressed, read by the mutation. Kept out of the request body until
    then so a stale value can never turn an online purchase into a reservation.
  */
  const [payWithCash, setPayWithCash] = useState(false);
  const [shared, setShared] = useState(false);
  // Before the early returns below, as a hook must be; it renders nothing until the event loads.
  const terms = useTermsDialog(event);

  // Reviews
  const qc = useQueryClient();
  const toast = useToast();
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  /*
    Signed in or not, read the hydration-safe way: false while the server renders and while React
    hydrates that HTML, the token's answer from then on. Read straight from storage during render,
    it was false on the server and true in the browser's first render, so a signed-in visitor's
    event page failed to hydrate (React #418) and was drawn a second time on the client - the
    sticky Book bar vanished and came back - once the page arrived from the server with its event.
  */
  const authed = useIsAuthenticated();

  const reviews = useQuery({ ...reviewsQuery(event?.id), enabled: !!event });
  const mine = useQuery({
    queryKey: ['my-review', event?.id],
    queryFn: () => api.myReview(event!.id),
    enabled: !!event && authed,
  });

  // "You might also like" — read-only recommendations seeded by this event.
  // On an ended event's page, upcoming events to go to instead take that section's place.
  const recommendations = useQuery({
    ...recommendationsQuery(event?.id),
    enabled: !!event && !event.ended,
  });
  const alternatives = useQuery({
    ...upcomingAlternativesQuery(event?.id),
    enabled: !!event && !!event.ended,
  });
  useEffect(() => {
    if (mine.data) {
      setRating(mine.data.rating);
      setComment(mine.data.comment ?? '');
    }
  }, [mine.data]);

  const submitReview = useMutation({
    mutationFn: () =>
      api.createReview({ eventId: event!.id, rating, comment: comment || undefined }),
    onSuccess: () => {
      toast.push(sf('event.reviewThanks'), 'success');
      qc.invalidateQueries({ queryKey: ['reviews', event?.id] });
      qc.invalidateQueries({ queryKey: ['my-review', event?.id] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  /*
    The chosen session, or else the first one still to come.

    This fell back to `sessions[0]` while the API sent every session the event ever had, so on
    QA the page opened on a date already past, priced it, and let the buyer press "Continue to
    payment" into a 409. The API now sends only dates that are still on; this also skips any
    that have started since, for a page left open or served from cache.
  */
  const session = useMemo(
    () =>
      event?.sessions.find((s) => s.id === sessionId) ??
      event?.sessions.find((s) => sessionOnSale(s)),
    [event, sessionId],
  );
  /*
    Whichever way a session came to be selected, one whose sales have closed is not for sale.
    That is its start, unless the event keeps selling while it runs: then the API's
    `salesCloseAt` says until when, and a running session stays on offer ("on now").
  */
  const salesClosed = session ? !sessionOnSale(session) : false;
  const sessionOnNow = session ? sessionRunningOnSale(session) : false;
  const zoneTicketTypes = (session?.ticketTypes ?? []).filter(
    (ticketType) => ticketType.inventoryKind === 'ZONE',
  );
  const hasReservedTickets = (session?.ticketTypes ?? []).some(
    (ticketType) => ticketType.inventoryKind !== 'ZONE',
  );

  // Experience Commerce (v1.3): add-ons + bundles for this event.
  const [addOnQty, setAddOnQty] = useState<Record<string, number>>({});
  const [bundleQty, setBundleQty] = useState<Record<string, number>>({});
  const addOnsQ = useQuery({ ...addOnsQuery(event?.id), enabled: !!event && !event.ended });
  const bundlesQ = useQuery({ ...bundlesQuery(event?.id), enabled: !!event && !event.ended });
  /*
    Stable identities, so the memos below them are worth having.

    `addOnsQ.data ?? []` produces a fresh array on every render, which propagated into the
    quote's dependencies and made them recompute each time. React Query hashes its key
    structurally so this never became a refetch loop — but a memo whose dependencies always
    change is a memo that does nothing, and the next person to add a real identity-sensitive
    dependency here would get the loop for free.
  */
  const addOns = useMemo(() => addOnsQ.data ?? [], [addOnsQ.data]);
  const bundles = useMemo(() => bundlesQ.data ?? [], [bundlesQ.data]);

  const ticketSubtotal = useMemo(() => {
    if (!session) return 0;
    return session.ticketTypes.reduce((sum, t) => sum + (qty[t.id] ?? 0) * t.priceMinor, 0);
  }, [session, qty]);
  const addOnSubtotal = addOns.reduce((s, a) => s + (addOnQty[a.id] ?? 0) * a.priceMinor, 0);
  const bundleSubtotal = bundles.reduce((s, b) => s + (bundleQty[b.id] ?? 0) * b.priceFromMinor, 0);
  const subtotal = ticketSubtotal + addOnSubtotal + bundleSubtotal;
  /*
    Paid tickets the organizer cannot be paid for yet (US organizer finishing Stripe setup).
    The payment step would refuse them after seats were reserved; say so here instead.
  */
  const paidNotOnSale = !!event && !event.isFree && event.paidSalesReady === false;
  const blockedByPayments = paidNotOnSale && subtotal > 0;

  const totalQty =
    Object.values(qty).reduce((a, b) => a + b, 0) +
    Object.values(addOnQty).reduce((a, b) => a + b, 0) +
    Object.values(bundleQty).reduce((a, b) => a + b, 0);

  /*
    The real price of this cart, from the server.

    This card used to show the ticket subtotal and the line "Transparent fees shown on the
    next step" — an apology for advertising a number that is not what the buyer pays. On QA
    the gap was ₹998 shown against ₹1,033.26 charged: a booking fee and a payment fee that
    only appeared after they had committed.

    Quoted rather than computed here. Fee tiers and tax are per-order and live on the
    server; a second implementation on the client would be right until the day it was not,
    and the customer would be the one to find out. `/bookings/quote` prices the cart with
    the same code the booking uses, holds nothing and redeems nothing.
  */
  const quoteItems = useMemo(
    () =>
      (session?.ticketTypes ?? [])
        .filter((t) => (qty[t.id] ?? 0) > 0)
        .map((t) => ({ ticketTypeId: t.id, quantity: qty[t.id] })),
    [session, qty],
  );
  const quoteAddOns = useMemo(
    () =>
      addOns
        .filter((a) => (addOnQty[a.id] ?? 0) > 0)
        .map((a) => ({ addOnId: a.id, quantity: addOnQty[a.id] })),
    [addOns, addOnQty],
  );
  const quoteBundles = useMemo(
    () =>
      bundles
        .filter((b) => (bundleQty[b.id] ?? 0) > 0)
        .map((b) => ({ bundleId: b.id, quantity: bundleQty[b.id] })),
    [bundles, bundleQty],
  );
  const quoteQ = useQuery({
    // buyerRegion is part of the key: it can change the tax SPLIT on the fee, so a quote
    // taken before the buyer chose their state is a different quote.
    queryKey: ['quote', session?.id, quoteItems, quoteAddOns, quoteBundles, buyerRegion],
    queryFn: () =>
      api.quoteBooking({
        eventSessionId: session!.id,
        items: quoteItems,
        ...(quoteAddOns.length ? { addOns: quoteAddOns } : {}),
        ...(quoteBundles.length ? { bundles: quoteBundles } : {}),
        ...(buyerRegion ? { buyerRegion } : {}),
      }),
    // A free event has no fees to quote, and a seated one is priced on the seat map.
    enabled:
      Boolean(session) &&
      !salesClosed &&
      (!session?.seatBased ||
        quoteItems.every((item) =>
          zoneTicketTypes.some((ticketType) => ticketType.id === item.ticketTypeId),
        )) &&
      !event?.isFree &&
      quoteItems.length + quoteAddOns.length + quoteBundles.length > 0,
    // A stale price is worse than a brief spinner: this is the number they are agreeing to.
    staleTime: 0,
  });

  /*
    One decision about decimals for the whole booking card.

    The ticket rows and the breakdown under them each decided for themselves, so the card printed
    "General / Rs 120" directly above "Tickets / Rs 120.00" - one figure, twice, in two shapes. The
    same defect was reported on the confirmation screen ("subtotal 499 ... its good to show
    499.00"); this is the screen it starts on.

    Every amount the card shows goes into the decision, priced items and quoted totals alike, and
    both halves are handed the answer. `moneyFractionDigits` only has anything to decide for INR,
    where a whole-rupee price stays whole until something in the same card carries paise - which a
    percentage fee usually does.
  */
  const cardFractionDigits = useMemo(() => {
    const fees = quoteQ.data?.fees;
    return moneyFractionDigits(
      [
        ...(session?.ticketTypes ?? []).flatMap((t) =>
          typeof t.allInPriceMinor === 'number'
            ? [t.priceMinor, t.allInPriceMinor]
            : [t.priceMinor],
        ),
        ...addOns.map((a) => a.priceMinor),
        ...bundles.flatMap((b) => [b.priceFromMinor, b.savingsMinor]),
        subtotal,
        ...(fees
          ? [
              fees.subtotalMinor,
              fees.discountMinor,
              fees.bookingFeeMinor,
              fees.paymentFeeMinor,
              fees.customerFeeMinor,
              fees.feeTaxMinor,
              fees.maintenanceMinor,
              ...(fees.taxLines ?? []).map((l) => l.amountMinor),
              fees.totalMinor,
            ]
          : []),
      ],
      session?.ticketTypes[0]?.currency ?? quoteQ.data?.fees?.currency,
    );
  }, [session, addOns, bundles, subtotal, quoteQ.data]);

  // Track for "Recently viewed" and restore any saved ticket selection.
  useEffect(() => {
    if (!event) return;
    pushRecent({
      id: event.id,
      title: event.title,
      slug: event.slug,
      category: event.category,
      venue: {
        name: event.venue.name,
        city: event.venue.city,
        country: event.venue.country,
        // So the "Recently viewed" card shows the date at the venue, like every other card.
        timezone: eventZone(event) ?? null,
      },
      organizer: event.organizer.name,
      nextSessionAt: event.sessions[0]?.startsAt ?? null,
      // The price the card would show: all-in or withheld for a US event (#785), as the
      // browse card does; never a face price a US card could show.
      ...cardPriceFromTicket(event.sessions[0]?.ticketTypes[0], event.priceDisplayMode),
      currency: event.sessions[0]?.ticketTypes[0]?.currency ?? 'INR',
      priceDisplayMode: event.priceDisplayMode ?? 'itemised',
      imagePath: event.imagePath ?? null,
      imageVariants: event.imageVariants ?? null,
    });
    try {
      const saved = JSON.parse(localStorage.getItem(`etg_sel_${slug}`) ?? 'null') as {
        sessionId: string;
        qty: Record<string, number>;
      } | null;
      // Never restores a selection whose session has started since it was saved.
      if (saved && event.sessions.some((s) => s.id === saved.sessionId && sessionOnSale(s))) {
        setSessionId(saved.sessionId);
        setQty(saved.qty);
      }
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event]);

  // Auto-save the current selection so returning restores it.
  useEffect(() => {
    if (!session) return;
    try {
      localStorage.setItem(`etg_sel_${slug}`, JSON.stringify({ sessionId: session.id, qty }));
    } catch {
      /* ignore */
    }
  }, [session, qty, slug]);

  const book = useMutation({
    mutationFn: async () => {
      if (!session || salesClosed) throw new Error('No session selected');
      const order = {
        eventSessionId: session.id,
        // Only sent when the buyer chose it. The server refuses CASH unless the organizer
        // enabled it, so this is a request rather than a decision.
        ...(payWithCash ? { paymentMethod: 'CASH' as const } : {}),
        items: session.ticketTypes
          .filter((t) => (qty[t.id] ?? 0) > 0)
          .map((t) => ({ ticketTypeId: t.id, quantity: qty[t.id] })),
        addOns: addOns
          .filter((a) => (addOnQty[a.id] ?? 0) > 0)
          .map((a) => ({ addOnId: a.id, quantity: addOnQty[a.id] })),
        bundles: bundles
          .filter((b) => (bundleQty[b.id] ?? 0) > 0)
          .map((b) => ({ bundleId: b.id, quantity: bundleQty[b.id] })),
        ...(buyerRegion ? { buyerRegion } : {}), // The fee schedule this quote used: a schedule published since is refused, not charged.
        ...(quoteQ.data?.feeScheduleVersion
          ? { feeScheduleVersion: quoteQ.data.feeScheduleVersion }
          : {}),
      };
      /*
        A guest buys through the guest route, with the name and email they just typed.

        `startBooking` has already validated them, so this cannot be the first place the
        buyer learns the form was incomplete -- and it re-reads the same values rather than
        trusting a copy, so what is sent is what is on screen.
      */
      if (guest.asGuest) {
        const buyer = guest.validate();
        if (!buyer) throw new Error('details');
        return startGuestBooking(
          {
            ...order,
            buyerName: buyer.name,
            buyerEmail: buyer.email,
            buyerPhone: buyer.phone,
          },
          guest.choices(),
        );
      }
      const me = await api.me();
      /*
        A signed-in account with no email address (a phone sign-in) buys with the name and
        email it just gave. The name is saved to the profile, as the profile page would; the
        email is used for these tickets and this receipt only - it is not written to the account
        as if it had been verified. The server refuses a placeholder address either way.
      */
      if (guest.needsContact || !me.email || !me.fullName?.trim()) {
        const buyer = guest.validate();
        if (!buyer) throw new Error('details');
        if (!me.fullName?.trim()) await api.updateProfile(buyer.name).catch(() => undefined);
        return api.createBooking({ ...order, buyerName: buyer.name, buyerEmail: buyer.email });
      }
      return api.createBooking({ ...order, buyerName: me.fullName, buyerEmail: me.email });
    },
    onSuccess: (booking) => router.push(nextStepAfterBooking(booking)),
    onError: (e) => {
      // The fee schedule changed since the quote: show the new total before anything else.
      if (e instanceof ApiRequestError && e.code === 'FEE_SCHEDULE_CHANGED') void quoteQ.refetch();
      const message = (e as Error).message;
      if (e instanceof ApiRequestError) setError(e.message);
      // 'details' is the form talking to itself: the fields already say what is missing.
      else if (message !== 'login' && message !== 'details') setError(sf('event.couldNotBook'));
    },
  });

  /**
   * Press the button.
   *
   * Nothing is sent until the guest form is satisfied, which is the point: a request that can
   * only be refused for a missing name is a slower way of saying what the form can say now.
   */
  const startBooking = (cash: boolean) => {
    setError(null);
    setPayWithCash(cash);
    if ((guest.asGuest || guest.needsContact) && !guest.validate()) return;
    book.mutate();
  };

  const share = async () => {
    // On the site's own address, never the host this visitor happened to arrive on.
    const url = currentPageUrl();
    if (navigator.share) {
      await navigator.share({ title: event?.title, url }).catch(() => undefined);
    } else {
      await navigator.clipboard.writeText(url).catch(() => undefined);
      setShared(true);
      setTimeout(() => setShared(false), 2000);
    }
  };

  /*
    Tall enough to fill a phone, so the footer starts below the fold.

    At h-96 the footer sat in the first screen while the event loaded and was then thrown to the
    bottom of a 6000px page when it arrived - the largest layout shift on the page (CLS 0.33 on a
    throttled phone). Only what is on screen counts as a shift, so keeping the footer off it
    until the page is there removes the shift without changing what loads.
  */
  if (isLoading)
    return (
      <BrandStatePage>
        <BrandSkeleton className="min-h-[100svh] w-full" />
      </BrandStatePage>
    );
  if (isError) {
    /*
      ── WHY TWO CODES AND NOT ONE ──────────────────────────────────────────────────
      Only NOT_FOUND was treated as "this event isn't available", so an event that exists but
      is not published — draft, ended, unlisted — fell through to the generic error and was
      shown as "We couldn't load this event. Please try again." with a Try again button.
      Retrying a permanent condition can only fail, and the customer is left believing the
      site is broken rather than that the event is gone. Observed on QA against a real link.
    */
    const gone =
      eventError instanceof ApiRequestError &&
      (eventError.code === 'NOT_FOUND' || eventError.code === 'EVENT_NOT_PUBLISHED');
    return (
      <BrandStatePage>
        {gone ? (
          <BrandEmpty
            headingLevel="h2"
            title={sf('event.notFoundTitle')}
            hint={sf('event.notFoundHint')}
          />
        ) : (
          <BrandLoadError message={sf('event.loadError')} onRetry={() => refetch()} />
        )}
      </BrandStatePage>
    );
  }
  if (!event)
    return (
      <BrandStatePage>
        <BrandEmpty
          headingLevel="h2"
          title={sf('event.notFoundTitle')}
          hint={sf('event.notFoundHint')}
        />
      </BrandStatePage>
    );

  const continueLabel =
    book.isPending && !payWithCash
      ? sf('event.holdingTickets')
      : event.isFree
        ? sf('event.getMyTickets')
        : sf('event.reserve');
  /*
    Nothing left to buy, said at the top of the booking card as well as in each ticket row.
    A sold-out date of an event with other dates still on sale says so for the date, because
    "this event is sold out" would be untrue and would stop somebody looking at the others.
  */
  const dateSoldOut = !session?.seatBased && showIsSoldOut(session);
  const eventSoldOut = eventIsSoldOut(event.sessions);

  /*
    The venue's clock. A session is at the time printed at the venue, and a buyer planning a
    trip from another zone must see that time, named — not their phone's conversion of it.

    The SHOWN session's zone, asked the way the booking asks it (`sessionZone`). This read only
    `event.venue.timezone`: a venue row with no zone, or a show in a cinema's screen on another
    clock, printed the reader's own time here and the venue's on the confirmation.
  */
  const zone = sessionZone(session, event);
  // Not for an online event: its venue is a time zone, not a city to go to.
  const cityPath =
    event.attendanceMode === 'ONLINE' ? null : cityPagePath(event.venue.city, event.venue.country);

  /*
    Every image the organizer gave, cover first — or just the cover from an API that predates
    galleries. The hero shows the chosen one; the strip below it chooses.

    Each in the copy cut for where it is shown: the banner in the hero, a small banner in the
    strip, the whole picture in the full-screen viewer. An API from before the copies gives
    the original for all three, which still works, only heavier.
  */
  const allImages = (
    event.images?.length
      ? event.images
      : event.imagePath
        ? [{ path: event.imagePath, variants: event.imageVariants ?? undefined }]
        : []
  ).flatMap((image) => {
    const banner = eventImageSource(image, 'banner');
    const full = eventImageSource(image, 'full');
    if (!banner || !full) return [];
    const focal = 'focalPoint' in image ? image.focalPoint : undefined;
    return [
      {
        banner,
        full: full.src,
        // The strip's buttons are 16:9 too, so the small banner fills them.
        strip: apiAssetUrl(image.variants?.['banner-sm']) ?? banner.src,
        // Where the hero centres a further crop on a wide screen; see the hero below.
        position: focal ? `${focal.x * 100}% ${focal.y * 100}%` : '50% 50%',
      },
    ];
  });
  /*
    Only the images that loaded are offered anywhere on the page. If none did, the hero keeps
    a stage band with the title on it, so nothing below it moves and no broken image shows.
  */
  const hero = heroState(allImages, failedImages, activeImage);
  const gallery = hero.usable;
  const shownImage = hero.index;
  const heroImage = hero.image;
  const hasArt = hero.mode !== 'none';

  /*
    ── WHAT THE FIRST SCREEN SAYS ────────────────────────────────────────────────────────
    The owner's editorial design (2026-10-19): a gold line - category, city, the date written
    out - a big centred title, a short gold rule and a wide picture. The date, the time with its
    zone and the venue follow at once in the ruled fact row, and the reservation card sits
    beside them from `lg`.

    "From" is the cheapest ticket of the shown date that can still be bought - one ticket's own
    price, in its own currency, never a sum. When nothing is on sale it falls back to the
    cheapest listed, so the figure still describes the event rather than vanishing. It is shown
    on a phone, where the card is below the story, beside the jump to the tickets.
  */
  const shownWhen = session ? venueWhen(session.startsAt, zone) : null;
  const longDate = session ? longVenueDate(session.startsAt, zone, locale, readerZone) : null;
  const onSaleTypes = (session?.ticketTypes ?? []).filter(
    (t) => t.available > 0 && t.saleState !== 'CLOSED' && t.saleState !== 'NOT_YET',
  );
  const priced = onSaleTypes.length ? onSaleTypes : (session?.ticketTypes ?? []);
  const cheapest = priced.reduce<(typeof priced)[number] | null>(
    (low, t) => (low === null || t.priceMinor < low.priceMinor ? t : low),
    null,
  );
  /*
    ── ALL-IN IN THE US (#785, FTC 16 CFR 464) ───────────────────────────────────────
    A US event's every ticket price leads with its total: the face price plus every fee each
    online buyer must pay, worked out by the API with the checkout's calculator. The face
    price and the fees follow as a smaller line. An Indian event is shown exactly as before.
  */
  const allIn = isAllInDisplay(event.priceDisplayMode) && !event.isFree;
  const headline = (t: { priceMinor: number; allInPriceMinor?: number | null }) =>
    headlinePriceMinor(t, allIn ? event.priceDisplayMode : 'itemised');
  /** Whether the API gave no all-in price for this ticket: no number is shown (fail closed). */
  const lacksAllIn = (t: { priceMinor: number; allInPriceMinor?: number | null }) =>
    allIn && !ticketIncludesFees(t, event.priceDisplayMode);
  /**
   * One ticket's price as shown: all-in, or - failing closed - no number at all ("Price shown
   * at checkout"; #785 phase 2 ruled out "$25.00 + fees"). The ticket stays bookable: the
   * quote below prices it, with every fee, as soon as it is chosen.
   */
  const ticketPrice = (
    t: { priceMinor: number; allInPriceMinor?: number | null; currency: string },
    digits?: number,
  ) =>
    lacksAllIn(t) ? sf('event.priceAtCheckout') : money(headline(t), t.currency, undefined, digits);
  /** "$25.00 ticket + $2.03 fees" under a US ticket's all-in price; nothing elsewhere. */
  const allInBreakdown = (t: {
    priceMinor: number;
    allInPriceMinor?: number | null;
    currency: string;
  }) => {
    const fees = allIn ? allInFeesMinor(t) : null;
    if (fees === null) return null;
    return (
      <span data-testid="all-in-breakdown" className="block text-brand-meta text-brand-ink-3">
        {sf('event.allInBreakdown', {
          price: money(t.priceMinor, t.currency, undefined, cardFractionDigits),
          fees: money(fees, t.currency, undefined, cardFractionDigits),
        })}
      </span>
    );
  };
  /*
    The total shown before the quote arrives (or if it fails). In an all-in market it must not
    be the face subtotal - that is lower than the checkout will charge - so it is the sum of the
    tickets' all-in prices (each the one-ticket checkout total; a bigger order pays at most
    that), and no figure at all while the cart holds add-ons or bundles, which have none.
  */
  const cartTickets = (session?.ticketTypes ?? []).map((t) => ({
    priceMinor: t.priceMinor,
    allInPriceMinor: t.allInPriceMinor,
    quantity: qty[t.id] ?? 0,
  }));
  const shownMode = allIn ? event.priceDisplayMode : 'itemised';
  const fallbackTicketsTotal = preQuoteTotalMinor({ mode: shownMode, tickets: cartTickets });
  const fallbackCartTotal = preQuoteTotalMinor({
    mode: shownMode,
    tickets: cartTickets,
    extrasMinor: addOnSubtotal + bundleSubtotal,
  });
  /**
   * An add-on's or bundle's price. It has no all-in figure, so where ticket prices are all-in it
   * shows no number (#785 phase 2): the quote prices it, with every fee, once it is added.
   */
  const extraPrice = (minor: number, currency: string) =>
    allIn && minor > 0
      ? sf('event.priceAtCheckout')
      : money(minor, currency, undefined, cardFractionDigits);
  /*
    The "From" figure: the cheapest ticket's all-in price. If that ticket has none, no "From"
    figure at all - a dearer ticket's all-in price is not the lowest price, and the face price
    is below what the checkout charges.
  */
  const fromText = event.isFree
    ? tx('state.free')
    : cheapest && !lacksAllIn(cheapest)
      ? ticketPrice(cheapest)
      : null;
  // Dates still on sale: to come, or running for an event that sells while it runs.
  const futureSessions = event.sessions.filter((s) => sessionOnSale(s));
  const supportEmail = publishedDetail(BUSINESS_DETAILS.supportEmail);
  const minutes = session ? showDurationMinutes(session.startsAt, session.endsAt) : null;
  const duration = minutes ? durationText(minutes) : null;
  const eyebrow = [eventKind(event), place(event).city, longDate?.short].filter(
    (part): part is string => Boolean(part),
  );
  const arrival = arrivalFacts(futureSessions.length > 0);
  const seatedChoice = Boolean(session?.seatBased && hasReservedTickets);

  /*
    Ticket rows for the reservation card's radio list. Free tickets say "Free" rather than "Rs
    0.00": a zero with a currency symbol reads as a price that failed to load.
  */
  const toChooser = (types: NonNullable<typeof session>['ticketTypes']): ChooserTicket[] =>
    types.map((t) => {
      const unavailable = t.available <= 0 || t.saleState === 'CLOSED' || t.saleState === 'NOT_YET';
      return {
        id: t.id,
        name: t.name,
        price: event.isFree ? tx('state.free') : ticketPrice(t, cardFractionDigits),
        meta: (
          <>
            <TicketAvailability
              available={t.available}
              badge={t.availabilityBadge}
              showCount={t.showCount}
              saleState={t.saleState}
              salesStartAt={t.salesStartAt}
              zone={zone}
            />
            {allInBreakdown(t)}
          </>
        ),
        unavailable,
        max: unavailable ? 0 : Math.min(t.maxPerOrder, t.available),
      };
    });
  // A seated show sells its standing zones here and its named seats on the map.
  const chooserTickets = session
    ? toChooser(session.seatBased ? zoneTicketTypes : session.ticketTypes)
    : [];
  const selectedId = selectedTicketId(chooserTickets, chosenTicket, qty);
  const setTicketQuantity = (id: string, n: number) => setQty((p) => ({ ...p, [id]: n }));
  /*
    "2 x VIP" on the breakdown's first row, as the design draws it - only when that row is
    exactly that: one ticket type and nothing else in the cart. The amount beside it is still
    the quote's own subtotal.
  */
  const countedTypes = chooserTickets.filter((t) => (qty[t.id] ?? 0) > 0);
  const ticketsLabel =
    countedTypes.length === 1 && quoteAddOns.length === 0 && quoteBundles.length === 0
      ? sf('event.ticketLine', { count: qty[countedTypes[0].id], name: countedTypes[0].name })
      : undefined;
  const quotedTotal =
    !event.isFree && quoteQ.data?.fees && !quoteQ.isFetching
      ? money(quoteQ.data.fees.totalMinor, quoteQ.data.fees.currency, undefined, cardFractionDigits)
      : null;

  /** The ink button's words: "Reserve", then the quoted total once there is one. */
  const reserveContent = (pending: boolean) => (
    <>
      {pending ? sf('event.holdingTickets') : continueLabel}
      {!pending && quotedTotal ? (
        <>
          <Dot />
          <span className="tabular-nums">{quotedTotal}</span>
        </>
      ) : null}
    </>
  );

  /** A quantity row: name, availability, price and a stepper. For add-ons and bundles. */
  const ticketRow = ({
    id,
    name,
    meta,
    price,
    value,
    max,
    disabled,
    onChange,
    extra,
  }: {
    id: string;
    name: string;
    meta: ReactNode;
    price: string;
    value: number;
    max: number;
    disabled: boolean;
    onChange: (next: number) => void;
    extra?: ReactNode;
  }) => (
    /*
      Name, then price and availability on one line, with the stepper beside them: on a 390px
      phone the row stays one row, and the price sits under the name it belongs to.
    */
    <li key={id} className="flex items-center gap-4 py-4 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1">
        <p className="text-brand-body font-semibold text-brand-ink">{name}</p>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-brand-ui font-semibold tabular-nums text-brand-ink">{price}</span>
          {meta}
        </div>
        {extra}
      </div>
      <div className="shrink-0">
        <QuantityStepper
          label={tx('a11y.quantityOf', { name })}
          name={name}
          value={value}
          max={max}
          disabled={disabled}
          onChange={onChange}
        />
      </div>
    </li>
  );

  const photoControl = `flex min-h-11 items-center gap-1.5 rounded-full bg-brand-scrim/70 px-4 text-brand-meta font-semibold text-brand-ink transition-colors hover:bg-brand-scrim/90 ${BRAND_FOCUS}`;
  const photoControlOnPaper = `flex min-h-11 items-center gap-1.5 rounded-full border border-brand-line-strong bg-brand-canvas px-4 text-brand-meta font-semibold text-brand-ink transition-colors hover:bg-brand-sunken ${BRAND_FOCUS}`;

  return (
    <div
      data-brand="customer"
      // Out to the edges of the page column, so the paper runs edge to edge.
      className="-mx-4 -mt-6 bg-brand-canvas pb-16 font-brand-text text-brand-ink sm:-mx-6 sm:-mt-10 lg:-mx-8 lg:pb-24"
    >
      <div className="mx-auto max-w-6xl px-gutter">
        {/*
          ── THE EDITORIAL HEADER ───────────────────────────────────────────────────────
          Centred: the gold line, the title and a short gold rule. The separators are drawn
          dots, not characters, so the line stays plain text for a screen reader and ASCII in
          the catalogue.
        */}
        <header className="pt-10 text-center sm:pt-14">
          <p className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 text-brand-eyebrow uppercase text-brand-gold-text">
            {eyebrow.map((part, index) => (
              <span key={`${part}-${index}`} className="inline-flex items-center gap-x-2.5">
                {index > 0 ? <Dot /> : null}
                {part}
              </span>
            ))}
            <ContentLabelBadge label={event.contentLabel} />
          </p>
          <h1
            id="event-title"
            className="mx-auto mt-4 max-w-4xl text-balance font-brand-display text-brand-d1 text-brand-ink lg:text-brand-hero"
          >
            {event.title}
          </h1>
          <span aria-hidden className="mx-auto mt-6 block h-px w-12 bg-brand-marigold" />
          {/*
            On a phone the card is below the story, so the first screen keeps a way to it and
            the lowest price. From `lg` the card is beside the picture and needs no pointer.
          */}
          <div className="mt-6 flex flex-wrap items-center justify-center gap-x-5 gap-y-3 lg:hidden">
            {event.ended ? (
              <BrandStatusPill status="neutral">{sf('event.endedTitle')}</BrandStatusPill>
            ) : eventSoldOut ? (
              <BrandStatusPill status="neutral">{sf('event.soldOutEventTitle')}</BrandStatusPill>
            ) : (
              <a id={BOOK_LINK_ID} href="#tickets" className={brandButtonClasses('primary', 'lg')}>
                {sf('event.bookTickets')}
              </a>
            )}
            {fromText && !eventSoldOut && !event.ended ? (
              <p className="text-brand-ui text-brand-ink-2">
                {event.isFree ? (
                  <span className="text-brand-figure-sm text-brand-ink">{fromText}</span>
                ) : (
                  sf.rich(allIn ? 'event.fromPriceAllIn' : 'event.fromPrice', {
                    price: fromText,
                    strong: (chunks) => (
                      <span className="text-brand-figure-sm tabular-nums text-brand-ink">
                        {chunks}
                      </span>
                    ),
                  })
                )}
              </p>
            ) : null}
          </div>
        </header>

        {/*
          ── THE PICTURE ─────────────────────────────────────────────────────────────────
          Wide, below the title, with nothing printed on it. The banner copy is cut by the API
          to 16:9 around the organizer's focal point; the wider desktop box crops further
          around the same point, and the whole picture is one tap away in the viewer. With no
          picture, or none that loads, the brand's own artwork holds the same box, so nothing
          below it moves and no broken image shows.
        */}
        <figure
          // The ink stage frames a photograph; the no-picture default stays on paper.
          {...(heroImage ? { 'data-brand-tone': 'stage' } : {})}
          className={`relative mt-8 overflow-hidden sm:mt-10 ${
            heroImage ? 'bg-brand-image-fallback' : 'border border-brand-line bg-brand-sunken'
          }`}
        >
          <div className="relative aspect-video w-full lg:aspect-[21/9]">
            {heroImage ? (
              <button
                type="button"
                onClick={() => setLightbox(shownImage)}
                aria-label={
                  gallery.length > 1
                    ? sf('event.galleryOpen', { total: gallery.length })
                    : sf('event.galleryOpenOne')
                }
                className="absolute inset-0 cursor-zoom-in focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-brand-focus"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  key={heroImage.banner.src}
                  src={heroImage.banner.src}
                  srcSet={heroImage.banner.srcSet}
                  sizes="(min-width: 1152px) 1152px, 100vw"
                  alt=""
                  width={1280}
                  height={720}
                  // The largest thing on the page. Camel case: React 19 writes it as `fetchpriority`.
                  fetchPriority="high"
                  ref={whenAlreadyFailed(() => markImageFailed(heroImage.full))}
                  onError={() => markImageFailed(heroImage.full)}
                  style={{ objectPosition: heroImage.position }}
                  className="h-full w-full animate-fade-in object-cover"
                />
              </button>
            ) : (
              <div
                aria-hidden
                data-testid={hasArt ? 'event-hero-placeholder' : 'event-hero-brand'}
                className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center"
              >
                {/*
                  The same page whether or not a picture was uploaded: a light default in the
                  ivory/ink/gold tokens, naming what kind of event it is, rather than an ink block
                  that turned the page dark only for events without art.
                */}
                <span className="text-brand-eyebrow uppercase text-brand-gold-text">
                  {eventKind(event)}
                </span>
                <span className="text-brand-ink">
                  <Wordmark tone="brand" size="xl" />
                </span>
                <span className="h-px w-12 bg-brand-marigold" />
              </div>
            )}
          </div>

          {/* Photo controls, top right; Share always (it is about the event, not the photo). */}
          <div className="absolute right-3 top-3 z-10 flex gap-2 sm:right-4 sm:top-4">
            {heroImage && (
              <button
                type="button"
                onClick={() => setLightbox(shownImage)}
                className={photoControl}
              >
                <Images className="h-4 w-4" aria-hidden />
                {gallery.length > 1
                  ? sf('event.galleryOpen', { total: gallery.length })
                  : sf('event.galleryOpenOne')}
              </button>
            )}
            <button
              type="button"
              onClick={share}
              // The scrim is a stage colour; on the paper default it would be ink on dark grey.
              className={heroImage ? photoControl : photoControlOnPaper}
            >
              <Share2 className="h-4 w-4" aria-hidden />
              {shared ? sf('common.copied') : tx('action.share')}
            </button>
          </div>
          {heroImage && gallery.length > 1 && (
            <div className="absolute inset-x-3 top-1/2 z-10 hidden -translate-y-1/2 justify-between sm:flex">
              <button
                type="button"
                onClick={() => setActiveImage((shownImage - 1 + gallery.length) % gallery.length)}
                aria-label={sf('event.galleryPrevious')}
                className={`${photoControl} w-11 justify-center px-0`}
              >
                <ChevronLeft className="h-5 w-5" aria-hidden />
              </button>
              <button
                type="button"
                onClick={() => setActiveImage((shownImage + 1) % gallery.length)}
                aria-label={sf('event.galleryNext')}
                className={`${photoControl} w-11 justify-center px-0`}
              >
                <ChevronRight className="h-5 w-5" aria-hidden />
              </button>
            </div>
          )}
        </figure>

        {/*
          The rest of the organizer's images, as buttons that put one in the picture. Buttons
          with a pressed state rather than a carousel: every image is one tab-stop away, a screen
          reader hears which is showing, and nothing moves by itself.
        */}
        {gallery.length > 1 && (
          <ul className="flex gap-2 overflow-x-auto pt-4" aria-label={sf('event.galleryLabel')}>
            {gallery.map((image, index) => (
              <li key={image.full} className="shrink-0">
                <button
                  type="button"
                  onClick={() => setActiveImage(index)}
                  aria-pressed={index === shownImage}
                  aria-label={sf('event.galleryShow', { index: index + 1, total: gallery.length })}
                  className={`block overflow-hidden border-2 transition-opacity ${BRAND_FOCUS} ${
                    index === shownImage
                      ? 'border-brand-ink'
                      : 'border-transparent opacity-75 hover:opacity-100'
                  }`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={image.strip}
                    alt=""
                    width={114}
                    height={64}
                    loading="lazy"
                    // A thumbnail that cannot load takes its image out of the gallery with it.
                    ref={whenAlreadyFailed(() => markImageFailed(image.full))}
                    onError={() => markImageFailed(image.full)}
                    className="aspect-video h-16 object-cover"
                  />
                </button>
              </li>
            ))}
          </ul>
        )}
        <ImageLightbox
          images={gallery.map((image) => image.full)}
          index={lightbox}
          title={event.title}
          onIndexChange={(index) => {
            setLightbox(index);
            // Closing leaves the picture on the image the buyer was looking at.
            setActiveImage(index);
          }}
          onClose={() => setLightbox(null)}
        />

        {/*
          ── THE STORY, AND THE RESERVATION BESIDE IT ─────────────────────────────────────
          From `lg` the card is the right column and stays in view while the story scrolls past.
          On one column (phones) it comes FIRST, right under the photo and title, so a buyer
          chooses tickets without scrolling past the whole story (owner, 2026-12-24).
        */}
        <div className="mt-10 grid grid-cols-1 gap-12 lg:mt-12 lg:grid-cols-[minmax(0,1fr)_22.5rem] lg:gap-14">
          <div className="min-w-0 space-y-14 lg:col-start-1 lg:row-start-1">
            <EventFacts
              event={event}
              when={shownWhen}
              startsAt={session?.startsAt ?? null}
              longDate={longDate}
              duration={duration}
              dateRange={
                futureSessions.length > 1
                  ? sf('event.dateRange', {
                      from: dateOnly(
                        futureSessions[0].startsAt,
                        undefined,
                        sessionZone(futureSessions[0], event),
                      ),
                      to: dateOnly(
                        futureSessions[futureSessions.length - 1].startsAt,
                        undefined,
                        sessionZone(futureSessions[futureSessions.length - 1], event),
                      ),
                    })
                  : null
              }
              note={sf('event.venueTimeNote')}
            />

            {event.description && (
              <section aria-labelledby="about-heading" className="max-w-prose">
                <h2 id="about-heading" className="font-brand-display text-brand-d2 text-brand-ink">
                  {longDate && isEveningShow(longDate.hour)
                    ? sf('event.theEvening')
                    : sf('event.about')}
                </h2>
                <p className="mt-4 whitespace-pre-line text-brand-body text-brand-ink-2">
                  {event.description}
                </p>
              </section>
            )}

            <ArrivalFacts facts={arrival} />

            <ArtistsCard artists={event.artists} />

            <div className="grid grid-cols-1 gap-10 sm:grid-cols-2 sm:gap-8">
              <section
                aria-labelledby="venue-heading"
                className="min-w-0 break-words border-t border-brand-line pt-5"
              >
                <h2 id="venue-heading" className={BRAND_EYEBROW}>
                  {sf('event.venueHeading')}
                </h2>
                <p className="mt-3 font-brand-display text-brand-card text-brand-ink">
                  {event.venue.name}
                </p>
                {/*
                  Composed, not concatenated. The city, state and country are their own columns
                  and `address` is one free-text box, so an organizer who types the whole address
                  into it - which is what the word invites - used to get it printed twice:
                  "Worli, Mumbai, MH, Mumbai, India". See `venueAddressLine`.
                */}
                <p className="mt-1 text-brand-ui text-brand-ink-2">
                  {venueAddressLine(event.venue)}
                </p>
                {/*
                  Directions open the map app the buyer already has. Venues store an address and
                  no coordinates, so there is nothing to draw here, and an empty "map preview" box
                  is a promise rendered as a grey rectangle.
                */}
                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
                    venueMapQuery(event.venue),
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${brandButtonClasses('secondary', 'md')} mt-4`}
                >
                  <MapPin className="h-4 w-4" aria-hidden />
                  {sf('event.getDirections')}
                  <span className="sr-only">{sf('event.opensInNewTab')}</span>
                </a>
                {/* The city's own page of events, for an event that happens in one. */}
                {cityPath ? (
                  <p className="mt-4">
                    <Link
                      href={cityPath}
                      className={`text-brand-ui font-semibold text-brand-ink underline decoration-brand-line-strong underline-offset-4 hover:text-brand-gold-text ${BRAND_FOCUS}`}
                    >
                      {sf('event.moreInCity', { city: event.venue.city })}
                    </Link>
                  </p>
                ) : null}
              </section>
              <OrganizerCard organizer={event.organizer} />
            </div>

            {/*
              Who to ask. The organizer runs the event; the platform holds the booking and the
              money. A buyer about to pay should see both, and how to reach us, before they pay.
              The address is the published one (BUSINESS_DETAILS); while none is published the
              contact page stands in, which always reaches a person.
            */}
            <section
              aria-labelledby="support-heading"
              className="break-words border-t border-brand-line pt-6"
            >
              <h2 id="support-heading" className="font-brand-display text-brand-d3 text-brand-ink">
                {sf('event.supportHeading')}
              </h2>
              <p className="mt-2 max-w-prose text-brand-ui text-brand-ink-2">
                {sf('event.supportBody', { organizer: event.organizer.name })}
              </p>
              {event.refundPolicy ? (
                <div className="mt-4 border-t border-brand-line pt-4">
                  <h3 className="text-brand-ui font-semibold text-brand-ink">
                    {sf('event.refundPolicy')}
                  </h3>
                  <p className="mt-1 text-brand-ui text-brand-ink-2">{event.refundPolicy}</p>
                </div>
              ) : null}
              <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-brand-ui">
                {supportEmail ? (
                  <li>
                    <a
                      href={`mailto:${supportEmail}`}
                      className={`${BRAND_LINK} inline-flex min-h-6 items-center`}
                    >
                      {sf('event.supportEmail', { email: supportEmail })}
                    </a>
                  </li>
                ) : null}
                <li>
                  <Link href="/help" className={`${BRAND_LINK} inline-flex min-h-6 items-center`}>
                    {sf('event.supportHelp')}
                  </Link>
                </li>
                <li>
                  <Link
                    href="/help/contact"
                    className={`${BRAND_LINK} inline-flex min-h-6 items-center`}
                  >
                    {sf('event.supportContact')}
                  </Link>
                </li>
                {terms.hasTerms ? (
                  <li>
                    <TermsRow onOpen={terms.open} />
                  </li>
                ) : null}
              </ul>
            </section>
            {terms.dialog}

            {/* Reviews */}
            <section aria-labelledby="reviews-heading">
              <h2 id="reviews-heading" className="font-brand-display text-brand-d2 text-brand-ink">
                {sf('event.reviews')}
              </h2>
              <div className="mt-4">
                {reviews.isLoading ? (
                  <div className="space-y-3">
                    <BrandSkeleton className="h-16 w-40" />
                    <BrandSkeleton className="h-10 w-full" />
                  </div>
                ) : reviews.data && reviews.data.count > 0 ? (
                  <div className="space-y-5">
                    <div className="flex items-center gap-6">
                      <div>
                        <p className="text-brand-figure tabular-nums text-brand-ink">
                          {reviews.data.average.toFixed(1)}
                        </p>
                        <RatingStars value={Math.round(reviews.data.average)} size="sm" />
                        <p className="mt-1 text-brand-meta text-brand-ink-3">
                          {sf('event.reviewCount', { count: reviews.data.count })}
                        </p>
                      </div>
                      <div className="flex-1 space-y-1">
                        {[5, 4, 3, 2, 1].map((star) => {
                          const c = reviews.data!.distribution[String(star)] ?? 0;
                          const pct = reviews.data!.count
                            ? Math.round((c / reviews.data!.count) * 100)
                            : 0;
                          return (
                            <div key={star} className="flex items-center gap-2 text-brand-meta">
                              <span className="w-3 tabular-nums text-brand-ink-3">{star}</span>
                              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-brand-sunken">
                                <div
                                  className="h-full rounded-full bg-brand-ink"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    <ul className="divide-y divide-brand-line">
                      {reviews.data.items.map((r) => (
                        <li key={r.id} className="py-4">
                          <div className="flex items-center justify-between gap-3">
                            <span className="text-brand-ui font-semibold text-brand-ink">
                              {r.author}
                            </span>
                            <RatingStars value={r.rating} size="sm" />
                          </div>
                          {r.comment && (
                            <p className="mt-1 text-brand-ui text-brand-ink-2">{r.comment}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-brand-ui text-brand-ink-2">{sf('event.noReviews')}</p>
                )}

                {/* Write a review */}
                {authed && (
                  <div className="mt-6 border border-brand-line bg-brand-surface p-5">
                    <p className="text-brand-ui font-semibold text-brand-ink">
                      {mine.data ? sf('event.updateYourReview') : sf('event.writeReview')}
                    </p>
                    <div className="mt-2">
                      <RatingStars value={rating} onChange={setRating} size="lg" />
                    </div>
                    <BrandTextarea
                      id="review-comment"
                      aria-label={sf('event.yourReview')}
                      className="mt-3"
                      rows={3}
                      placeholder={sf('event.reviewPlaceholder')}
                      value={comment}
                      onChange={(e) => setComment(e.target.value)}
                    />
                    <BrandButton
                      variant="secondary"
                      className="mt-3"
                      aria-busy={submitReview.isPending || undefined}
                      disabled={rating < 1 || submitReview.isPending}
                      onClick={() => submitReview.mutate()}
                    >
                      {mine.data ? sf('event.updateReview') : sf('event.submitReview')}
                    </BrandButton>
                    <p className="mt-2 text-brand-meta text-brand-ink-3">
                      {sf('event.reviewEligibility')}
                    </p>
                  </div>
                )}
              </div>
            </section>

            {/* FAQ */}
            <section aria-labelledby="faq-heading">
              <h2 id="faq-heading" className="font-brand-display text-brand-d2 text-brand-ink">
                {sf('event.faq')}
              </h2>
              <div className="mt-4 divide-y divide-brand-line border-y border-brand-line">
                {[
                  { q: sf('event.faqReceiveQ'), a: sf('event.faqReceiveA') },
                  {
                    q: sf('event.faqRefundQ'),
                    // The organizer's own policy is their words, shown as written.
                    a: event.refundPolicy ?? sf('event.faqRefundA'),
                  },
                  { q: sf('event.faqPrintQ'), a: sf('event.faqPrintA') },
                  { q: sf('event.faqTransferQ'), a: sf('event.faqTransferA') },
                ].map((f) => (
                  <details key={f.q} className="group">
                    <summary
                      className={`flex min-h-12 cursor-pointer list-none items-center justify-between gap-4 rounded-sm py-3 text-brand-body font-semibold text-brand-ink ${BRAND_FOCUS}`}
                    >
                      {f.q}
                      <ChevronRight
                        className="h-4 w-4 shrink-0 text-brand-ink-3 transition-transform group-open:rotate-90"
                        aria-hidden
                      />
                    </summary>
                    <p className="pb-4 text-brand-ui text-brand-ink-2">{f.a}</p>
                  </details>
                ))}
              </div>
            </section>
          </div>

          {/*
            ── THE RESERVATION CARD ────────────────────────────────────────────────────────
            White, a hairline, square corners: the design's "RESERVATION" card. Every rule it
            enforces is the one the page always had - which date, which tickets, the quoted
            price, who it is for, then one ink button that does what "Continue to payment" did.
          */}
          <div className="order-first lg:sticky lg:top-24 lg:order-none lg:col-start-2 lg:row-start-1 lg:h-fit">
            {event.ended ? (
              /*
                ── AN EVENT THAT HAS ENDED ─────────────────────────────────────────────────
                The page stays, so an old link or a search result still says what the event
                was. The card that sold tickets says it is over instead, and points on to what
                is still to come. Nothing here can start a booking.
              */
              <section
                id="tickets"
                aria-labelledby="ended-heading"
                data-testid="event-ended"
                className="scroll-mt-24 border border-brand-line bg-brand-surface px-5 py-6 text-center sm:px-7"
              >
                <h2 id="ended-heading" className="font-brand-display text-brand-d3 text-brand-ink">
                  {sf('event.endedTitle')}
                </h2>
                <p className="mt-2 text-brand-ui text-brand-ink-2">
                  {event.endedAt
                    ? sf('event.endedOn', {
                        date: dateOnly(event.endedAt, undefined, eventZone(event)),
                      })
                    : sf('event.endedHint')}
                </p>
                <div className="mt-6 flex flex-col gap-3">
                  <Link href="/events" className={brandButtonClasses('primary', 'lg')}>
                    {sf('event.endedBrowse')}
                  </Link>
                  {event.organizer?.id ? (
                    <Link
                      href={`/organizers/${event.organizer.id}`}
                      className={brandButtonClasses('secondary', 'lg')}
                    >
                      {sf('event.endedMoreFrom', { organizer: event.organizer.name })}
                    </Link>
                  ) : null}
                </div>
              </section>
            ) : (
              <section
                id="tickets"
                aria-labelledby="tickets-heading"
                className="scroll-mt-24 border border-brand-line bg-brand-surface px-5 py-6 sm:px-7"
              >
                <p className={`${BRAND_EYEBROW} text-center`}>{sf('event.reservation')}</p>
                <h2
                  id="tickets-heading"
                  className="mt-2 text-center font-brand-display text-brand-d3 text-brand-ink"
                >
                  {seatedChoice ? sf('event.seatedHeading') : sf('event.chooseTickets')}
                </h2>
                {shownWhen ? (
                  <p className="mt-1 text-center text-brand-meta text-brand-ink-2">
                    {shownWhen.day}, {shownWhen.time}
                    {shownWhen.zone ? ` ${shownWhen.zone}` : ''} - {place(event).full}
                  </p>
                ) : null}
                {allIn ? (
                  // Said once, above every price in the card: each one is the total (#785).
                  <p
                    data-testid="all-in-note"
                    className="mt-2 text-center text-brand-meta text-brand-ink-2"
                  >
                    {addOns.length + bundles.length > 0
                      ? sf('event.allInNoteExtras')
                      : sf('event.allInNote')}
                  </p>
                ) : null}

                {/*
                ── DATES AS A LIST, NOT A SCROLLING ROW OF CHIPS ─────────────────────────
                With several dates the chips overflowed sideways behind a scrollbar, without the
                year, the end time or the zone, and nothing said which were sold out. Each date
                is now one row of a radio group in date order: the full date, start to end on
                the venue's clock with the zone named (the same name the console and the email
                use), and whether it can still be booked. Choosing a row drives the quote, the
                hold and the ticket exactly as a chip did.
              */}
                {event.sessions.length > 1 ? (
                  <fieldset className="mt-5 border-t border-brand-line pt-4">
                    <legend className={BRAND_EYEBROW}>{sf('event.chooseDate')}</legend>
                    <ul className="mt-2 space-y-2" data-testid="session-list">
                      {[...event.sessions]
                        .sort(
                          (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
                        )
                        .map((s, i) => {
                          const active = session?.id === s.id;
                          // Only from a page left open past the close: the API no longer sends these.
                          const started = !sessionOnSale(s);
                          // Running, and its event keeps selling until `salesCloseAt`.
                          const onNow = sessionRunningOnSale(s);
                          const cancelled = s.status === 'CANCELLED';
                          const soldOut =
                            !s.seatBased &&
                            s.ticketTypes.length > 0 &&
                            s.ticketTypes.every((tt) => tt.available <= 0);
                          const zone = sessionZone(s, event);
                          const when = venueWhen(s.startsAt, zone);
                          const end = venueWhen(s.endsAt, zone);
                          const blocked = started || cancelled;
                          const status = cancelled
                            ? sf('event.sessionCancelled')
                            : started
                              ? sf('event.sessionStarted')
                              : soldOut
                                ? tx('state.soldOut')
                                : onNow
                                  ? sf('event.sessionOnNow', {
                                      start: when.time,
                                      close: venueWhen(s.salesCloseAt ?? s.startsAt, zone).time,
                                    })
                                  : sf('event.sessionAvailable');
                          return (
                            <li key={s.id}>
                              <label
                                className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-brand-control border px-3 py-2.5 ${
                                  active
                                    ? 'border-brand-ink bg-brand-sunken'
                                    : 'border-brand-line hover:border-brand-ink-3'
                                } ${blocked ? 'cursor-not-allowed opacity-50' : ''}`}
                              >
                                <input
                                  type="radio"
                                  name="event-session"
                                  className="mt-1 h-4 w-4 accent-brand-ink"
                                  checked={active}
                                  disabled={blocked}
                                  onChange={() => {
                                    setSessionId(s.id);
                                    setQty({});
                                    setChosenTicket(null);
                                  }}
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="block text-brand-ui font-semibold text-brand-ink">
                                    {sf('event.sessionNumber', { n: i + 1 })} - {when.day}
                                  </span>
                                  <span className="block text-brand-meta text-brand-ink-2">
                                    {sf('event.sessionTime', {
                                      start: when.time,
                                      end: end.time,
                                      zone: when.zone,
                                    })}
                                  </span>
                                </span>
                                <span className="flex shrink-0 flex-col items-end gap-1">
                                  <span
                                    className={`text-brand-meta ${
                                      soldOut || blocked ? 'text-brand-ink-3' : 'text-brand-ink-2'
                                    }`}
                                  >
                                    {active ? sf('event.sessionSelected') : status}
                                  </span>
                                  {/* The date's most urgent badge, never on a closed or sold-out one. */}
                                  {soldOut || blocked ? null : (
                                    <AvailabilityBadgePill badge={s.availabilityBadge} />
                                  )}
                                </span>
                              </label>
                            </li>
                          );
                        })}
                    </ul>
                  </fieldset>
                ) : null}
                {futureSessions.length === 0 ? (
                  <p className="mt-4 text-center text-brand-ui text-brand-ink-2">
                    {sf('event.noUpcomingSessions')}
                  </p>
                ) : null}

                {/*
                  A running session of an event that keeps selling while it runs: say so, and
                  that a ticket bought now cannot be cancelled for a refund, before anybody
                  pays. Refunds close at the start whatever the organizer's cut-off.
                */}
                {session && sessionOnNow && !dateSoldOut ? (
                  <div
                    role="status"
                    data-testid="event-on-now"
                    className="mt-5 bg-brand-sunken px-4 py-3"
                  >
                    <p className="text-brand-ui font-semibold text-brand-ink">
                      {sf('event.sessionOnNow', {
                        start: venueWhen(session.startsAt, sessionZone(session, event)).time,
                        close: venueWhen(
                          session.salesCloseAt ?? session.startsAt,
                          sessionZone(session, event),
                        ).time,
                      })}
                    </p>
                    <p className="mt-1 text-brand-meta text-brand-ink-2">
                      {sf('event.startedNoRefund')}
                    </p>
                  </div>
                ) : null}

                {paidNotOnSale && !dateSoldOut && (
                  <div
                    role="status"
                    data-testid="event-paid-not-on-sale"
                    className="mt-5 bg-brand-sunken px-4 py-3"
                  >
                    <p className="text-brand-ui font-semibold text-brand-ink">
                      {sf('event.paidNotOnSaleTitle')}
                    </p>
                    <p className="mt-1 text-brand-meta text-brand-ink-2">
                      {sf('event.paidNotOnSaleHint')}
                    </p>
                  </div>
                )}

                {dateSoldOut && (
                  <div
                    role="status"
                    data-testid="event-sold-out"
                    className="mt-5 bg-brand-sunken px-4 py-3"
                  >
                    <p className="text-brand-ui font-semibold text-brand-ink">
                      {eventSoldOut ? sf('event.soldOutEventTitle') : sf('event.soldOutDateTitle')}
                    </p>
                    <p className="mt-1 text-brand-meta text-brand-ink-2">
                      {eventSoldOut ? sf('event.soldOutEventHint') : sf('event.soldOutDateHint')}
                    </p>
                  </div>
                )}

                {/*
                A seated show is chosen on the seat map, not here.

                Reserved seating used to exist only for cinemas, so this card only ever needed
                to offer quantities. Now that a session can be in a room, offering a quantity
                box for one would let somebody ask for "two of Stalls" without saying WHICH two
                — and the booking would be refused at the last step with "please select a seat
                for each ticket", after they had committed to the price. So its prices are
                listed and the button goes to the map.

                Read from the session rather than from the event: two dates of the same tour
                can differ, one in a seated theatre and one in a standing room.
              */}
                {session?.seatBased ? (
                  salesClosed ? null : (
                    <div className="mt-5 space-y-5">
                      {hasReservedTickets && (
                        <>
                          <SeatPriceList
                            tickets={session.ticketTypes
                              .filter((t) => t.inventoryKind !== 'ZONE')
                              .map((t) => ({
                                id: t.id,
                                name: t.name,
                                price: ticketPrice(t, cardFractionDigits),
                                meta: (
                                  <>
                                    <TicketAvailability
                                      available={t.available}
                                      badge={t.availabilityBadge}
                                      showCount={t.showCount}
                                      saleState={t.saleState}
                                      salesStartAt={t.salesStartAt}
                                      zone={zone}
                                    />
                                    {allInBreakdown(t)}
                                  </>
                                ),
                              }))}
                          />
                          <p className="text-brand-ui text-brand-ink-2">{sf('event.seatedLead')}</p>
                          <Link
                            href={`/shows/${session.id}`}
                            className={`${brandButtonClasses('primary', 'lg')} w-full uppercase tracking-caps`}
                          >
                            {sf('event.chooseSeats')}
                          </Link>
                        </>
                      )}
                      {zoneTicketTypes.length > 0 && (
                        <>
                          <TicketTypeChooser
                            name={`ticket-type-${session.id}`}
                            tickets={chooserTickets}
                            selectedId={selectedId}
                            qty={qty}
                            onSelect={setChosenTicket}
                            onQuantity={setTicketQuantity}
                          />
                          <PriceBreakdown
                            tone="reservation"
                            ticketsLabel={ticketsLabel}
                            free={event.isFree}
                            quote={quoteQ.data?.fees}
                            loading={quoteQ.isFetching}
                            fallbackTotalMinor={fallbackTicketsTotal}
                            fallbackCurrency={zoneTicketTypes[0]?.currency}
                            fractionDigits={cardFractionDigits}
                          />
                          {(guest.asGuest || guest.needsContact) && (
                            <GuestBuyerFields
                              state={guest}
                              variant={guest.asGuest ? 'guest' : 'account'}
                              organizerName={event.isFree ? null : event.organizer.name}
                            />
                          )}
                          {error && (
                            <p role="alert" className="text-brand-meta text-brand-critical">
                              {error}
                            </p>
                          )}
                          <BrandButton
                            size="lg"
                            className="w-full uppercase tracking-caps"
                            disabled={
                              zoneTicketTypes.every(
                                (ticketType) => (qty[ticketType.id] ?? 0) === 0,
                              ) || book.isPending
                            }
                            aria-busy={book.isPending || undefined}
                            onClick={() => startBooking(false)}
                          >
                            {reserveContent(book.isPending)}
                          </BrandButton>
                        </>
                      )}
                    </div>
                  )
                ) : (
                  <>
                    {chooserTickets.length > 0 && (
                      <div className="mt-5">
                        <TicketTypeChooser
                          name={`ticket-type-${session!.id}`}
                          tickets={chooserTickets}
                          selectedId={selectedId}
                          qty={qty}
                          onSelect={setChosenTicket}
                          onQuantity={setTicketQuantity}
                        />
                      </div>
                    )}

                    {/* Upsell: add-ons (v1.3) */}
                    {addOns.length > 0 && !dateSoldOut && (
                      <div className="mt-6">
                        <p className={BRAND_EYEBROW}>{sf('event.enhance')}</p>
                        <ul className="mt-3 divide-y divide-brand-line">
                          {addOns.map((a) =>
                            ticketRow({
                              id: a.id,
                              name: a.name,
                              meta: a.soldOut ? (
                                <BrandStatusPill status="neutral">
                                  {tx('state.soldOut')}
                                </BrandStatusPill>
                              ) : null,
                              // No all-in figure for an add-on: said plainly in a US cart (#785).
                              price: extraPrice(a.priceMinor, a.currency),
                              value: addOnQty[a.id] ?? 0,
                              max: Math.max(
                                0,
                                a.remaining === null
                                  ? a.maxPerOrder
                                  : Math.min(a.maxPerOrder, a.remaining),
                              ),
                              disabled: a.soldOut,
                              onChange: (n) => setAddOnQty((p) => ({ ...p, [a.id]: n })),
                            }),
                          )}
                        </ul>
                      </div>
                    )}

                    {/* Cross-sell: bundles (v1.3) */}
                    {bundles.length > 0 && !dateSoldOut && (
                      <div className="mt-6">
                        <p className={BRAND_EYEBROW}>{sf('event.bundlesHeading')}</p>
                        <ul className="mt-3 divide-y divide-brand-line">
                          {bundles.map((bundle) =>
                            ticketRow({
                              id: bundle.id,
                              name: bundle.name,
                              // A saving worked out on prices before fees is not shown where
                              // prices are all-in: the bundle has no all-in figure (#785).
                              meta:
                                bundle.savingsMinor > 0 && !allIn ? (
                                  <BrandStatusPill status="positive">
                                    {sf('event.bundleSave', {
                                      amount: money(
                                        bundle.savingsMinor,
                                        bundle.currency,
                                        undefined,
                                        cardFractionDigits,
                                      ),
                                    })}
                                  </BrandStatusPill>
                                ) : null,
                              extra:
                                bundle.components.length > 0 ? (
                                  <p className="mt-1 text-brand-meta text-brand-ink-3">
                                    {sf('event.bundleIncludes', {
                                      items: bundle.components
                                        .map((c) => `${c.quantity}x ${c.label}`)
                                        .join(', '),
                                    })}
                                  </p>
                                ) : null,
                              price: extraPrice(bundle.priceFromMinor, bundle.currency),
                              value: bundleQty[bundle.id] ?? 0,
                              max: bundle.maxPerOrder,
                              disabled: false,
                              onChange: (n) => setBundleQty((p) => ({ ...p, [bundle.id]: n })),
                            }),
                          )}
                        </ul>
                      </div>
                    )}

                    {/* Above the breakdown, because it can change what the breakdown says. */}
                    {!event.isFree && !dateSoldOut && (
                      <div className="mt-6">
                        <BuyerRegionField
                          value={buyerRegion}
                          onChange={(v) => {
                            setRegionTouched(true);
                            setBuyerRegion(v);
                          }}
                          prefilled={Boolean(user?.lastBuyerRegion) && !regionTouched}
                          country={event.venue?.country}
                          // Translated: the field's English defaults showed on French Indian pages (QA).
                          label={sf('checkout.buyerRegionLabel')}
                          hint={sf('checkout.buyerRegionHint')}
                          noneLabel={sf('checkout.buyerRegionNone')}
                          prefilledNote={sf('checkout.buyerRegionPrefilled')}
                        />
                      </div>
                    )}

                    {!dateSoldOut && (
                      <div className="mt-6">
                        <PriceBreakdown
                          tone="reservation"
                          ticketsLabel={ticketsLabel}
                          free={event.isFree}
                          quote={quoteQ.data?.fees}
                          loading={quoteQ.isFetching}
                          fallbackTotalMinor={fallbackCartTotal}
                          /*
                          What the tickets on this page are priced in, so the total before any
                          quote matches the prices above it. Without this the breakdown had no
                          currency until a ticket was chosen, and `money()` falls back to INR --
                          so a dollar-priced event opened on a rupee total.
                        */
                          fallbackCurrency={
                            event.sessions.flatMap((s) => s.ticketTypes)[0]?.currency ?? undefined
                          }
                          // Decided above, from everything on this card - see `cardFractionDigits`.
                          fractionDigits={cardFractionDigits}
                        />
                      </div>
                    )}

                    {/*
                    Name and email, for somebody with no account. Below the price and above the
                    button, which is the order the buyer reads: what it costs, who it is for,
                    then pay.
                  */}
                    {!dateSoldOut && (guest.asGuest || guest.needsContact) && (
                      <div className="mt-6">
                        <GuestBuyerFields
                          state={guest}
                          variant={guest.asGuest ? 'guest' : 'account'}
                          organizerName={event.isFree ? null : event.organizer.name}
                        />
                      </div>
                    )}

                    {error && (
                      <p role="alert" className="mt-4 text-brand-meta text-brand-critical">
                        {error}
                      </p>
                    )}
                    {/* Nothing to continue to when nothing is left; the notice above says so. */}
                    {!dateSoldOut && (
                      <div id={CONTINUE_ANCHOR_ID} className="mt-6">
                        <BrandButton
                          size="lg"
                          className="w-full uppercase tracking-caps"
                          aria-busy={(book.isPending && !payWithCash) || undefined}
                          disabled={
                            totalQty === 0 || book.isPending || salesClosed || blockedByPayments
                          }
                          onClick={() => startBooking(false)}
                        >
                          {reserveContent(book.isPending && !payWithCash)}
                        </BrandButton>
                      </div>
                    )}

                    {/*
                    Offered only when the organizer takes cash, and never for a free event
                    where there is nothing to collect. A second BUTTON rather than a radio
                    group: the choice is the action, and making somebody pick an option and
                    then press Continue is a step that earns nothing.
                  */}
                    {event.cashAccepted && !event.isFree && !dateSoldOut && (
                      <>
                        <BrandButton
                          variant="secondary"
                          size="lg"
                          className="mt-3 w-full"
                          aria-busy={(book.isPending && payWithCash) || undefined}
                          disabled={totalQty === 0 || book.isPending || salesClosed}
                          onClick={() => startBooking(true)}
                        >
                          {b('payAtVenue')}
                        </BrandButton>
                        <p className="mt-2 text-brand-meta text-brand-ink-3">
                          {b('payAtVenueHint')}
                        </p>
                      </>
                    )}
                  </>
                )}
                {terms.hasTerms && !salesClosed && <TermsAgreeNote onOpen={terms.open} />}
              </section>
            )}
          </div>
        </div>
      </div>

      <StickyContinue
        mode={
          event.ended
            ? 'hidden'
            : !session?.seatBased && !salesClosed && !dateSoldOut && totalQty > 0
              ? 'continue'
              : !eventSoldOut && futureSessions.length > 0
                ? 'jump'
                : 'hidden'
        }
        count={totalQty}
        total={quotedTotal}
        from={fromText && !event.isFree ? fromText : null}
        label={continueLabel}
        jumpLabel={sf('event.bookTickets')}
        pending={book.isPending && !payWithCash}
        disabled={book.isPending || blockedByPayments}
        onContinue={() => startBooking(false)}
      />

      {/*
        An ended event: upcoming events to go to instead (same organizer, then city, then
        category). Left out entirely when there is none.
      */}
      {event.ended && alternatives.data && alternatives.data.length > 0 ? (
        <section
          aria-labelledby="alternatives-heading"
          data-testid="event-ended-alternatives"
          className="mx-auto mt-20 max-w-6xl space-y-6 border-t border-brand-line px-4 pt-12 sm:px-6 lg:px-10"
        >
          <h2 id="alternatives-heading" className="font-brand-display text-brand-d2 text-brand-ink">
            {sf('event.endedAlternatives')}
          </h2>
          <div className="grid grid-cols-1 gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
            {alternatives.data.map((rec) => (
              <BrandEventCard key={rec.id} event={rec} />
            ))}
          </div>
        </section>
      ) : null}

      {/* You might also like — recommendations seeded by this event. */}
      {event.ended ? null : recommendations.isLoading ? (
        <section className="mx-auto mt-20 max-w-6xl space-y-4 px-gutter">
          <h2 className="font-brand-display text-brand-d2 text-brand-ink">
            {sf('event.recommendations')}
          </h2>
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <BrandSkeleton key={i} className="h-64 w-full" />
            ))}
          </div>
        </section>
      ) : recommendations.data && recommendations.data.length > 0 ? (
        <section className="mx-auto mt-20 max-w-6xl space-y-6 border-t border-brand-line px-4 pt-12 sm:px-6 lg:px-10">
          <h2 className="font-brand-display text-brand-d2 text-brand-ink">
            {sf('event.recommendations')}
          </h2>
          <div className="grid grid-cols-1 gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
            {recommendations.data.map((rec) => (
              <BrandEventCard key={rec.id} event={rec} />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/** The design's middle dot, drawn rather than typed: a separator, not a character. */
function Dot() {
  return <span aria-hidden className="inline-block h-1 w-1 shrink-0 rounded-full bg-current" />;
}
