import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Platform, ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { BookingBar } from '@/components/booking-bar';
import { palette } from '@/theme';
import { ErrorState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { useKeyboardHeight } from '@/hooks/use-keyboard-height';
import { useAuth } from '@/hooks/use-auth';
import { Button, Card, Eyebrow, Field, Separator, Text } from '@/ui';
import { formatEventWhen, formatMoney } from '@/services/locale';
import {
  PRICE_AT_CHECKOUT,
  isAllIn,
  preQuoteTotalMinor,
  ticketPrice,
  cartIsFree,
} from '@/features/pricing/price-display';
import { addOnPriceText, useAddOns, type AddOnLine } from '@/features/events/add-ons';
import {
  bundlePriceText,
  parseBundleLines,
  useBundles,
  type BundleLine,
} from '@/features/events/bundles';
import { messageForError, paymentErrorTitle } from '@/services/errors';
import { useEvent } from '@/features/events/api';
import { STARTED_NO_REFUND, isRunningOnSale } from '@/features/events/sales-window';
import {
  followPaymentAction,
  newIdempotencyKey,
  paymentReturnUrl,
  useCreateBooking,
  useQuote,
  useStartPayment,
  type CartItem,
} from '@/features/checkout/api';
import { HoldCountdown } from '@/features/checkout/hold-countdown';
import { feeLines, includedTaxMinor } from '@/features/checkout/fee-lines';
import { readBookingStatus } from '@/features/checkout/booking-status';
import { bookingKeys } from '@/features/bookings/api';
import { eventPlace } from '@/features/events/event-place';

/**
 * Checkout: confirm what's being bought, create the hold, then pay.
 *
 * The order of operations is deliberate and matches the API's. The booking is created
 * FIRST, which is what reserves inventory and produces the authoritative fee breakdown;
 * only then is a payment started. The screen never computes a total — it renders the
 * one the API returned, because platform fees, the payment fee and the organizer's
 * feeMode all land server-side and a client estimate that disagrees with the charge is
 * the single worst bug this screen could have.
 */
export default function CheckoutScreen() {
  const params = useLocalSearchParams<{
    eventId?: string;
    sessionId?: string;
    slug?: string;
    items?: string;
    /** Add-ons chosen with the tickets: JSON `[{ addOnId, quantity }]`, as the website sends them. */
    addOns?: string;
    /** Bundles chosen with the tickets: JSON `[{ bundleId, quantity }]`, as the website sends them. */
    bundles?: string;
    /** Human-readable seat labels ("A1, A2") for reserved-seating checkouts. */
    seatNames?: string;
  }>();
  const router = useRouter();
  const online = useOnline();
  const { user, isAuthenticated } = useAuth();

  const items = useMemo<CartItem[]>(() => {
    try {
      const parsed = JSON.parse(params.items ?? '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }, [params.items]);

  const addOns = useMemo<AddOnLine[]>(() => {
    try {
      const parsed = JSON.parse(params.addOns ?? '[]');
      return Array.isArray(parsed)
        ? parsed.filter(
            (l): l is AddOnLine =>
              typeof l?.addOnId === 'string' && Number.isInteger(l?.quantity) && l.quantity > 0,
          )
        : [];
    } catch {
      return [];
    }
  }, [params.addOns]);

  const bundles = useMemo<BundleLine[]>(() => parseBundleLines(params.bundles), [params.bundles]);

  const { data: event } = useEvent(params.slug ?? '');
  const addOnsQuery = useAddOns(params.eventId ?? event?.id, addOns.length > 0);
  const bundlesQuery = useBundles(params.eventId ?? event?.id, bundles.length > 0);
  const session = event?.sessions.find((s) => s.id === params.sessionId);

  /**
   * The buyer fields are DERIVED from the session with a local override, rather than
   * initialised from it and then patched by an effect.
   *
   * The session hydrates asynchronously, so on the first render `user` is usually still
   * null — an initial useState(user?.email) would capture the empty value and never
   * update. Copying it across in an effect once it arrives is the usual patch, and it
   * is the thing that overwrites an email a fast typist has already entered. Deriving
   * sidesteps both: null means "not edited, show whatever the session knows now", and
   * the first keystroke pins it.
   */
  const [nameOverride, setNameOverride] = useState<string | null>(null);
  const [emailOverride, setEmailOverride] = useState<string | null>(null);
  const buyerName = nameOverride ?? user?.fullName ?? '';
  const buyerEmail = emailOverride ?? user?.email ?? '';
  const setBuyerName = setNameOverride;
  const setBuyerEmail = setEmailOverride;
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({});

  /** What the buyer typed, and the code actually sent for pricing (set on Apply). */
  const [couponInput, setCouponInput] = useState('');
  const [couponCode, setCouponCode] = useState<string | null>(null);

  const createBooking = useCreateBooking();
  const startPayment = useStartPayment();

  /*
    The discount code is the last field on the screen. Under Android's edge-to-edge layout
    the window is not resized for the keyboard (see use-keyboard-height.ts), so on an
    Android 16 emulator the field and "Apply code" sat behind the keyboard while the buyer
    typed. While it has focus, the list gets a keyboard-high spacer and scrolls the field
    into view.
  */
  const scrollRef = useRef<ScrollView>(null);
  const couponTop = useRef(0);
  const [couponFocused, setCouponFocused] = useState(false);
  const keyboard = useKeyboardHeight(Platform.OS === 'android');
  useEffect(() => {
    if (!couponFocused || keyboard === 0) return;
    const frame = requestAnimationFrame(() =>
      scrollRef.current?.scrollTo({ y: Math.max(0, couponTop.current - 24), animated: true }),
    );
    return () => cancelAnimationFrame(frame);
  }, [couponFocused, keyboard]);
  const booking = createBooking.data;
  const quote = useQuote(params.sessionId, items, couponCode, { addOns, bundles });
  const couponRejected = Boolean(couponCode) && quote.data?.coupon?.applied === false;

  /**
   * One key per checkout attempt, held in a ref so a re-render cannot mint a new one.
   * See the comment on useCreateBooking for why reusing it is the point.
   */
  const idempotencyKey = useRef(newIdempotencyKey());

  const [paying, setPaying] = useState(false);
  /*
    Set synchronously on the first tap. `paying` is React state, so it only takes effect
    on the next render, and a fast second tap landed before it: two /pay calls, two
    provider orders for one booking. A ref cannot be stale.
  */
  const inFlight = useRef(false);
  const queryClient = useQueryClient();

  const lineItems = useMemo(
    () =>
      items
        .map((i) => ({ item: i, type: session?.ticketTypes.find((t) => t.id === i.ticketTypeId) }))
        .filter((r) => r.type),
    [items, session],
  );

  const addOnRows = addOns.map((l) => ({
    line: l,
    addOn: addOnsQuery.data?.find((a) => a.id === l.addOnId),
  }));

  const bundleRows = bundles.map((l) => ({
    line: l,
    bundle: bundlesQuery.data?.find((b) => b.id === l.bundleId),
  }));

  if (!params.sessionId || items.length + addOns.length + bundles.length === 0) {
    return (
      <Screen>
        <Stack.Screen options={{ title: 'Checkout' }} />
        <ErrorState
          title="Nothing to check out"
          message="Your selection was lost. Choose your tickets again."
          onRetry={() => router.back()}
        />
      </Screen>
    );
  }

  const validate = () => {
    const next: typeof errors = {};
    if (buyerName.trim().length < 2) next.name = 'Enter the name on the booking.';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(buyerEmail.trim()))
      next.email = 'Enter a valid email address. Your tickets are sent here.';
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const onPay = async () => {
    if (inFlight.current) return;
    if (!validate()) return;
    inFlight.current = true;
    setPaying(true);
    try {
      // Reuse an existing hold if the user already got this far and came back, rather
      // than creating a second one against the same inventory.
      const created =
        booking ??
        (await createBooking.mutateAsync({
          eventSessionId: params.sessionId!,
          items,
          // Only when there are some, as the website's booking request carries them.
          ...(addOns.length ? { addOns } : {}),
          ...(bundles.length ? { bundles } : {}),
          buyerName: buyerName.trim(),
          buyerEmail: buyerEmail.trim(),
          // Only a code the quote accepted. A rejected one would be refused again here,
          // after seats are held, for no gain.
          ...(couponCode && !couponRejected ? { couponCode } : {}),
          idempotencyKey: idempotencyKey.current,
        }));

      /*
        A free booking is already done.

        The API skipped the payment provider entirely — a free event has nothing to collect
        and a gateway asked to charge zero is a support ticket, not a payment — and returned
        the booking CONFIRMED with no payment attached. Calling /pay on it would be refused,
        and the buyer would be shown a failure over a ticket they already hold.

        Read from the SERVER's status rather than from anything this screen knows about the
        event, because the server is the only party that knows whether money was skipped.
      */
      if (created.status === 'CONFIRMED') {
        router.replace({ pathname: '/booking/[id]', params: { id: created.id } });
        return;
      }

      const intent = await startPayment.mutateAsync(created.id);
      const outcome = await followPaymentAction(intent, paymentReturnUrl(), created.id);

      if (outcome.kind === 'unsupported') {
        Alert.alert('Payment unavailable', outcome.reason);
        return;
      }

      const goToBooking = () => {
        void queryClient.invalidateQueries({ queryKey: bookingKeys.all });
        void queryClient.invalidateQueries({ queryKey: bookingKeys.tickets() });
        router.replace({ pathname: '/booking/[id]', params: { id: created.id } });
      };

      if (outcome.kind === 'completed') {
        // The buyer finished the provider's steps. That proves nothing about money; the
        // booking screen waits for the server to confirm it.
        goToBooking();
        return;
      }

      /*
        Closed or refused on the device. Ask the server before saying so: a hosted page
        that returns to the website (Stripe) leaves the buyer to close the browser
        themselves, so "dismissed" is also what a successful payment looks like here.
      */
      const status = await readBookingStatus(created.id);
      if (status && status !== 'PENDING_PAYMENT') {
        goToBooking();
        return;
      }
      Alert.alert(
        'Payment not completed',
        outcome.kind === 'failed' && outcome.reason
          ? `${outcome.reason}

Your tickets are still held for a few minutes. You can try again.`
          : 'Your tickets are still held for a few minutes. You can try again.',
      );
    } catch (err) {
      Alert.alert(paymentErrorTitle(err), messageForError(err));
    } finally {
      inFlight.current = false;
      setPaying(false);
    }
  };

  // The booking's own figures once it exists; the quote's before. Never computed here.
  const fees = booking?.fees ?? quote.data?.fees;
  const currency = fees?.currency ?? session?.ticketTypes[0]?.currency ?? 'INR';
  /*
    Before the quote (#785): in an all-in market the face subtotal would be lower than what is
    charged, so the pre-quote figure is the all-in sum, or no number at all (null).
  */
  const priceMode = event?.priceDisplayMode;
  const preQuoteTotal = preQuoteTotalMinor(
    lineItems.map((r) => ({
      priceMinor: r.type?.priceMinor ?? 0,
      allInPriceMinor: r.type?.allInPriceMinor,
      quantity: r.item.quantity,
    })),
    priceMode,
    // Face price of the add-ons and bundles; in an all-in market any extra makes this "no number"
    // until quoted. A line not loaded (or no longer offered) is unknown, never counted as 0.
    lineItems.length < items.length ||
      addOnRows.some((r) => !r.addOn) ||
      bundleRows.some((r) => !r.bundle)
      ? null
      : addOnRows.reduce((sum, r) => sum + (r.addOn?.priceMinor ?? 0) * r.line.quantity, 0) +
          bundleRows.reduce((sum, r) => sum + (r.bundle?.priceFromMinor ?? 0) * r.line.quantity, 0),
  );

  const when = session ? formatEventWhen(session.startsAt, event?.timeZone ?? undefined) : null;
  const totalLabel = fees ? formatMoney(fees.totalMinor, currency) : null;
  /*
    A free event skips payment entirely (the API confirms the booking at once), so its
    checkout must not read as a payment: "Get my tickets", as on the website, and no card note.
  */
  const free = cartIsFree({
    eventIsFree: event?.isFree,
    hasExtras: addOns.length + bundles.length > 0,
    quotedTotalMinor: fees?.totalMinor,
  });
  const extrasLabel =
    addOns.length > 0 && bundles.length > 0
      ? 'Tickets, add-ons and bundles'
      : addOns.length > 0
        ? 'Tickets and add-ons'
        : bundles.length > 0
          ? 'Tickets and bundles'
          : 'Tickets';

  return (
    <Screen padded={false} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopBar title="Checkout" />
      {!online ? <OfflineBanner /> : null}

      <ScrollView
        ref={scrollRef}
        contentContainerClassName="gap-7 px-4 pb-8 pt-2"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        {booking?.holdExpiresAt ? (
          <HoldCountdown
            expiresAt={booking.holdExpiresAt}
            onExpired={() => {
              Alert.alert(
                'Your hold expired',
                'Those tickets have been released. Please start again.',
              );
              router.back();
            }}
          />
        ) : null}

        <Card className="gap-4 p-5">
          <View className="gap-1">
            <Eyebrow>Your order</Eyebrow>
            <Text variant="d3" accessibilityRole="header">
              {event?.title ?? 'Your tickets'}
            </Text>
            {when ? (
              <Text variant="meta" tone="secondary">
                {when}
                {event?.venue.name ? ` - ${eventPlace(event).full}` : ''}
              </Text>
            ) : null}
            {session && isRunningOnSale(session) ? (
              // The show is running: a ticket bought now cannot be cancelled for a refund.
              <Text variant="uiStrong" className="mt-1" accessibilityRole="alert">
                {STARTED_NO_REFUND}
              </Text>
            ) : null}
            {params.seatNames ? (
              <Text variant="uiStrong" className="mt-1">
                Seats {params.seatNames}
              </Text>
            ) : null}
          </View>
          <Separator />
          {lineItems.map((r, i) => (
            <View
              key={`${r.item.ticketTypeId}-${i}`}
              className="flex-row items-center justify-between gap-3"
            >
              <Text variant="body" className="flex-1">
                {r.type?.name}
                <Text variant="body" tone="muted">
                  {'  x '}
                  {r.item.quantity}
                </Text>
              </Text>
              <Text variant="body" className="font-semibold" tabular>
                {lineAmountLabel(r.type, r.item.quantity, currency, priceMode, fees != null)}
              </Text>
            </View>
          ))}
          {addOnRows.map((r) => (
            <View key={r.line.addOnId} className="flex-row items-center justify-between gap-3">
              <Text variant="body" className="flex-1">
                {r.addOn?.name ?? 'Add-on'}
                <Text variant="body" tone="muted">
                  {'  x '}
                  {r.line.quantity}
                </Text>
              </Text>
              <Text variant="body" className="font-semibold" tabular>
                {addOnLineAmount(r.addOn, r.line.quantity, currency, priceMode, fees != null)}
              </Text>
            </View>
          ))}
          {bundleRows.map((r) => (
            <View key={r.line.bundleId} className="flex-row items-center justify-between gap-3">
              <Text variant="body" className="flex-1">
                {r.bundle?.name ?? 'Bundle'}
                <Text variant="body" tone="muted">
                  {'  x '}
                  {r.line.quantity}
                </Text>
              </Text>
              <Text variant="body" className="font-semibold" tabular>
                {bundleLineAmount(r.bundle, r.line.quantity, currency, priceMode, fees != null)}
              </Text>
            </View>
          ))}
        </Card>

        {isAuthenticated ? (
          <View className="gap-4">
            <Eyebrow>Send tickets to</Eyebrow>
            <Field
              label="Full name"
              value={buyerName}
              onChangeText={setBuyerName}
              error={errors.name}
              autoComplete="name"
              textContentType="name"
              editable={!paying}
            />
            <Field
              label="Email"
              value={buyerEmail}
              onChangeText={setBuyerEmail}
              error={errors.email}
              hint="Your tickets and receipt go to this address."
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="emailAddress"
              editable={!paying}
            />
          </View>
        ) : (
          /*
            Signed out: no name and email boxes to fill in for nothing (owner, 2026-12-11). The
            API books only for a signed-in account here: its guest route needs a browser human
            check, so a guest form led to a refusal after the buyer filled it. Signing in comes
            back to this screen with the name and email filled in from the account.
          */
          <Card tone="sunken" className="gap-2">
            <Text variant="uiStrong">Sign in to pay</Text>
            <Text variant="ui" tone="secondary">
              It takes a minute with your phone number or email. Your tickets are then kept in your
              account, so you can open them on any device.
            </Text>
          </Card>
        )}

        <View
          className="gap-3"
          onLayout={(e) => {
            couponTop.current = e.nativeEvent.layout.y;
          }}
        >
          <Field
            label="Discount code"
            placeholder="Optional"
            value={couponInput}
            onChangeText={setCouponInput}
            autoCapitalize="characters"
            autoCorrect={false}
            onFocus={() => setCouponFocused(true)}
            onBlur={() => setCouponFocused(false)}
            // The code is fixed into the booking when seats are held.
            editable={!booking && !paying}
            error={couponRejected ? 'This code does not apply to these tickets.' : undefined}
            hint={
              booking
                ? 'Codes can be changed only before your tickets are held.'
                : quote.data?.coupon?.applied
                  ? `Code ${quote.data.coupon.code} applied.`
                  : undefined
            }
          />
          <Button
            label="Apply code"
            variant="secondary"
            fullWidth={false}
            disabled={Boolean(booking) || paying || couponInput.trim().length === 0}
            loading={quote.isFetching && Boolean(couponCode)}
            onPress={() => setCouponCode(couponInput.trim().toUpperCase())}
          />
        </View>

        <Card className="gap-3 p-5">
          <Eyebrow>Price breakdown</Eyebrow>
          {fees ? (
            <>
              <Line label={extrasLabel} value={formatMoney(fees.subtotalMinor, currency)} />
              {includedTaxMinor(fees) > 0 ? (
                <Text variant="meta" tone="muted">
                  Ticket prices include {formatMoney(includedTaxMinor(fees), currency)} tax.
                </Text>
              ) : null}
              {feeLines(fees).map((line) => (
                <Line
                  key={line.label}
                  label={line.label}
                  value={
                    line.minor < 0
                      ? `-${formatMoney(-line.minor, currency)}`
                      : formatMoney(line.minor, currency)
                  }
                />
              ))}
              <View className="h-[2px] bg-ink" />
              <View className="flex-row items-center justify-between">
                <Text variant="uiStrong">Total</Text>
                <Text variant="figureSm">{formatMoney(fees.totalMinor, currency)}</Text>
              </View>
              <Text variant="meta" tone="muted">
                {free
                  ? 'These tickets are free. Nothing is charged.'
                  : 'This is the total you will be charged. Every fee is listed above.'}
              </Text>
            </>
          ) : (
            <>
              <Line
                label={extrasLabel}
                value={preQuoteTotal == null ? '-' : formatMoney(preQuoteTotal, currency)}
              />
              {/* The quote has not answered yet. Inventing a fee meanwhile would show a
                  number that changes at the moment of payment. */}
              <Text variant="meta" tone="muted">
                {quote.isError
                  ? 'We could not get the final price. It is shown before you pay.'
                  : 'Getting the final price...'}
              </Text>
            </>
          )}
        </Card>

        {free ? null : (
          <View className="flex-row items-center gap-2 px-1">
            <Ionicons name="lock-closed-outline" size={15} color={palette.textMuted} />
            <Text variant="meta" tone="muted" className="flex-1">
              Payment is handled by our payment partner. We never see your card number.
            </Text>
          </View>
        )}

        {/* Room to scroll the discount code above the keyboard (Android only; 0 otherwise). */}
        {couponFocused && keyboard > 0 ? <View style={{ height: keyboard }} /> : null}
      </ScrollView>

      <BookingBar>
        {isAuthenticated ? (
          <View className="flex-row items-center gap-4">
            <View className="flex-1">
              <Text variant="meta" tone="muted">
                Total
              </Text>
              <Text variant="figureSm">{totalLabel ?? '...'}</Text>
            </View>
            <Button
              label={free ? 'Get my tickets' : fees ? 'Pay now' : 'Continue to payment'}
              accessibilityLabel={
                free ? 'Get my tickets' : totalLabel ? `Pay ${totalLabel}` : 'Continue to payment'
              }
              size="lg"
              fullWidth={false}
              loading={paying}
              disabled={!online}
              onPress={() => void onPay()}
            />
          </View>
        ) : (
          <View className="flex-row items-center gap-4">
            <View className="flex-1">
              <Text variant="meta" tone="muted">
                Total
              </Text>
              <Text variant="figureSm">{totalLabel ?? '...'}</Text>
            </View>
            <Button
              label="Sign in to pay"
              size="lg"
              fullWidth={false}
              disabled={!online}
              onPress={() => router.push('/(auth)/login')}
            />
          </View>
        )}
        {!online ? (
          <Text variant="meta" tone="muted" className="mt-2 text-center">
            You need a connection to complete a booking.
          </Text>
        ) : null}
      </BookingBar>
    </Screen>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text variant="ui" tone="secondary">
        {label}
      </Text>
      <Text variant="ui" className="font-medium" tabular>
        {value}
      </Text>
    </View>
  );
}

/**
 * One cart line's amount. Under a quoted total (`quoted`) the face amount is the breakdown. Before
 * the quote, an all-in market shows the line's all-in amount, or no number if there is none.
 */
function lineAmountLabel(
  type: { priceMinor: number; allInPriceMinor?: number | null } | undefined,
  quantity: number,
  currency: string,
  mode: string | null | undefined,
  quoted: boolean,
): string {
  const face = type?.priceMinor ?? 0;
  if (quoted || !isAllIn(mode) || !type) return formatMoney(face * quantity, currency);
  const p = ticketPrice(type, mode);
  if (p.kind === 'free') return formatMoney(0, currency);
  return p.kind === 'amount' ? formatMoney(p.minor * quantity, currency) : '-';
}

/**
 * One add-on line's amount. It has no all-in price, so in an all-in market no number is shown on
 * the line at all (the quoted total prices it, with every fee); elsewhere the face amount.
 */
function addOnLineAmount(
  addOn: { priceMinor: number } | undefined,
  quantity: number,
  currency: string,
  mode: string | null | undefined,
  quoted: boolean,
): string {
  if (!addOn) return '';
  if (addOn.priceMinor > 0 && isAllIn(mode)) return quoted ? 'In your total' : PRICE_AT_CHECKOUT;
  return addOnPriceText(addOn, mode, (m) => formatMoney(m * quantity, currency));
}

/** One bundle line's amount: no number in an all-in market (the quote prices it), else face. */
function bundleLineAmount(
  bundle: { priceFromMinor: number } | undefined,
  quantity: number,
  currency: string,
  mode: string | null | undefined,
  quoted: boolean,
): string {
  if (!bundle) return '';
  if (bundle.priceFromMinor > 0 && isAllIn(mode))
    return quoted ? 'In your total' : PRICE_AT_CHECKOUT;
  return bundlePriceText(bundle, mode, (m) => formatMoney(m * quantity, currency));
}
