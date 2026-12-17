'use client';

import { useQuery } from '@tanstack/react-query';
import { useParams } from 'next/navigation';
import { useRouter } from '@/i18n/navigation';
import { AssignAttendeeDialog } from '@/components/assign-attendee-dialog';
import { ShareDialog } from '@/components/share-dialog';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  Car,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  LifeBuoy,
  MapPin,
  Printer,
  Maximize2,
  Navigation,
  Repeat,
  ScanLine,
  Share2,
  UserPlus,
  Wallet,
  WifiOff,
} from 'lucide-react';
import {
  BRAND_FOCUS,
  BrandStatusPill,
  brandButtonClasses,
  eventTiming,
  googleDirectionsUrl,
  googleMapsUrl,
  groupWalletTickets,
  isTicketInactive,
  nextActiveIndex,
  pickInitialTicketIndex,
  useConnectivity,
  useToast,
  type BookingGroup,
  type BrandStatus,
  type SharePermissionValue,
  type WalletTicket,
} from '@eticketsgo/web-kit';
import { api, tokenStore } from '@/lib/api';
import { useFormat } from '@/lib/format';
import { ReferenceCode } from '@/components/reference-code';
import { EventDayMode } from '@/components/event-day-mode';
import { bookingShowCancelled, countsForDisplay, ticketActions } from '@/lib/cancelled-show-counts';
import { ShowCancelledNotice, ShowCancelledPill } from '@/components/show-cancelled-notice';
import { BRAND_EYEBROW, BRAND_LINK, useVenueWhen } from '@/components/booking-brand';
import {
  PASS_CAPS,
  PASS_OUTLINE,
  PassCard,
  PassFact,
  PassPerforation,
  PassPhoto,
  PassStage,
  PassTopBar,
  passDay,
  useStoredOffline,
} from '@/components/pass-brand';
import dynamic from 'next/dynamic';
import { BrandError } from '@/components/account-brand';
import { Placeholder as LoadingBlock } from '@/components/home/parts';
import { BrandEmpty, BrandPage } from '@/components/storefront-brand';
import { fetchWalletWithOffline, lastSyncedAt } from '@/lib/offline/sync';
import { Link } from '@/i18n/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useMounted } from '@/lib/use-mounted';
import { useStatusLabel } from '@/lib/status-label';
import { OnlineJoinPanel } from '@/components/online-join-panel';

/*
  ── A BOOKING'S TICKETS ON THE BRAND LAYER (docs/design/DESIGN-SYSTEM.md) ─────────────
  The page a buyer opens from My tickets and from the confirmation's "View tickets". The single
  ticket page (/account/tickets/<id>) moved to the stage and paper in #400; this one still had
  the old grey canvas, a blue Event Day button, blue chips and shadowed tiles, so the owner saw
  two different products side by side. It now follows that page: the booking on a stage band,
  the QR on white paper with its state as a word in a pill, and the actions as hairline buttons.
  The same tickets, the same order, the same actions and the same keyboard and swipe controls.
*/

/** A ticket's state as the brand's pill, as on the single ticket page. Words always. */
const TICKET_TONE: Record<string, BrandStatus> = {
  ACTIVE: 'positive',
  CHECKED_IN: 'info',
  TRANSFERRED: 'neutral',
  REFUNDED: 'neutral',
  CANCELLED: 'critical',
  VOID: 'critical',
};

/** The page's column: narrow, like a ticket, with the shell's gutters. */
const COLUMN = 'mx-auto max-w-2xl px-4 sm:px-6';

/** The pass's column on the dark page: a phone's width, and a little more from `sm`. */
const PASS_COLUMN = 'mx-auto max-w-md px-4 sm:max-w-lg';

// Lazy-loaded, as on the single ticket page: the wallet-pass buttons need a provider query and
// only render when one is configured.
const WalletPasses = dynamic(
  () => import('@/components/wallet-passes').then((m) => m.WalletPasses),
  { ssr: false, loading: () => null },
);

/** A quiet text control in the top row and under the actions: 44px tall, ink on hover. */
const QUIET_LINK = `inline-flex min-h-11 items-center gap-1.5 rounded-brand-control px-2 text-brand-ui font-medium text-brand-ink-2 transition-colors duration-150 hover:text-brand-gold-text ${BRAND_FOCUS}`;

/** This page's translator, in the shape the helpers below take it. */
type Translate = (key: string, values?: Record<string, string | number>) => string;

