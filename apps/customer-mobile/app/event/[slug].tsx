import { FollowButton } from '@/features/following/follow-button';
import { useMemo, useRef, useState } from 'react';
import { Linking, Pressable, ScrollView, Share, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { BookingBar } from '@/components/booking-bar';
import { EmptyState, ErrorState, OfflineBanner, Skeleton } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { activeLocale, useLocale, useT } from '@/i18n';
import { palette } from '@/theme';
import { Button, Card, Eyebrow, GoldRule, IconButton, Separator, Text, haptics } from '@/ui';
import {
  formatDate,
  formatEventWhen,
  formatMoney,
  formatShortDate,
  formatShortTime,
  formatTag,
  dateParts,
} from '@/services/locale';
import { webUrl } from '@/services/legal';
import { isEventUnavailable } from '@/services/errors';
import { useEvent } from '@/features/events/api';
import {
  addOnCount,
  addOnLines,
  addOnMax,
  addOnPriceText,
  addOnSubtotalMinor,
  allInNoteExtrasText,
  useAddOns,
  type PublicAddOn,
} from '@/features/events/add-ons';
import {
  bundleCount,
  bundleIncludesText,
  bundleLines,
  bundleMax,
  bundlePriceText,
  bundleSaveText,
  bundleSubtotalMinor,
  useBundles,
  type PublicBundle,
} from '@/features/events/bundles';
import { useQuote } from '@/features/checkout/api';
import { SaveEventButton } from '@/features/saved/save-button';
import { startedNoRefundText, onNowText } from '@/features/events/sales-window';
import {
  availabilityBadgeText,
  type AvailabilityBadge,
} from '@/features/events/availability-badge';
import { QuantityStepper } from '@/features/events/quantity-stepper';
import { EventPicture } from '@/features/events/event-picture';
import { ContentLabelPill } from '@/features/events/content-label';
import {
  hasTicketOnSale,
  isOnSale,
  type EventDetail,
  type EventSession,
  type TicketType,
} from '@/features/events/schema';
import { requiresSeatSelection, splitSeatedTicketTypes } from '@/features/events/seating';
import {
  allInNoteText,
  priceAtCheckoutText,
  fromTicketMinor,
  isAllIn,
  bookingBarTotal,
  preQuoteTotalMinor,
  ticketPrice,
} from '@/features/pricing/price-display';
import { eventPlace, isOnlineOnly } from '@/features/events/event-place';
import {
  endedBrowseText,
  endedMessage,
  endedTitleText,
  isEventEnded,
  notOnSaleYetText,
} from '@/features/events/event-status';

/**
 * Event page and ticket selection, laid out as the storefront's event page on a phone: the
 * title block, the picture, the facts grid, the story, then "Choose your tickets", with a
 * sticky booking bar.
 *
 * The figure in the bar is the server's quote for the chosen tickets (fees and taxes included),
 * as on the website. Until it arrives it is the pre-quote figure (all-in per ticket in the US,
 * the face subtotal elsewhere), labelled as such.
 */
export default function EventDetailScreen() {
  const t = useT();
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const router = useRouter();
  const online = useOnline();
  const { data: event, isPending, isError, error, refetch } = useEvent(slug ?? '');
  const scroll = useRef<ScrollView>(null);
  const [panelY, setPanelY] = useState(0);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [addOnQty, setAddOnQty] = useState<Record<string, number>>({});
  const [bundleQty, setBundleQty] = useState<Record<string, number>>({});

  /*
    An event that has ENDED offers nothing to buy: no date, no ticket picker, no booking bar.
    It used to fall into the "no sessions" branch and read "not on sale yet", as if tickets
    were still to come. The website says "This event has ended"; so does the app.
  */
  const ended = !!event && isEventEnded(event);

  const session: EventSession | undefined = useMemo(() => {
    if (!event?.sessions.length || ended) return undefined;
    return event.sessions.find((s) => s.id === sessionId) ?? event.sessions[0];
  }, [event, sessionId, ended]);

  // Every ticket on this date is gone (not for seat-based dates): bundles are hidden, as on the website.
  const dateSoldOut =
    !!session &&
    !session.seatBased &&
    session.ticketTypes.length > 0 &&
    session.ticketTypes.every((tt) => tt.available <= 0);

  const selected = useMemo(
    () =>
      (session?.ticketTypes ?? [])
        .map((tt) => ({ type: tt, qty: quantities[tt.id] ?? 0 }))
        .filter((r) => r.qty > 0),
    [session, quantities],
  );

  /**
   * Booked by choosing seats is a fact about the session, not the kind of event: a seated
   * theatre show is an EVENT. The server's `seatBased` answers; only an older API without it
   * falls back to the experience type.
   */
  const reservedSeating = requiresSeatSelection(session, event?.experienceType);
  /*
    A seated session sells its named seats on the map and its standing zones here, by quantity,
    as the website's event page does. Only zones get a stepper; a session with no seat
    categories (zones only) has no map to go to.
  */
  const seated = useMemo(
    () => (reservedSeating ? splitSeatedTicketTypes(session?.ticketTypes ?? []) : null),
    [reservedSeating, session],
  );
  const hasSeatMap = !seated || seated.seats.length > 0;
  const sessionOnNow = session
    ? onNowText(session, (v) => formatShortTime(v, event?.timeZone ?? undefined))
    : null;

  /*
    Add-ons (parking, merchandise, upgrades), as on the website. Not offered for a seated
    session: its seats are chosen on the seat map, which has no add-on step.
  */
  const addOnsQuery = useAddOns(event?.id, !!event && !ended && !reservedSeating);
  const addOns = useMemo<PublicAddOn[]>(() => addOnsQuery.data ?? [], [addOnsQuery.data]);
  const chosenAddOns = useMemo(() => addOnLines(addOns, addOnQty), [addOns, addOnQty]);
  const addOnUnits = addOnCount(chosenAddOns);
  // Bundles ("Bundles & deals"): same gate and rules as add-ons, and as the website.
  const bundlesQuery = useBundles(event?.id, !!event && !ended && !reservedSeating);
  const bundles = useMemo<PublicBundle[]>(() => bundlesQuery.data ?? [], [bundlesQuery.data]);
  const chosenBundles = useMemo(() => bundleLines(bundles, bundleQty), [bundles, bundleQty]);
  const bundleUnits = bundleCount(chosenBundles);

  const ticketQty = selected.reduce((n, r) => n + r.qty, 0);
  const totalQty = ticketQty + addOnUnits + bundleUnits;
  // Face subtotal: only for the payment-setup rule below. What the buyer SEES is displayTotalMinor.
  const extrasFaceMinor =
    addOnSubtotalMinor(addOns, addOnQty) + bundleSubtotalMinor(bundles, bundleQty);
  const subtotalMinor =
    selected.reduce((n, r) => n + r.type.priceMinor * r.qty, 0) + extrasFaceMinor;
  // #785: in an all-in market (the US) the figures shown are all-in per ticket; else as before.
  const priceMode = event?.priceDisplayMode;
  const allIn = isAllIn(priceMode);
  const fallbackTotalMinor = preQuoteTotalMinor(
    selected.map((r) => ({
      priceMinor: r.type.priceMinor,
      allInPriceMinor: r.type.allInPriceMinor,
      quantity: r.qty,
    })),
    priceMode,
    // An add-on or bundle has no all-in price: in an all-in market this makes the stand-in "no number".
    extrasFaceMinor,
  );
  /*
    The cart's real total, priced by the server as the website does. Multiplying the one-ticket
    all-in price counted per-order fees once per ticket ($27.38 shown, $26.05 charged on QA).
    The multiplied figure is only a stand-in while the quote loads or if it fails; it is never
    lower than the charge. Seated sessions price their seats on the seat map instead.
  */
  /*
    A free event has no fees to quote, UNLESS the cart holds a (possibly paid) add-on or bundle:
    then the cart is quoted like any other and the server says what is charged.
  */
  const hasExtras = chosenAddOns.length + chosenBundles.length > 0;
  const skipQuote = reservedSeating || (event?.isFree === true && !hasExtras);
  const quoteItems = useMemo(
    () => (skipQuote ? [] : selected.map((r) => ({ ticketTypeId: r.type.id, quantity: r.qty }))),
    [selected, skipQuote],
  );
  // staleTime 0, as on the website: a price from 30 s ago must not show as current.
  const quoteAddOns = useMemo(() => (skipQuote ? [] : chosenAddOns), [skipQuote, chosenAddOns]);
  const quoteBundles = useMemo(() => (skipQuote ? [] : chosenBundles), [skipQuote, chosenBundles]);
  const quote = useQuote(session?.id, quoteItems, null, {
    staleTime: 0,
    addOns: quoteAddOns,
    bundles: quoteBundles,
  });
  const bar = bookingBarTotal({
    quotedTotalMinor: quote.data && !quote.isFetching ? quote.data.fees.totalMinor : null,
    fallbackTotalMinor,
    mode: priceMode,
  });
  const displayTotalMinor = bar.minor;
  /*
    The organizer has not finished payment setup. The API refuses the payment, and the app
    used to find out only at "Pay", after holding the seats ("Something went wrong"). Said on
    the page instead, as on the website; free tickets can still be booked.
  */
  const paidNotOnSale = !!event && !ended && !event.isFree && event.paidSalesReady === false;
  // A free event's paid add-on or bundle is a paid sale too: subtotal > 0 only when something costs.
  const blockedByPayments =
    !!event && !ended && event.paidSalesReady === false && subtotalMinor > 0;
  // The event's own currency; never assumed (formatMoney prints a dash without one).
  const currency = session?.ticketTypes[0]?.currency ?? null;
  const fromMinor = useMemo(() => {
    return fromTicketMinor((session?.ticketTypes ?? []).filter(isOnSale), priceMode);
  }, [session, priceMode]);

  if (isPending) return <EventSkeleton />;

  if (isError || !event) {
    const gone = isEventUnavailable(error);
    return (
      <Screen>
        <Stack.Screen options={{ headerShown: false }} />
        <TopBar />
        {gone ? (
          <EmptyState
            icon="calendar-outline"
            title={t('mobileEvents.event.unavailableTitle')}
            message={t('mobileEvents.event.unavailableMessage')}
          />
        ) : (
          <ErrorState
            title={t('mobileEvents.event.loadErrorTitle')}
            message={
              online ? t('mobileEvents.common.tryAgain') : t('mobileEvents.common.offlineTryAgain')
            }
            onRetry={() => void refetch()}
          />
        )}
      </Screen>
    );
  }

  const tz = event.timeZone ?? undefined;
  const toTickets = () => scroll.current?.scrollTo({ y: Math.max(panelY - 12, 0), animated: true });

  const goToCheckout = () => {
    if (!session) return;
    router.push({
      pathname: '/checkout',
      params: {
        eventId: event.id,
        sessionId: session.id,
        slug: event.slug,
        // Serialised because route params are strings; checkout re-reads prices from the API.
        items: JSON.stringify(selected.map((r) => ({ ticketTypeId: r.type.id, quantity: r.qty }))),
        ...(chosenAddOns.length ? { addOns: JSON.stringify(chosenAddOns) } : {}),
        ...(chosenBundles.length ? { bundles: JSON.stringify(chosenBundles) } : {}),
      },
    });
  };
  const goToSeats = () => {
    if (!session) return;
    router.push({ pathname: '/session/[id]/seats', params: { id: session.id, slug: event.slug } });
  };

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar
        right={
          <View className="flex-row items-center gap-2">
            <SaveEventButton eventId={event.id} />
            <IconButton
              icon="share-outline"
              accessibilityLabel={t('mobileEvents.event.share')}
              tone="outlined"
              size={20}
              onPress={() => void shareEvent(event)}
            />
          </View>
        }
      />
      {!online ? <OfflineBanner /> : null}

      <ScrollView
        ref={scroll}
        contentContainerClassName="pb-10"
        showsVerticalScrollIndicator={false}
      >
        <TitleBlock event={event} session={session} fromMinor={fromMinor} currency={currency} />

        <View className="px-4">
          <EventPicture event={event} use="banner" fallback={null} className="rounded-card" />
        </View>

        {session ? <FactsGrid event={event} session={session} /> : null}

        {event.description ? (
          <View className="gap-3 px-4 pt-8">
            <Text variant="d2" accessibilityRole="header">
              {t('storefront.event.about')}
            </Text>
            <Text variant="body" tone="secondary">
              {event.description}
            </Text>
          </View>
        ) : null}

        {event.artists && event.artists.length > 0 ? (
          <View className="gap-2 px-4 pt-8">
            <Eyebrow>{t('mobileEvents.event.lineUp')}</Eyebrow>
            <Text variant="body">{event.artists.map((a) => a.name).join(', ')}</Text>
          </View>
        ) : null}

        <View className="gap-4 px-4 pt-8">
          <Separator />
          {isOnlineOnly(event) ? (
            // An online event's venue is a placeholder for the stream: no address, no map.
            <View className="gap-1.5">
              <Eyebrow>{t('mobileEvents.event.where')}</Eyebrow>
              <Text variant="card">{t('common.online')}</Text>
            </View>
          ) : (
            <View className="gap-1.5">
              <Eyebrow>{t('storefront.event.venueHeading')}</Eyebrow>
              <Text variant="card">{event.venue.name}</Text>
              <Text variant="ui" tone="secondary">
                {venueLine(event)}
              </Text>
              {event.attendanceMode === 'HYBRID' ? (
                <Text variant="ui" tone="secondary">
                  {t('mobileEvents.event.joinOnlineToo')}
                </Text>
              ) : null}
              <Button
                label={t('storefront.event.getDirections')}
                variant="secondary"
                icon="navigate-outline"
                fullWidth={false}
                className="mt-2"
                onPress={() => void openDirections(event)}
              />
            </View>
          )}
          <Separator />
          <View className="gap-1.5">
            <Eyebrow>{t('storefront.event.organizerHeading')}</Eyebrow>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={t('mobileEvents.event.organizerLink', {
                name: event.organizer.name,
              })}
              onPress={() => {
                haptics.tap();
                router.push({ pathname: '/organizer/[id]', params: { id: event.organizer.id } });
              }}
              className="flex-row items-center gap-1.5 self-start"
              style={{ minHeight: 44 }}
            >
              <Text variant="card" className="underline">
                {event.organizer.name}
              </Text>
              {event.organizer.verified ? (
                <Ionicons
                  name="checkmark-circle"
                  size={17}
                  color={palette.positive}
                  accessibilityLabel={t('storefront.event.organizerVerified')}
                />
              ) : null}
            </Pressable>
            <View className="pt-1.5">
              <FollowButton
                organizationId={event.organizer.id}
                organizationName={event.organizer.name}
                source="EVENT_PAGE"
              />
            </View>
          </View>
          {event.refundPolicy ? (
            <>
              <Separator />
              <View className="gap-1.5">
                <Eyebrow>{t('mobileEvents.event.refunds')}</Eyebrow>
                <Text variant="ui" tone="secondary">
                  {event.refundPolicy}
                </Text>
              </View>
            </>
          ) : null}
          {event.termsAndConditions ? (
            <>
              <Separator />
              <View className="gap-1.5">
                <Eyebrow>{t('common.footer.links.terms')}</Eyebrow>
                <Text variant="ui" tone="secondary">
                  {event.termsAndConditions}
                </Text>
              </View>
            </>
          ) : null}
        </View>

        {ended ? (
          <View className="px-4 pt-10">
            <Card className="items-center gap-3 p-5">
              <Text variant="d3" accessibilityRole="header" className="text-center">
                {endedTitleText()}
              </Text>
              <Text variant="ui" tone="secondary" className="text-center">
                {endedMessage(event.endedAt, (v) => formatDate(v, tz))}
              </Text>
              <Button
                label={endedBrowseText()}
                size="lg"
                className="mt-2"
                onPress={() => router.push('/(tabs)')}
              />
            </Card>
          </View>
        ) : (
          <View className="px-4 pt-10" onLayout={(e) => setPanelY(e.nativeEvent.layout.y)}>
            <Card className="gap-5 p-5">
              <View className="items-center gap-1.5">
                <Eyebrow>{t('storefront.event.reservation')}</Eyebrow>
                <Text variant="d3" accessibilityRole="header" className="text-center">
                  {reservedSeating && hasSeatMap
                    ? t('storefront.event.seatedHeading')
                    : t('storefront.event.chooseTickets')}
                </Text>
                {session ? (
                  <Text variant="meta" tone="secondary" className="text-center">
                    {formatEventWhen(session.startsAt, tz)} - {eventPlace(event).name}
                  </Text>
                ) : null}
              </View>

              {sessionOnNow ? (
                /*
                  A running session of an event that keeps selling while it runs. Said before
                  anybody pays: a ticket bought now is past every refund cut-off.
                */
                <View accessibilityRole="summary" className="gap-1 rounded-control bg-sunken p-3">
                  <Text variant="uiStrong">{sessionOnNow}</Text>
                  <Text variant="meta" tone="secondary">
                    {startedNoRefundText()}
                  </Text>
                </View>
              ) : null}

              {paidNotOnSale ? (
                <View accessibilityRole="summary" className="gap-1 rounded-control bg-sunken p-3">
                  <Text variant="uiStrong">{t('storefront.event.paidNotOnSaleTitle')}</Text>
                  <Text variant="meta" tone="secondary">
                    {t('storefront.event.paidNotOnSaleHint')}
                  </Text>
                </View>
              ) : null}

              {event.sessions.length === 0 ? (
                <Text variant="ui" tone="secondary" className="text-center">
                  {notOnSaleYetText()}
                </Text>
              ) : (
                <>
                  {event.sessions.length > 1 ? (
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerClassName="gap-2"
                    >
                      {event.sessions.map((s) => (
                        <DateTile
                          key={s.id}
                          startsAt={s.startsAt}
                          badge={s.availabilityBadge}
                          timeZone={tz}
                          selected={session?.id === s.id}
                          onPress={() => {
                            setSessionId(s.id);
                            // Ticket-type ids differ per session, so a selection cannot carry over.
                            setQuantities({});
                          }}
                        />
                      ))}
                    </ScrollView>
                  ) : null}

                  {seated && session ? (
                    /*
                    Reserved seating: the ticket types are price CATEGORIES. A stepper would let
                    someone choose "3 Premium" without choosing which three, and the API requires
                    seat ids for a seated session, so seats are picked on the seat map.
                  */
                    <View className="gap-3">
                      {seated.seats.map((tt, i) => (
                        <View key={tt.id}>
                          {i > 0 ? <Separator /> : null}
                          <View className="flex-row items-center justify-between py-2">
                            {/* The organizer's availability badge, as the website shows it on
                                seat categories ("Only 4 left" / "Filling fast"). */}
                            <View className="flex-1 gap-1">
                              <Text variant="card">{tt.name}</Text>
                              {availabilityBadgeText(tt.availabilityBadge) ? (
                                <Text
                                  variant="eyebrow"
                                  tone={
                                    tt.availabilityBadge?.kind === 'FEW_LEFT' ? 'danger' : 'gold'
                                  }
                                >
                                  {availabilityBadgeText(tt.availabilityBadge)}
                                </Text>
                              ) : null}
                            </View>
                            {allIn ? (
                              <TicketPriceText ticketType={tt} mode={priceMode} />
                            ) : (
                              // India and every itemised market: exactly as before #785.
                              <Text variant="body" className="font-semibold" tabular>
                                {formatMoney(tt.priceMinor, tt.currency)}
                              </Text>
                            )}
                          </View>
                        </View>
                      ))}
                      {allIn ? (
                        <Text variant="meta" tone="muted">
                          {allInNoteText()}
                        </Text>
                      ) : null}
                      {seated.seats.length > 0 ? (
                        <>
                          <Text variant="meta" tone="muted">
                            {t('storefront.event.seatedLead')}
                          </Text>
                          {/* As on the website: the map link sits beside any standing zones. */}
                          <Button
                            label={t('storefront.event.chooseSeats')}
                            variant={seated.zones.length > 0 ? 'secondary' : 'primary'}
                            disabled={paidNotOnSale}
                            onPress={goToSeats}
                          />
                        </>
                      ) : null}
                      {seated.zones.length > 0 ? (
                        <View>
                          {seated.zones.map((tt, i) => (
                            <View key={tt.id}>
                              {i > 0 || seated.seats.length > 0 ? <Separator /> : null}
                              <TicketTypeRow
                                ticketType={tt}
                                timeZone={tz}
                                mode={priceMode}
                                quantity={quantities[tt.id] ?? 0}
                                onChange={(q) => setQuantities((cur) => ({ ...cur, [tt.id]: q }))}
                              />
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  ) : (
                    <View>
                      {(session?.ticketTypes ?? []).map((tt, i) => (
                        <View key={tt.id}>
                          {i > 0 ? <Separator /> : null}
                          <TicketTypeRow
                            ticketType={tt}
                            timeZone={tz}
                            mode={priceMode}
                            quantity={quantities[tt.id] ?? 0}
                            onChange={(q) => setQuantities((cur) => ({ ...cur, [tt.id]: q }))}
                          />
                        </View>
                      ))}
                      {allIn ? (
                        <Text variant="meta" tone="muted" className="pb-2">
                          {addOns.length + bundles.length > 0
                            ? allInNoteExtrasText()
                            : allInNoteText()}
                        </Text>
                      ) : null}
                      {addOns.length > 0 ? (
                        <View className="gap-1 pt-4">
                          <Eyebrow>{t('storefront.event.enhance')}</Eyebrow>
                          {addOns.map((a, i) => (
                            <View key={a.id}>
                              {i > 0 ? <Separator /> : null}
                              <AddOnRow
                                addOn={a}
                                mode={priceMode}
                                quantity={addOnQty[a.id] ?? 0}
                                onChange={(q) => setAddOnQty((cur) => ({ ...cur, [a.id]: q }))}
                              />
                            </View>
                          ))}
                        </View>
                      ) : null}
                      {bundles.length > 0 && !dateSoldOut ? (
                        <View className="gap-1 pt-4">
                          <Eyebrow>{t('storefront.event.bundlesHeading')}</Eyebrow>
                          {bundles.map((b, i) => (
                            <View key={b.id}>
                              {i > 0 ? <Separator /> : null}
                              <BundleRow
                                bundle={b}
                                mode={priceMode}
                                quantity={bundleQty[b.id] ?? 0}
                                onChange={(q) => setBundleQty((cur) => ({ ...cur, [b.id]: q }))}
                              />
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  )}
                </>
              )}
            </Card>
          </View>
        )}
      </ScrollView>

      {session ? (
        <BookingBar>
          <View className="flex-row items-center gap-4">
            <View className="flex-1">
              {totalQty > 0 ? (
                <>
                  <Text variant="meta" tone="muted">
                    {[
                      ticketQty > 0 ? t('mobileEvents.cart.tickets', { count: ticketQty }) : null,
                      addOnUnits > 0 ? t('mobileEvents.cart.addOns', { count: addOnUnits }) : null,
                      bundleUnits > 0
                        ? t('mobileEvents.cart.bundles', { count: bundleUnits })
                        : null,
                      bar.note,
                    ]
                      .filter(Boolean)
                      .join(', ')}
                  </Text>
                  <Text variant="figureSm">
                    {displayTotalMinor == null ? '-' : formatMoney(displayTotalMinor, currency)}
                  </Text>
                </>
              ) : fromMinor != null ? (
                <Text variant="ui" tone="muted">
                  {fromMinor === 0 ? '' : t('mobileEvents.price.fromPrefix')}
                  <Text variant="figureSm">
                    {fromMinor === 0 ? t('common.state.free') : formatMoney(fromMinor, currency)}
                  </Text>
                  {allIn && fromMinor !== 0 ? t('mobileEvents.price.inclFeesSuffix') : ''}
                </Text>
              ) : allIn && hasTicketOnSale(session?.ticketTypes) ? (
                // On sale, but no honest all-in figure for the cheapest ticket: no number (#785).
                <Text variant="ui" tone="muted">
                  {priceAtCheckoutText()}
                </Text>
              ) : (
                <Text variant="ui" tone="muted">
                  {t('mobileEvents.event.notOnSaleBar')}
                </Text>
              )}
            </View>
            {reservedSeating && totalQty === 0 && hasSeatMap ? (
              <Button
                label={t('storefront.event.chooseSeats')}
                size="lg"
                fullWidth={false}
                disabled={paidNotOnSale}
                onPress={goToSeats}
              />
            ) : totalQty > 0 ? (
              <Button
                label={t('mobileEvents.event.continue')}
                size="lg"
                fullWidth={false}
                disabled={blockedByPayments}
                onPress={goToCheckout}
              />
            ) : (
              <Button
                label={t('mobileEvents.event.chooseTicketsButton')}
                size="lg"
                fullWidth={false}
                // Any ticket on sale, priced or not: a withheld US price must not block booking.
                disabled={!hasTicketOnSale(session?.ticketTypes)}
                onPress={toTickets}
              />
            )}
          </View>
        </BookingBar>
      ) : null}
    </Screen>
  );
}

function TitleBlock({
  event,
  session,
  fromMinor,
  currency,
}: {
  event: EventDetail;
  session?: EventSession;
  fromMinor: number | null;
  currency: string | null;
}) {
  const t = useT();
  const tz = event.timeZone ?? undefined;
  const eyebrow = [
    event.category,
    isOnlineOnly(event) ? t('common.online') : event.venue.city,
    session ? longDate(session.startsAt, tz) : null,
  ]
    .filter(Boolean)
    .join('  -  ');
  return (
    <View className="items-center gap-3 px-6 pb-7 pt-4">
      <Text variant="eyebrow" tone="gold" className="text-center">
        {eyebrow}
      </Text>
      <ContentLabelPill label={event.contentLabel} centered />
      <Text variant="d1" accessibilityRole="header" className="text-center">
        {event.title}
      </Text>
      <GoldRule className="mt-1" />
      {fromMinor != null ? (
        <Text variant="ui" tone="muted" className="mt-1">
          {fromMinor === 0 ? '' : t('mobileEvents.price.fromPrefix')}
          <Text variant="figureSm">
            {fromMinor === 0 ? t('common.state.free') : formatMoney(fromMinor, currency)}
          </Text>
          {isAllIn(event.priceDisplayMode) && fromMinor !== 0
            ? t('mobileEvents.price.inclFeesSuffix')
            : ''}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The venue's address as one line. An organizer's address usually already names the city
 * ("Whitefield, Bengaluru, KA"), so the city is added only when it is missing.
 */
function venueLine(event: EventDetail): string {
  const { address, city, country } = event.venue;
  if (!address) return [city, country].filter(Boolean).join(', ');
  const parts = [address];
  if (!address.toLowerCase().includes(city.toLowerCase())) parts.push(city);
  if (country && !address.toLowerCase().includes(country.toLowerCase())) parts.push(country);
  return parts.join(', ');
}

/** "Friday 30 October", in the venue's zone, for the eyebrow. */
function longDate(iso: string, timeZone?: string): string {
  try {
    // English keeps the website's "Friday 30 October" order; French uses its own (fr-CA).
    return new Date(iso)
      .toLocaleDateString(activeLocale() === 'fr-CA' ? formatTag() : 'en-GB', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        timeZone,
      })
      .replace(',', '');
  } catch {
    return formatShortDate(iso);
  }
}

/** The storefront's facts grid: two columns, hairlines between, a heavier rule on top. */
function FactsGrid({ event, session }: { event: EventDetail; session: EventSession }) {
  const t = useT();
  const tz = event.timeZone ?? undefined;
  const minutes = Math.round(
    (new Date(session.endsAt).getTime() - new Date(session.startsAt).getTime()) / 60_000,
  );
  const duration =
    minutes > 0
      ? minutes < 60
        ? t('showtimes.card.runtime', { minutes })
        : minutes % 60
          ? t('showtimes.movie.hoursMinutes', {
              hours: Math.floor(minutes / 60),
              minutes: minutes % 60,
            })
          : t('showtimes.movie.hoursOnly', { hours: Math.floor(minutes / 60) })
      : null;
  const cells: { label: string; value: string }[] = [
    { label: t('storefront.event.dateLabel'), value: longDate(session.startsAt, tz) },
    { label: t('storefront.event.timeLabel'), value: formatShortTime(session.startsAt, tz) },
    isOnlineOnly(event)
      ? { label: t('mobileEvents.event.where'), value: t('common.online') }
      : { label: t('storefront.event.venueHeading'), value: event.venue.name },
    ...(duration ? [{ label: t('storefront.event.durationLabel'), value: duration }] : []),
    ...(event.ageLimit
      ? [
          {
            label: t('storefront.event.ageLabel'),
            value: t('mobileEvents.event.age', { age: event.ageLimit }),
          },
        ]
      : []),
  ];
  const rows: (typeof cells)[] = [];
  for (let i = 0; i < cells.length; i += 2) rows.push(cells.slice(i, i + 2));

  return (
    <View className="mx-4 mt-7 border-t-2 border-ink">
      {rows.map((row, r) => (
        <View key={r} className={`flex-row ${r > 0 ? 'border-t border-border' : ''}`}>
          {row.map((c, i) => (
            <View
              key={c.label}
              className={`flex-1 gap-1 py-4 ${i === 1 ? 'border-l border-border pl-4' : 'pr-4'}`}
            >
              <Eyebrow>{c.label}</Eyebrow>
              <Text variant="card">{c.value}</Text>
            </View>
          ))}
          {row.length === 1 ? <View className="flex-1" /> : null}
        </View>
      ))}
      {tz ? (
        <Text variant="meta" tone="muted" className="border-t border-border pt-3">
          {t('storefront.event.venueTimeNote')}
        </Text>
      ) : null}
    </View>
  );
}

/** A date tile, as on the storefront's film page: "FRI / 13 Nov / 8:00 pm", ink when selected. */
function DateTile({
  startsAt,
  badge,
  timeZone,
  selected,
  onPress,
}: {
  startsAt: string;
  badge?: AvailabilityBadge | null;
  timeZone?: string;
  selected: boolean;
  onPress: () => void;
}) {
  const { weekday, day, month } = dateParts(startsAt, timeZone);
  const badgeText = availabilityBadgeText(badge);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={
        badgeText
          ? `${formatEventWhen(startsAt, timeZone)}, ${badgeText}`
          : `${formatEventWhen(startsAt, timeZone)}`
      }
      onPress={() => {
        haptics.select();
        onPress();
      }}
      style={{ width: 84, minHeight: 84, paddingVertical: badge ? 6 : 0 }}
      className={`items-center justify-center gap-0.5 rounded-control border ${
        selected ? 'border-ink bg-ink' : 'border-border-strong bg-background-surface'
      }`}
    >
      <Text variant="eyebrow" tone={selected ? 'onAccent' : 'secondary'}>
        {weekday ?? ''}
      </Text>
      <Text variant="uiStrong" tone={selected ? 'onAccent' : 'primary'}>
        {[day, month].filter(Boolean).join(' ')}
      </Text>
      <Text variant="meta" tone={selected ? 'onAccent' : 'secondary'}>
        {formatShortTime(startsAt, timeZone)}
      </Text>
      {badgeText ? (
        <Text
          variant="eyebrow"
          tone={selected ? 'onAccent' : 'danger'}
          className="px-1 text-center"
        >
          {badgeText}
        </Text>
      ) : null}
    </Pressable>
  );
}

function TicketTypeRow({
  ticketType,
  timeZone,
  mode,
  quantity,
  onChange,
}: {
  ticketType: TicketType;
  timeZone?: string;
  mode?: string | null;
  quantity: number;
  onChange: (q: number) => void;
}) {
  const t = useT();
  const onSale = isOnSale(ticketType);
  const soldOut = onSale && ticketType.available <= 0;
  // Whichever runs out first: what is left, or what one order may contain.
  const max = Math.min(ticketType.maxPerOrder, ticketType.available);
  const note = !onSale
    ? ticketType.salesStartAt
      ? t('mobileEvents.event.salesStart', {
          when: formatEventWhen(ticketType.salesStartAt, timeZone),
        })
      : t('storefront.event.salesClosed')
    : soldOut
      ? t('common.state.soldOut')
      : // The organizer's badge; otherwise how many are left, unless they chose to hide it.
        (availabilityBadgeText(ticketType.availabilityBadge) ??
        (ticketType.showCount === false
          ? null
          : t('storefront.event.left', { count: ticketType.available })));

  return (
    <View className="flex-row items-center gap-3 py-4">
      <View className="flex-1 gap-1">
        <View className="flex-row items-baseline justify-between gap-3">
          {/* A floor so a long "ticket + fees" line wraps instead of breaking the name ("Adul t"). */}
          <Text variant="card" className="flex-1" style={{ minWidth: 96 }}>
            {ticketType.name}
          </Text>
          <TicketPriceText ticketType={ticketType} mode={mode} />
        </View>
        <Text
          variant="eyebrow"
          tone={
            !onSale || soldOut
              ? 'muted'
              : ticketType.availabilityBadge?.kind === 'FEW_LEFT'
                ? 'danger'
                : 'gold'
          }
        >
          {note}
        </Text>
      </View>
      {onSale && !soldOut ? (
        <QuantityStepper
          value={quantity}
          onChange={onChange}
          max={max}
          label={t('mobileEvents.event.ticketsLabel', { name: ticketType.name })}
        />
      ) : null}
    </View>
  );
}

function AddOnRow({
  addOn,
  mode,
  quantity,
  onChange,
}: {
  addOn: PublicAddOn;
  mode?: string | null;
  quantity: number;
  onChange: (q: number) => void;
}) {
  const t = useT();
  const max = addOnMax(addOn);
  return (
    <View className="flex-row items-center gap-3 py-4">
      <View className="flex-1 gap-1">
        <View className="flex-row items-baseline justify-between gap-3">
          <Text variant="card" className="flex-1" style={{ minWidth: 96 }}>
            {addOn.name}
          </Text>
          <Text
            variant={isAllIn(mode) && addOn.priceMinor > 0 ? 'meta' : 'body'}
            className="font-semibold"
            tabular
          >
            {addOnPriceText(addOn, mode, (m) => formatMoney(m, addOn.currency))}
          </Text>
        </View>
        {addOn.description ? (
          <Text variant="meta" tone="secondary">
            {addOn.description}
          </Text>
        ) : null}
        {addOn.soldOut ? (
          <Text variant="eyebrow" tone="muted">
            {t('common.state.soldOut')}
          </Text>
        ) : null}
      </View>
      {!addOn.soldOut && max > 0 ? (
        <QuantityStepper value={quantity} onChange={onChange} max={max} label={addOn.name} />
      ) : null}
    </View>
  );
}

function BundleRow({
  bundle,
  mode,
  quantity,
  onChange,
}: {
  bundle: PublicBundle;
  mode?: string | null;
  quantity: number;
  onChange: (q: number) => void;
}) {
  useLocale(); // the helpers below read the language in use
  const max = bundleMax(bundle);
  const format = (m: number) => formatMoney(m, bundle.currency);
  const save = bundleSaveText(bundle, mode, format);
  const includes = bundleIncludesText(bundle);
  return (
    <View className="flex-row items-center gap-3 py-4">
      <View className="flex-1 gap-1">
        <View className="flex-row items-baseline justify-between gap-3">
          <Text variant="card" className="flex-1" style={{ minWidth: 96 }}>
            {bundle.name}
          </Text>
          <Text
            variant={isAllIn(mode) && bundle.priceFromMinor > 0 ? 'meta' : 'body'}
            className="font-semibold"
            tabular
          >
            {bundlePriceText(bundle, mode, format)}
          </Text>
        </View>
        {bundle.description ? (
          <Text variant="meta" tone="secondary">
            {bundle.description}
          </Text>
        ) : null}
        {includes ? (
          <Text variant="meta" tone="secondary">
            {includes}
          </Text>
        ) : null}
        {save ? (
          <Text variant="eyebrow" tone="muted">
            {save}
          </Text>
        ) : null}
      </View>
      {max > 0 ? (
        <QuantityStepper value={quantity} onChange={onChange} max={max} label={bundle.name} />
      ) : null}
    </View>
  );
}

function EventSkeleton() {
  const t = useT();
  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar />
      <View
        accessibilityRole="progressbar"
        accessibilityLabel={t('mobileEvents.event.loading')}
        className="items-center gap-3 px-6 pt-4"
      >
        <Skeleton className="h-3 w-56" />
        <Skeleton className="h-9 w-72" />
        <Skeleton className="h-9 w-52" />
        <Skeleton className="mt-4 aspect-video w-full rounded-card" />
      </View>
    </Screen>
  );
}

async function shareEvent(event: EventDetail) {
  const url = webUrl(`/events/${event.slug}`);
  try {
    await Share.share({ message: `${event.title} - ${url}`, url, title: event.title });
  } catch {
    // The customer closed the share sheet, or the platform has none: nothing to do.
  }
}

async function openDirections(event: EventDetail) {
  const query = encodeURIComponent(
    [event.venue.name, event.venue.address, event.venue.city].filter(Boolean).join(', '),
  );
  await Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${query}`).catch(
    () => undefined,
  );
}

/**
 * One ticket's price. All-in market (#785): the all-in figure with a small "ticket + fees" line,
 * or "Price shown at checkout" when the API sent none; free is "Free". Otherwise the face price.
 */
function TicketPriceText({ ticketType, mode }: { ticketType: TicketType; mode?: string | null }) {
  const t = useT();
  const p = ticketPrice(ticketType, mode);
  if (p.kind === 'free') {
    return (
      <Text variant="body" className="font-semibold" tabular>
        {t('common.state.free')}
      </Text>
    );
  }
  if (p.kind === 'at-checkout') {
    return (
      <Text variant="meta" tone="muted">
        {priceAtCheckoutText()}
      </Text>
    );
  }
  const cur = ticketType.currency;
  return (
    <View className="shrink items-end">
      <Text variant="body" className="font-semibold" tabular>
        {formatMoney(p.minor, cur)}
      </Text>
      {p.ticketMinor != null && p.feesMinor != null ? (
        <Text variant="meta" tone="muted" tabular className="text-right">
          {t('storefront.event.allInBreakdown', {
            price: formatMoney(p.ticketMinor, cur),
            fees: formatMoney(p.feesMinor, cur),
          })}
        </Text>
      ) : null}
    </View>
  );
}
