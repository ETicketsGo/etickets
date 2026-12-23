// Customer-web facade over the shared web-kit client. Keeps the flat call
// shape existing pages use while the client logic lives in one shared package.
import { withVisitSource } from '@/lib/share-source';
import {
  api as wk,
  tokenStore,
  ApiRequestError,
  API_URL,
  type Paged,
  type PublicEventCard,
  type BookingRequest,
  type FeedbackSubmission,
  type AssignAttendeeBody,
  type InviteAttendeeBody,
  type CreateShareBody,
  type ShareExpiryValue,
  type SharePermissionValue,
  type FollowSource,
  type FollowPreferences,
  type OrganizerConsentPurpose,
} from '@eticketsgo/web-kit';

export { tokenStore, ApiRequestError, API_URL };
export type {
  FollowSource,
  FollowPreferences,
  OrganizerConsentPurpose,
  FollowedOrganizer,
  FollowingList,
  CommunicationConsentView,
  UnsubscribePreview,
  EventFeedbackLinkPreview,
} from '@eticketsgo/web-kit';
export type {
  PublicEvent,
  PublicEventCard,
  BookingResult,
  BookingDetail,
  GuestBookingResult,
  GuestBookingView,
  GuestReceiptDocument,
  GuestReceiptsView,
  GuestRefundRequest,
  GuestBookingClaim,
  WalletTicket,
  BookingSummary,
  BookingRequest,
  RefundRow,
  PublicMovieCard,
  PublicMovie,
  SeatLayout,
  SeatLayoutSeat,
  SeatLayoutResponse,
  VenueSectionSummary,
  VenueFocalPoint,
  VenuePoint,
  SeatStatus,
  Discovery,
  DiscoverySection,
  DiscoverySectionKind,
  OrganizerSpotlight,
  VenueSpotlight,
  OrganizerProfile,
  FeedbackSubmission,
  AttendeeTicket,
  AttendeeSummary,
  AttendeeAssignmentValue,
  InviteResult,
  ShareCreated,
  ShareActivity,
  ResolvedShare,
  SharePermissionValue,
  ShareExpiryValue,
  PublicAddOn,
  PublicBundle,
} from '@eticketsgo/web-kit';
export type PaginatedEvents = Paged<PublicEventCard>;