/*
  The "no QR" placeholder, drawn in the reader's language. It was an English module constant,
  so a French ticket whose barcode could not be drawn said "QR unavailable" inside the image.
*/
function qrFallback(title: string, hint: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return (
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220"><rect width="220" height="220" fill="#F6F2EA"/><text x="110" y="112" font-family="sans-serif" font-size="13" fill="#6A6359" text-anchor="middle">${esc(title)}</text><text x="110" y="134" font-family="sans-serif" font-size="10" fill="#6A6359" text-anchor="middle">${esc(hint)}</text></svg>`,
    )
  );
}

const SWIPE_THRESHOLD = 48;
const AUTO_ADVANCE_KEY = 'etg_auto_advance';

export default function BookingTicketsViewer() {
  /*
    Every word on this page comes from the catalogue. It was entirely English — "All tickets",
    "SHOW TIME", "Assign", "Not yet assigned" — and it is where the French confirmation page's
    "View tickets" lands, so a French buyer went from a French page to an English one (QA).
  */
  const b = useTranslations('storefront.bookingTickets');
  const statusLabel = useStatusLabel();
  const mounted = useMounted();
  const { bookingId } = useParams<{ bookingId: string }>();
  const router = useRouter();
  const toast = useToast();
  // Offline indicator derives from the browser hint AND real API-origin reachability (see web-kit's
  // connectivity model), so it stays correct after an offline reload where navigator.onLine is stale.
  const connectivity = useConnectivity();
  const online = connectivity.state === 'ONLINE' || connectivity.state === 'UNKNOWN';
  const qrFallbackUrl = useMemo(() => qrFallback(b('qrUnavailable'), b('qrUseTicketId')), [b]);

  useEffect(() => {
    if (!tokenStore.access) router.push(`/login?next=/account/bookings/${bookingId}/tickets`);
  }, [router, bookingId]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['wallet'],
    queryFn: fetchWalletWithOffline,
    // Not `typeof window`: that differs between the server and the first client render, which
    // is the React #418 QA saw on every load of this page. See useMounted.
    enabled: mounted && !!tokenStore.access,
  });
  // Last successful sync time — shown in Event Day Mode as "last verified".
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  useEffect(() => {
    lastSyncedAt().then(setSyncedAt);
  }, [data]);

  const group = useMemo(
    () => (data ? groupWalletTickets(data).find((g) => g.bookingId === bookingId) : undefined),
    [data, bookingId],
  );
  const tickets = useMemo(() => group?.tickets ?? [], [group]);

  // The event's public page, for the photo and the category on the pass. Optional: offline, or
  // for an event no longer listed, the pass draws the brand's mark and the kind of booking.
  const eventQ = useQuery({
    queryKey: ['event', group?.slug],
    queryFn: () => api.getEvent(group!.slug),
    enabled: !!group?.slug && online,
    retry: false,
    staleTime: 10 * 60 * 1000,
  });
  const event = eventQ.data;
  /*
    The join link of an online or hybrid event. The wallet does not carry it (it is cached on the
    device for offline use, and a link is not a thing to keep in a cache); the booking does, and
    only for a holder who is still entitled to it. Online only, like the photo above.
  */
  const joinQ = useQuery({
    queryKey: ['booking', bookingId, 'online-access'],
    queryFn: () => api.getBooking(bookingId),
    enabled:
      !!bookingId && online && !!event?.attendanceMode && event.attendanceMode !== 'IN_PERSON',
    retry: false,
    staleTime: 60 * 1000,
    select: (b) => b.onlineAccess ?? null,
  });
  const eventImage = event ? { variants: event.imageVariants, path: event.imagePath } : null;
  const wc = useTranslations('storefront.walletCard');
  const venueWhen = useVenueWhen();
  const { locale: formatLocale } = useFormat();
  const locale = formatLocale ?? 'en-IN';

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [eventDayOpen, setEventDayOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [sharePermission, setSharePermission] = useState<SharePermissionValue>('VIEW');
  const openShare = (permission: SharePermissionValue) => {
    setSharePermission(permission);
    setShareOpen(true);
  };
  const [autoAdvance, setAutoAdvance] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    try {
      setAutoAdvance(window.localStorage.getItem(AUTO_ADVANCE_KEY) === '1');
    } catch {
      /* ignore */
    }
  }, []);
  const toggleAutoAdvance = () => {
    setAutoAdvance((v) => {
      const next = !v;
      try {
        window.localStorage.setItem(AUTO_ADVANCE_KEY, next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  // Initialise selection: honour ?active=1, else first active / not-checked-in.
  useEffect(() => {
    if (tickets.length === 0) return;
    if (selectedId && tickets.some((t) => t.id === selectedId)) return;
    const wantActive =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('active') === '1';
    const activeIdx = tickets.findIndex((t) => t.status === 'ACTIVE');
    const idx = wantActive && activeIdx >= 0 ? activeIdx : pickInitialTicketIndex(tickets);
    setSelectedId(tickets[Math.max(0, idx)].id);
  }, [tickets, selectedId]);

  const index = Math.max(
    0,
    tickets.findIndex((t) => t.id === selectedId),
  );
  const current: WalletTicket | undefined = tickets[index];
  // "OFFLINE" in the top bar only when this ticket is in the device's saved wallet.
  const storedOffline = useStoredOffline(current?.id, syncedAt);

  /*
    TRANSFER on My tickets lands here with `?transfer=1`: the same Share dialog the pass's own
    TRANSFER button opens, on the first ticket of the booking that can be transferred. Once,
    so closing the dialog does not reopen it.
  */
  const transferHandled = useRef(false);
  useEffect(() => {
    if (transferHandled.current || tickets.length === 0) return;
    if (new URLSearchParams(window.location.search).get('transfer') !== '1') return;
    transferHandled.current = true;
    const target = tickets.find(isTransferable);
    if (!target) return;
    setSelectedId(target.id);
    setSharePermission('TRANSFER');
    setShareOpen(true);
  }, [tickets]);

  const goTo = useCallback(
    (next: number) => {
      if (tickets.length === 0) return;
      const clamped = Math.min(Math.max(next, 0), tickets.length - 1);
      setSelectedId(tickets[clamped].id);
    },
    [tickets],
  );

  // Auto-advance: when the selected ticket flips ACTIVE → CHECKED_IN on a data
  // refresh (organizer scanned it) and the option is on, move to the next active
  // ticket. Only fires on a real transition, so it never surprises the user.
  const prevStatuses = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    const prev = prevStatuses.current;
    if (autoAdvance && selectedId) {
      const sel = tickets.find((t) => t.id === selectedId);
      if (sel && prev.get(selectedId) === 'ACTIVE' && sel.status === 'CHECKED_IN') {
        const ni = nextActiveIndex(tickets, tickets.indexOf(sel));
        if (ni >= 0) setSelectedId(tickets[ni].id);
      }
    }
    prevStatuses.current = new Map(tickets.map((t) => [t.id, t.status]));
  }, [tickets, autoAdvance, selectedId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (eventDayOpen) return; // Event Day Mode owns keys while open
      if (e.key === 'ArrowRight') goTo(index + 1);
      else if (e.key === 'ArrowLeft') goTo(index - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goTo, index, eventDayOpen]);

  useEffect(() => {
    if (current) headingRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!group]);

  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    touchStart.current = { x: t.clientX, y: t.clientY };
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const start = touchStart.current;
    touchStart.current = null;
    if (!start) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy)) {
      goTo(dx < 0 ? index + 1 : index - 1);
    }
  };

  const jumpNextActive = useCallback(() => {
    const ni = nextActiveIndex(tickets, index);
    if (ni >= 0) setSelectedId(tickets[ni].id);
  }, [tickets, index]);

  /*
    Paper, for a door that reads rather than scans — and for anyone who would rather not hold
    up a phone with a dying battery in a queue.
  */
  const printHref = `/account/bookings/${bookingId}/tickets/print`;

  const backLink = (
    <button
      type="button"
      onClick={() => router.push('/account/tickets')}
      className={`-ml-2 ${QUIET_LINK}`}
    >
      <ArrowLeft className="h-4 w-4" aria-hidden /> {b('allTickets')}
    </button>
  );

  if (isError && !data)
    return (
      <BrandPage>
        <div className={`${COLUMN} space-y-6 pt-4 sm:pt-8`}>
          {backLink}
          <BrandError message={b('loadError')} onRetry={() => refetch()} />
        </div>
      </BrandPage>
    );

  if ((!mounted || isLoading) && !data)
    return (
      <BrandPage>
        <div className={`${COLUMN} space-y-6 pt-4 sm:pt-8`} aria-busy="true">
          {backLink}
          <LoadingBlock className="h-40 w-full" />
          <LoadingBlock className="h-[28rem] w-full" />
        </div>
      </BrandPage>
    );

  if (!group || !current)
    return (
      <BrandPage>
        <div className={`${COLUMN} space-y-6 pt-4 sm:pt-8`}>
          {backLink}
          <BrandEmpty
            title={b('notFoundTitle')}
            hint={b('notFoundHint')}
            action={
              <Link href="/account/tickets" className={brandButtonClasses('primary', 'md')}>
                {b('backToMyTickets')}
              </Link>
            }
          />
        </div>
      </BrandPage>
    );

  const timing = eventTiming(current.startsAt, Date.now());
  /*
    A cancelled show leaves the ticket ACTIVE until the refund runs, but it opens no gate and the
    API sends no code for it. It reads as unusable: greyed, said so, nothing to assign or pass on.
  */
  const showOff = current.showCancellation ?? null;
  const actions = ticketActions(current, isTransferable(current));
  const canAssign = actions.assignNow;
  const canTransfer = actions.transfer;
  const assignmentLine = attendeeLine(current, b);
  const showNextActive = tickets.some((t) => t.status === 'ACTIVE') && current.status !== 'ACTIVE';
  const inactive = isTicketInactive(current.status) || !!showOff;
  const seat = current.seatLabel;
  const when = venueWhen(current.startsAt, current.timezone ?? undefined);
  const shortDay = passDay(current.startsAt, current.timezone, locale);
  const seatText = seat ? b('seatLabel', { seat }) : null;
  const place = group.isMovie
    ? [group.cinemaName, group.screenName, seatText].filter(Boolean).join(' - ')
    : [group.venueName, seatText].filter(Boolean).join(' - ');
  const mapsQuery = group.isMovie
    ? [group.cinemaName, group.venueName].filter(Boolean).join(', ') || group.title
    : group.venueName || group.title;
  // The event's category from its public page; the kind of booking until (or unless) it loads.
  const category = event?.category ?? wc(group.isMovie ? 'badgeMovie' : 'badgeEvent');
  const facts = [
    { key: 'date', label: b('date'), value: shortDay },
    {
      // Doors only when the event has a doors time; the API has none today, so this is the
      // show's own time on the venue's clock, with its zone.
      key: 'time',
      label: b('time'),
      value: (
        <>
          <span className="tabular-nums">{when.time}</span>
          {when.zone && (
            <span className="block text-brand-meta font-normal text-brand-ink-3">{when.zone}</span>
          )}
        </>
      ),
    },
    ...(current.holderName
      ? [{ key: 'guest', label: b('guest'), value: current.holderName as ReactNode }]
      : []),
  ];

  return (
    <BrandPage>
      <PassStage>
        <PassTopBar storedOffline={storedOffline} />
        <section
          className={`${PASS_COLUMN} space-y-5 pt-3 sm:pt-5`}
          aria-label={b('sectionLabel', { title: group.title })}
        >
          {!online && (
            <p className="flex justify-center">
              <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-brand-caution-tint px-3 text-brand-meta font-semibold text-brand-caution">
                <WifiOff className="h-3.5 w-3.5" aria-hidden /> {b('offlineSaved')}
              </span>
            </p>
          )}

          <OnlineJoinPanel access={joinQ.data} />

          {/* Event Day Mode entry — prominent on event day, always available below */}
          <ShowCancelledNotice cancellation={showOff} />

          {timing.isEventDay && !showOff && (
            <button
              type="button"
              onClick={() => setEventDayOpen(true)}
              className={`${brandButtonClasses('primary', 'lg')} w-full`}
            >
              <Maximize2 className="h-4 w-4" aria-hidden /> {b('enterEventDayMode')}
            </button>
          )}

          {/* The ticket: one at a time, on paper. The QR on white, for the scanner, never tinted. */}
          <div style={{ touchAction: 'pan-y' }} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
            <PassCard>
              <PassPhoto image={eventImage} />
              <div className="px-5 pt-5 text-center sm:px-7">
                <p className={PASS_CAPS}>
                  {b('admitOne')}
                  <span aria-hidden> · </span>
                  <span className="sr-only">, </span>
                  {category}
                </p>
                <h1
                  ref={headingRef}
                  className="mt-2 text-balance font-brand-display text-brand-d3 text-brand-ink focus:outline-none"
                  tabIndex={-1}
                >
                  {group.title}
                </h1>
              </div>

              {/*
                ── WHAT A PERSON CHECKS WHEN NOBODY SCANS ──────────────────────────────
                Most Indian cinemas admit on a visual check: someone looks at the ticket, reads
                the screen and the seat, and waves you through. The barcode is the exception,
                not the rule. So the day, the time on the venue's clock and the guest are set
                large across the card, then screen and seat when the ticket has them.
              */}
              <dl
                className={`mx-5 mt-4 grid divide-x divide-brand-line border-y border-brand-line sm:mx-7 ${
                  facts.length === 3 ? 'grid-cols-3' : 'grid-cols-2'
                }`}
              >
                {facts.map((f) => (
                  <PassFact key={f.key} label={f.label}>
                    {f.value}
                  </PassFact>
                ))}
              </dl>
              {(group.screenName || seat) && (
                <dl className="mx-5 grid grid-cols-2 divide-x divide-brand-line border-b border-brand-line sm:mx-7">
                  {group.screenName && <PassFact label={b('screen')}>{group.screenName}</PassFact>}
                  {seat && (
                    <PassFact label={b('seat')}>
                      <span className="tabular-nums">{seat}</span>
                    </PassFact>
                  )}
                </dl>
              )}
              <dl className="mx-5 mt-3 flex flex-wrap justify-center gap-x-4 gap-y-1 text-brand-meta text-brand-ink-2 sm:mx-7">
                <div className="flex gap-1">
                  <dt className="text-brand-ink-3">{b('ticket')}:</dt>
                  <dd className="text-brand-ink">{current.ticketType}</dd>
                </div>
                {place && (
                  <div className="flex items-center gap-1.5">
                    <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <dt className="sr-only">{b('location')}</dt>
                    <dd>{place}</dd>
                  </div>
                )}
              </dl>

              <PassPerforation />

              <div
                role="group"
                aria-label={b('ticketOf', { index: index + 1, total: tickets.length })}
                aria-live="polite"
                className="flex flex-col items-center px-5 pb-6 text-center sm:px-7"
              >
                {tickets.length > 1 && (
                  <p className={`mb-3 ${BRAND_EYEBROW}`}>
                    {b('ticketOf', { index: index + 1, total: tickets.length })}
                  </p>
                )}
                {/* A cancelled show has no code: the fallback's "use the ticket ID" would mislead. */}
                {!showOff && (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      key={current.id}
                      // A vendor barcode the server cannot draw arrives as null: show the fallback.
                      src={current.qrDataUrl ?? qrFallbackUrl}
                      alt={b('qrAlt', { serial: current.serial })}
                      onError={(e) => {
                        const img = e.currentTarget;
                        if (img.src !== qrFallbackUrl) img.src = qrFallbackUrl;
                      }}
                      className={`h-56 w-56 rounded-brand-control border border-brand-line bg-white p-2 ${inactive ? 'opacity-40 grayscale' : ''}`}
                    />
                  </>
                )}

                {current.bookingRef && (
                  <p className="mt-4 text-brand-ui">
                    <span className="sr-only">{b('booking')}: </span>
                    {/* Quoted to staff and to support far more often than the serial is. */}
                    <ReferenceCode value={current.bookingRef} label={b('bookingReference')} />
                  </p>
                )}
                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                  {showOff ? (
                    <ShowCancelledPill scope={showOff.scope} />
                  ) : (
                    <BrandStatusPill status={TICKET_TONE[current.status] ?? 'neutral'}>
                      {statusLabel('ticket', current.status)}
                    </BrandStatusPill>
                  )}
                  <span className="font-mono text-brand-meta text-brand-ink-3">
                    {current.serial}
                  </span>
                </div>
                {!inactive && (
                  <p className="mt-3 text-brand-ui font-semibold text-brand-ink-3">
                    {b('brighten')}
                  </p>
                )}

                {assignmentLine && (
                  <p className="mt-3 text-brand-meta font-medium text-brand-ink-2">
                    {assignmentLine}
                  </p>
                )}

                {inactive && !showOff && (
                  <p className="mt-3 max-w-xs text-brand-meta text-brand-ink-2">
                    {b('inactive', {
                      status: statusLabel('ticket', current.status).toLowerCase(),
                    })}
                  </p>
                )}

                <Link
                  href={`/account/tickets/${current.id}`}
                  className={`mt-3 inline-flex min-h-11 items-center text-brand-ui ${BRAND_LINK}`}
                >
                  {b('fullDetails')}
                </Link>
              </div>

              {tickets.length > 1 && (
                <div className="flex items-center justify-between gap-2 border-t border-brand-line p-2 sm:p-3">
                  <button
                    type="button"
                    onClick={() => goTo(index - 1)}
                    disabled={index === 0}
                    aria-label={b('previousTicket')}
                    className={brandButtonClasses('quiet', 'md')}
                  >
                    <ChevronLeft className="h-4 w-4" aria-hidden /> {b('prev')}
                  </button>
                  {showNextActive && (
                    <button
                      type="button"
                      onClick={jumpNextActive}
                      className={`${brandButtonClasses('secondary', 'md')} px-3`}
                    >
                      <ScanLine className="h-4 w-4" aria-hidden /> {b('nextActiveQr')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => goTo(index + 1)}
                    disabled={index === tickets.length - 1}
                    aria-label={b('nextTicket')}
                    className={brandButtonClasses('quiet', 'md')}
                  >
                    {b('next')} <ChevronRight className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              )}
            </PassCard>
          </div>

          {/*
            ADD TO WALLET and TRANSFER, outlined on the ink. Each only when it would work today:
            a wallet pass when a provider is configured and the ticket is active, a transfer when
            this person holds an active ticket to a show that has not ended (the server's rule
            for a transfer link). TRANSFER opens the same Share dialog, on "Transfer ownership".
          */}
          <div className="grid grid-cols-1 gap-3 empty:hidden min-[22.5em]:grid-cols-2 [&>*:only-child]:col-span-full">
            {!showOff && (
              <WalletPasses ticketId={current.id} ticketStatus={current.status} variant="pass" />
            )}
            {canTransfer && (
              <button type="button" onClick={() => openShare('TRANSFER')} className={PASS_OUTLINE}>
                <Repeat className="h-4 w-4" aria-hidden /> {b('transfer')}
              </button>
            )}
          </div>

          {/* The booking: how many tickets and how many are in. */}
          <GroupHeader group={group} />

          {/* Quick actions */}
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
            {/* Nothing that hands on a cancelled show's ticket (see `ticketActions`). */}
            {actions.share && (
              <QuickAction
                icon={Share2}
                label={b('actionShare')}
                onClick={() => openShare('VIEW')}
              />
            )}
            {actions.assign && (
              <QuickAction
                icon={UserPlus}
                label={b('actionAssign')}
                onClick={() =>
                  canAssign
                    ? setAssignOpen(true)
                    : toast.push(
                        current.status === 'ACTIVE' ? b('assignOwnerOnly') : b('assignClosed'),
                        'info',
                      )
                }
              />
            )}
            {/*
              The PDF is the print sheet, saved. It called `window.print()` on THIS page, which
              printed the site header and bottom navigation over the QR and named the file after
              the site's tagline. The sheet has no chrome, one ticket per page, and a real name.
            */}
            <QuickAction
              icon={Download}
              label={b('actionPdf')}
              onClick={() => router.push(printHref)}
            />
            {/* No pass for a ticket that cannot be used (the API refuses one too). */}
            {actions.wallet && (
              <QuickAction
                icon={Wallet}
                label={b('actionWallet')}
                onClick={() => toast.push(b('walletPassesSoon'), 'info')}
              />
            )}
            <QuickAction
              icon={Navigation}
              label={b('actionDirections')}
              href={googleDirectionsUrl(mapsQuery)}
            />
            <QuickAction
              icon={Car}
              label={b('actionParking')}
              href={googleMapsUrl(`parking near ${mapsQuery}`)}
            />
          </div>
          <div className="-mt-2 flex flex-wrap items-center justify-between gap-x-3">
            {/* Event Day Mode is the ticket held up at the door: nothing to hold up here. */}
            {!showOff ? (
              <button
                type="button"
                onClick={() => setEventDayOpen(true)}
                className={`-ml-2 ${QUIET_LINK}`}
              >
                <Maximize2 className="h-4 w-4" aria-hidden /> {b('eventDayMode')}
              </button>
            ) : (
              <span />
            )}
            {/*
              Paper, for a door that reads rather than scans, and for anyone who would rather
              not hold up a phone with a dying battery in a queue.
            */}
            <Link href={printHref} className={QUIET_LINK}>
              <Printer className="h-4 w-4" aria-hidden /> {b('print')}
            </Link>
            <Link href="/help" className={`-mr-2 ${QUIET_LINK}`}>
              <LifeBuoy className="h-4 w-4" aria-hidden /> {b('support')}
            </Link>
          </div>

          {/* Ticket strip + auto-advance */}
          {tickets.length > 1 && (
            <div>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p className={BRAND_EYEBROW}>{b('allInBooking')}</p>
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-brand-ui text-brand-ink-2">
                  <input
                    type="checkbox"
                    checked={autoAdvance}
                    onChange={toggleAutoAdvance}
                    className={`h-5 w-5 rounded accent-brand-ink ${BRAND_FOCUS}`}
                  />
                  {b('autoAdvance')}
                </label>
              </div>
              <TicketStrip
                tickets={tickets}
                index={index}
                onSelect={goTo}
                isMovie={group.isMovie}
              />
            </div>
          )}
        </section>
      </PassStage>

      {eventDayOpen && !showOff && (
        <EventDayMode
          group={group}
          tickets={tickets}
          index={index}
          onNavigate={goTo}
          onExit={() => setEventDayOpen(false)}
          online={online}
          syncedAt={syncedAt}
        />
      )}

      <AssignAttendeeDialog
        ticket={current}
        open={assignOpen}
        onClose={() => setAssignOpen(false)}
      />

      <ShareDialog
        ticket={current}
        open={shareOpen}
        initialPermission={sharePermission}
        onClose={() => setShareOpen(false)}
      />
    </BrandPage>
  );
}

/**
 * Whether this person can transfer this ticket today: they hold it, it is active, and the show
 * goes ahead and has not ended. The same conditions the server checks before it makes a transfer link.
 */
function isTransferable(t: WalletTicket): boolean {
  return (
    t.status === 'ACTIVE' &&
    !t.showCancellation &&
    t.ownedByViewer !== false &&
    !t.transferred &&
    eventTiming(t.startsAt, Date.now()).phase !== 'ended'
  );
}

/** Human line describing who a ticket is assigned to, from the viewer's angle. */
function attendeeLine(t: WalletTicket, b: Translate): string | null {
  const status = t.assignmentStatus;
  if (!status || status === 'UNASSIGNED')
    return t.ownedByViewer === false ? null : b('notAssigned');
  if (t.assignedToViewer && !t.ownedByViewer) return b('yours');
  const name = t.attendeeName || b('anAttendee');
  if (status === 'INVITED') return b('invitationSent', { name });
  if (status === 'ACCEPTED') return b('claimedBy', { name });
  if (status === 'ASSIGNED') return b('assignedTo', { name });
  if (status === 'DECLINED') return b('invitationDeclined');
  return null;
}

/**
 * The booking on a stage band, as the single ticket page opens: the title in the display
 * face, how many tickets and the reference, then check-in progress and a count per state.
 */
function GroupHeader({ group }: { group: BookingGroup }) {
  const b = useTranslations('storefront.bookingTickets');
  const locale = useLocale();
  // A cancelled show's tickets still say ACTIVE: counted as cancelled, as the app shows them.
  const counts = countsForDisplay(group.counts, group.tickets);
  const showOff = bookingShowCancelled(group.tickets);
  /*
    Singular or plural by the reader's language, because French agrees the word with the
    count ("1 actif", "2 actifs") where English does not. Each label is shown beside its number
    rather than inside a sentence, so the form is chosen here instead of in an ICU message.
  */
  const plural = new Intl.PluralRules(locale);
  const form = (n: number) => (plural.select(n) === 'one' ? 'one' : 'other');
  const segments: { key: string; n: number; tone: string }[] = [
    { key: 'active', n: counts.active, tone: 'text-brand-positive' },
    { key: 'checkedIn', n: counts.checkedIn, tone: 'text-brand-info' },
    { key: 'transferred', n: counts.transferred, tone: 'text-brand-ink-2' },
    { key: 'refunded', n: counts.refunded, tone: 'text-brand-critical' },
    { key: 'cancelled', n: counts.cancelled, tone: 'text-brand-critical' },
  ].filter((s) => s.n > 0);
  // Composed here: web-kit's `checkInProgress` is an English sentence.
  const progress = b('checkInProgress', { checkedIn: counts.checkedIn, total: counts.total });
  // Nobody is coming in to a cancelled show: no "1 remaining".
  const showProgress = counts.total > 1 && !showOff;

  return (
    <header
      data-brand-tone="stage"
      className="overflow-hidden rounded-brand-card border border-brand-line bg-brand-canvas text-brand-ink"
    >
      <div className="p-5 sm:p-6">
        <p className="flex flex-wrap items-center gap-x-2 text-brand-eyebrow uppercase text-brand-ink-2">
          <span>{b('ticketCount', { count: counts.total })}</span>
          <span aria-hidden>-</span>
          <span className="font-mono normal-case tracking-normal">{group.bookingRef}</span>
        </p>
        {/* The page's heading is the title on the ticket above; this names the booking. */}
        <h2 className="mt-2 text-balance font-brand-display text-brand-card text-brand-ink">
          {group.title}
        </h2>
      </div>

      {(showProgress || segments.length > 0) && (
        <div className="space-y-3 border-t border-brand-line px-5 py-4 sm:px-6">
          {/* Check-in progress: dots (never colour alone — filled vs hollow) */}
          {showProgress && (
            <div>
              <div className="mb-2 flex items-center justify-between gap-3 text-brand-meta text-brand-ink-2">
                <span>{progress}</span>
                <span>{b('remaining', { count: counts.total - counts.checkedIn })}</span>
              </div>
              <div className="flex flex-wrap gap-1.5" role="img" aria-label={progress}>
                {group.tickets.map((t) => (
                  <span
                    key={t.id}
                    className={`h-2.5 w-2.5 rounded-full ${
                      t.status === 'CHECKED_IN'
                        ? 'bg-brand-info'
                        : t.status === 'ACTIVE'
                          ? 'bg-brand-positive'
                          : 'border border-brand-line-strong bg-transparent'
                    }`}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Status summary — text + count, icon-independent (never hide any bucket) */}
          {segments.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {segments.map((s) => (
                <li
                  key={s.key}
                  className="inline-flex h-7 items-center gap-1.5 rounded-full border border-brand-line-strong px-3 text-brand-meta font-medium"
                >
                  <span className={`font-semibold tabular-nums ${s.tone}`}>{s.n}</span>
                  <span className="text-brand-ink-2">{b(`segment.${s.key}.${form(s.n)}`)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </header>
  );
}

/** Numbered ticket strip: seat/index chips with a check mark for checked-in. */
function TicketStrip({
  tickets,
  index,
  onSelect,
  isMovie,
}: {
  tickets: WalletTicket[];
  index: number;
  onSelect: (i: number) => void;
  isMovie: boolean;
}) {
  const b = useTranslations('storefront.bookingTickets');
  const statusLabel = useStatusLabel();
  return (
    <ul className="flex flex-wrap gap-2" aria-label={b('stripLabel')}>
      {tickets.map((t, i) => {
        const selected = i === index;
        const dim = isTicketInactive(t.status);
        const checkedIn = t.status === 'CHECKED_IN';
        const label = t.seatLabel ?? `${i + 1}`;
        return (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => onSelect(i)}
              aria-current={selected ? 'true' : undefined}
              aria-label={[
                b('chipTicket', { index: i + 1 }),
                t.seatLabel ? b('chipSeat', { seat: t.seatLabel }) : null,
                isMovie ? null : t.ticketType,
                statusLabel('ticket', t.status).toLowerCase(),
              ]
                .filter(Boolean)
                .join(', ')}
              // 44px tall for a thumb; selected is ink with paper text, so it reads in greyscale.
              className={`inline-flex h-11 min-w-[3rem] items-center justify-center gap-1 rounded-full px-4 text-brand-ui font-medium tabular-nums transition-colors duration-150 ${BRAND_FOCUS} ${
                selected
                  ? 'bg-brand-action text-brand-on-action'
                  : 'border border-brand-line-strong bg-brand-surface text-brand-ink hover:border-brand-ink-3'
              } ${dim ? 'opacity-50' : ''}`}
            >
              {/* An icon, not a check-mark character: some devices have no glyph for it. */}
              {checkedIn && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />}
              {label}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** One of the six actions: a hairline tile, icon over word, the whole tile the target. */
function QuickAction({
  icon: Icon,
  label,
  onClick,
  href,
}: {
  icon: typeof Share2;
  label: string;
  onClick?: () => void;
  href?: string;
}) {
  const cls = `flex min-h-[4.5rem] flex-col items-center justify-center gap-1.5 rounded-brand-control border border-brand-line-strong bg-brand-surface px-2 py-3 text-center text-brand-meta font-semibold text-brand-ink transition-colors duration-150 hover:border-brand-ink-3 hover:bg-brand-sunken ${BRAND_FOCUS}`;
  const inner = (
    <>
      <Icon className="h-4 w-4" aria-hidden />
      {label}
    </>
  );
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className={cls}>
      {inner}
    </a>
  ) : (
    <button type="button" onClick={onClick} className={cls}>
      {inner}
    </button>
  );
}