export const api = {
  register: wk.auth.register,
  login: wk.auth.login,
  requestPhoneCode: wk.auth.requestPhoneCode,
  // Adding a number to an account somebody is already signed into - the profile screen. Not
  // the same as the sign-in pair: these carry the session and never take the account from the
  // body. See `attachToAccount` for why a number is never moved between accounts.
  requestAttachPhoneCode: wk.auth.requestAttachPhoneCode,
  attachPhone: wk.auth.attachPhone,
  verifyPhoneCode: wk.auth.verifyPhoneCode,
  forgotPassword: wk.auth.forgotPassword,
  resetPassword: wk.auth.resetPassword,
  me: wk.auth.me,
  updateProfile: wk.users.updateProfile,
  updateResidence: wk.users.updateResidence,
  listEvents: (params: Record<string, string | undefined>) => wk.publicEvents.list(params),
  getEvent: wk.publicEvents.get,
  createBooking: (body: BookingRequest) => wk.bookings.create(withVisitSource(body)),
  getBooking: wk.bookings.get,
  /*
    Buying without an account (guest checkout).

    The token bookkeeping is NOT here. It lives in `lib/guest-session.ts`, which is the one
    place that knows what this browser is holding. A page that read the token itself would be
    a second copy of that rule, and the copy is what goes stale.
  */
  createGuestBooking: (body: BookingRequest, anonSession?: string | null) =>
    wk.guestBookings.create(withVisitSource(body), anonSession),
  getGuestBooking: wk.guestBookings.get,
  payGuestBooking: wk.guestBookings.pay,
  cancelGuestBooking: wk.guestBookings.cancel,
  guestBookingLookup: wk.guestBookings.lookup,
  guestBookingByAccessToken: wk.guestBookings.access,
  /*
    What a guest can do from the emailed link besides look at the tickets.

    The first two ask for the email address that paid, because the link itself is forwardable
    and an invoice or a refund must not be. The third is the only authenticated guest call:
    claiming needs an account to attach the booking to.
  */
  guestBookingReceipt: wk.guestBookings.receipt,
  guestBookingRefund: wk.guestBookings.refund,
  claimGuestBooking: wk.guestBookings.claim,
  guestCommunicationChoices: wk.guestBookings.communicationChoices,
  createPaymentIntent: wk.bookings.pay,
  setBookingCoupon: wk.bookingCoupon.set,
  extendBookingHold: wk.bookingHold.extend,
  quoteBooking: wk.bookingQuote.price,
  sessionOffers: wk.bookingQuote.offers,
  // Financial documents for a booking. The printable page is FETCHED with the access token
  // and opened as a blob — a plain link would open a tab carrying no Authorization header,
  // which is exactly the 401 this used to produce.
  bookingReceipts: wk.receipts.forBooking,
  /** Every document issued to this account, for somebody who did not save theirs. */
  myReceipts: wk.receipts.mine,
  openReceipt: wk.receipts.openHtml,
  openReceiptHtml: wk.receipts.openHtml,
  // Alias for the pay call — returns { providerRef, clientActionUrl }. For real
  // Stripe the URL is an external hosted Checkout page; the local mock returns a
  // same-origin path handled by mockPay.
  payBooking: wk.bookings.pay,
  mockPay: wk.payments.mockPay,
  paymentAvailability: wk.payments.availability,
  // India (Razorpay): verify the Checkout signature after the modal returns. Never
  // proof of payment — the confirmation page polls the backend, which is confirmed
  // by the signed webhook.
  razorpayVerify: (
    bookingId: string,
    body: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string },
  ) => wk.payments.razorpayVerify(bookingId, body),
  wallet: wk.tickets.wallet,
  getTicket: wk.tickets.get,
  // Wallet passes (Apple/Google): projections of an existing valid ticket.
  walletProviders: wk.walletPasses.providers,
  googleWalletLink: wk.walletPasses.googleLink,
  appleWalletPass: wk.walletPasses.applePass,
  // Attendee identity (ADR-031): assign / invite / transfer / claim.
  assignAttendee: (ticketId: string, body: AssignAttendeeBody) =>
    wk.attendees.assign(ticketId, body),
  inviteAttendee: (ticketId: string, body: InviteAttendeeBody) =>
    wk.attendees.invite(ticketId, body),
  transferTicket: (ticketId: string, body: InviteAttendeeBody) =>
    wk.attendees.transfer(ticketId, body),
  unassignAttendee: (ticketId: string) => wk.attendees.unassign(ticketId),
  attendeeSummary: (bookingId: string) => wk.attendees.summary(bookingId),
  acceptInvite: (token: string) => wk.attendees.accept(token),
  declineInvite: (token: string) => wk.attendees.decline(token),
  resendInvite: (inviteId: string) => wk.attendees.resend(inviteId),
  // Secure Experience Sharing (ADR-032).
  createShare: (ticketId: string, body: CreateShareBody) => wk.sharing.create(ticketId, body),
  shareActivity: (ticketId: string) => wk.sharing.activity(ticketId),
  revokeShare: (shareId: string) => wk.sharing.revoke(shareId),
  extendShare: (shareId: string, expiry: ShareExpiryValue) => wk.sharing.extend(shareId, expiry),
  changeSharePermission: (shareId: string, permission: SharePermissionValue) =>
    wk.sharing.permission(shareId, permission),
  resolveShare: (token: string) => wk.sharing.resolve(token),
  listBookings: wk.bookings.list,
  requestRefund: (body: { bookingId: string; reason: string; ticketIds?: string[] }) =>
    wk.refunds.request(body),
  refundsForBooking: wk.refunds.forBooking,
  reviewsForEvent: wk.reviews.forEvent,
  myReview: wk.reviews.mine,
  createReview: wk.reviews.create,
  organizerProfile: wk.publicEvents.organizer,
  // Discovery hub (PR-4): unified movies + events + categories feed, and
  // resolved platform feature flags for capability-gated UI.
  discovery: (place?: { city?: string; country?: string }) => wk.discovery(place),
  // Discovery Platform sprint: composed strategy sections + category counts.
  discoverySections: (city?: string) => wk.discovery.sections(city),
  // Same feed, keeping whether the city filter actually matched anything — so a quiet
  // city can be told apart from a quiet platform.
  discoverySectionFeed: (place?: { city?: string; country?: string }) =>
    wk.discovery.sectionFeed(place),
  // Recommendation Platform: "you might also like" events for an event page.
  recommendations: (params?: { eventId?: string; limit?: number; strategy?: string }) =>
    wk.recommendations(params),
  publicCategories: () => wk.publicCategories(),
  capabilities: () => wk.capabilities(),
  // Movies (PR-3): discovery, detail + showtimes, and per-show seat layout.
  listMovies: (params?: { city?: string; country?: string; genre?: string; q?: string }) =>
    wk.publicMovies.list(params),
  getMovie: (slug: string) => wk.publicMovies.get(slug),
  // `section` is only meaningful for a sectioned venue; a cinema ignores it and returns
  // the whole room either way.
  showSeats: (sessionId: string, section?: string) => wk.publicShows.seats(sessionId, section),
  // Analytics Platform: the signed-in customer's own booking analytics.
  analytics: () => wk.analytics.customer(),
  // Customer Success: contact, bug report, feature request, feedback, CSAT.
  submitFeedback: (body: FeedbackSubmission) => wk.support.submit(body),
  // Experience Commerce (v1.3): public add-ons + bundles for an event.
  publicAddOns: (eventId: string) => wk.commerce.publicAddOns(eventId),
  publicBundles: (eventId: string) => wk.commerce.publicBundles(eventId),
  // Web Push (v1.4): VAPID key + browser subscription register/unregister.
  pushVapidKey: () => wk.push.vapidKey(),
  pushSubscribe: (body: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    userAgent?: string;
  }) => wk.push.subscribe(body),
  pushUnsubscribe: (endpoint: string) => wk.push.unsubscribe(endpoint),
  /*
    Notification center (v1.2 WS8): in-app inbox + read state.

    CUSTOMER is fixed here rather than passed by each screen. This is the customer site; there
    is no page in it that should ever show an organizer's payout notices, and the one time
    that was left to a caller it went wrong.
  */
  notificationsInbox: (params?: { limit?: number; before?: string }) =>
    wk.notifications.inbox({ ...params, audience: 'CUSTOMER' }),
  notificationsUnreadCount: () => wk.notifications.unreadCount('CUSTOMER'),
  markNotificationRead: (id: string) => wk.notifications.markRead(id),
  markAllNotificationsRead: () => wk.notifications.markAllRead('CUSTOMER'),

  /*
    Settings, as opposed to the inbox above.

    `notificationPreferences` answers "which channels do you want for which kind of message";
    `consent` answers "may we send you this CATEGORY at all". Two different questions with two
    different stores behind them, deliberately kept apart -- somebody who declines offers has
    not asked to stop receiving their tickets.
  */
  notificationPreferences: () => wk.notifications.preferences(),
  setNotificationPreference: (body: { type: string; channel: string; enabled: boolean }) =>
    wk.notifications.setPreference(body),
  consent: () => wk.notifications.consent(),
  setConsent: (body: { channel: string; granted: boolean }) => wk.notifications.setConsent(body),

  /*
    Following organizers. A follow grants NO email consent; the email switches are separate
    and write their own consent rows (see the API's engagement module).
  */
  /* Saved events on the account (the heart). Guests keep theirs in the browser: see lib/saved.ts. */
  savedEventsList: () => wk.savedEvents.list(),
  saveEventToAccount: (eventId: string) => wk.savedEvents.save(eventId),
  removeSavedEventFromAccount: (eventId: string) => wk.savedEvents.remove(eventId),
  followingList: (params?: { page?: number; pageSize?: number }) => wk.following.list(params),
  followStatus: (organizationId: string) => wk.following.status(organizationId),
  follow: (organizationId: string, source?: FollowSource) =>
    wk.following.follow(organizationId, source),
  unfollow: (organizationId: string) => wk.following.unfollow(organizationId),
  followPreferences: (organizationId: string) => wk.following.preferences(organizationId),
  setFollowPreferences: (
    organizationId: string,
    body: Partial<Omit<FollowPreferences, 'organizationId'>>,
  ) => wk.following.setPreferences(organizationId, body),
  communicationConsent: () => wk.communicationConsent.get(),
  setOrganizerConsent: (
    organizationId: string,
    purpose: OrganizerConsentPurpose,
    granted: boolean,
  ) => wk.communicationConsent.setOrganizer(organizationId, purpose, granted),
  unsubscribePreview: (token: string) => wk.unsubscribe.preview(token),
  unsubscribeConfirm: (token: string) => wk.unsubscribe.confirm(token),
  // "How was it?" emails: an opt-out, so no decision means yes.
  setFeedbackRequests: (granted: boolean) => wk.communicationConsent.setFeedbackRequests(granted),
  // The rating page behind those emails. The signed link is the authority; no sign-in.
  eventFeedbackPreview: (token: string) => wk.eventFeedbackLink.preview(token),
  eventFeedbackSubmit: (token: string, body: { rating: number; comment?: string }) =>
    wk.eventFeedbackLink.submit(token, body),
};
