/**
 * Response shapes of the organizer campaign API, as the consoles read them.
 *   organizer: /organizations/:id/campaigns/*
 *   admin:     /admin/campaigns/*
 * Nothing here holds a recipient or an address: the API never returns one.
 */

export type CampaignStatus =
  | 'DRAFT'
  | 'SCHEDULED'
  | 'PENDING_APPROVAL'
  | 'QUEUED'
  | 'SENDING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'PARTIALLY_FAILED'
  | 'FAILED'
  | 'CANCELLED';

export type CampaignPurpose = 'ORGANIZER_UPDATES' | 'EARLY_ACCESS' | 'OFFERS';
export type CampaignTemplateKey =
  'EVENT_ANNOUNCEMENT' | 'EARLY_BIRD' | 'UPCOMING_SHOWS' | 'OFFER' | 'THANK_YOU';
export type AudienceSource = 'FOLLOWERS' | 'REPEAT_BUYERS' | 'EARLY_ACCESS' | 'EVENT_BUYERS';

export type CampaignBlock =
  | { type: 'heading'; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'image'; source: 'EVENT' | 'ORGANIZER_LOGO'; alt: string }
  | { type: 'button'; label: string; url: string }
  | { type: 'event'; eventId: string }
  | { type: 'offer'; text: string; code?: string }
  | { type: 'divider' };

export interface CampaignAudienceDefinition {
  sources: AudienceSource[];
  eventIds?: string[];
  cities?: string[];
  savedSegmentId?: string;
}

export interface QuietHours {
  start: string;
  end: string;
}

export interface Campaign {
  id: string;
  organizationId: string;
  name: string;
  subject: string;
  previewText: string | null;
  senderName: string;
  replyTo: string | null;
  purpose: CampaignPurpose;
  templateKey: CampaignTemplateKey;
  content: { blocks: CampaignBlock[] };
  eventId: string | null;
  audience: CampaignAudienceDefinition;
  status: CampaignStatus;
  scheduledAt: string | null;
  timezone: string;
  quietHours: QuietHours | null;
  locale: 'en' | 'fr-CA';
  version: number;
  counters: Partial<Record<string, number>> | null;
  pausedReason: string | null;
  failureReason: string | null;
  confirmedAt: string | null;
  queuedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignTemplateInfo {
  key: CampaignTemplateKey;
  label: string;
  description: string;
  purpose: CampaignPurpose;
  needsEvent: boolean;
}

export interface CampaignsStatus {
  enabled: boolean;
  planCode: string;
  sending: {
    allowed: boolean;
    mode: 'DEDICATED_MARKETING' | 'SHARED_TRANSACTIONAL' | 'LOG_ONLY' | null;
    refusal: string | null;
  };
  entitlements: {
    create: boolean;
    schedule: boolean;
    analyticsBasic: boolean;
    analyticsAdvanced: boolean;
    audienceAdvanced: boolean;
  };
  quota: {
    periodKey: string;
    quota: number;
    used: number;
    credits: number;
    remaining: number;
  } | null;
  defaults: { quietHours: QuietHours };
  templates: CampaignTemplateInfo[];
}

export interface AudiencePreview {
  matched: number;
  eligible: number;
  noConsent: number;
  suppressedGlobal: number;
  suppressedOrganizer: number;
  estimatedCredits: number;
  quotaRemaining: number;
  enoughQuota: boolean;
}

export interface CampaignReview {
  campaign: Campaign;
  audience: AudiencePreview | null;
  sendingMode: CampaignsStatus['sending']['mode'];
  quietHoursNow: boolean;
  nextSendableAt: string;
  canSchedule: boolean;
  problems: string[];
  confirmationToken: string | null;
}

export interface CampaignPreview {
  subject: string;
  previewText: string | null;
  html: string;
  text: string;
}

export interface CurrencyAttribution {
  currency: string;
  orders: number;
  ticketRevenueMinor: number;
  revenuePerDeliveredMinor?: number | null;
}

export interface CampaignStats {
  campaignId: string;
  targeted: number;
  eligible: number;
  skippedConsent: number;
  skippedSuppressed: number;
  pending: number;
  accepted: number;
  delivered: number;
  deferred: number;
  bounced: number;
  complained: number;
  failed: number;
  unsubscribed: number;
  uniqueClicks: number;
  clickRate: number | null;
  attribution: {
    windowDays: number;
    model: 'LAST_CLICK';
    byCurrency: CurrencyAttribution[];
  } | null;
  attributionLocked: boolean;
}

export interface CampaignHistoryItem {
  id: string;
  type: string;
  actorUserId: string | null;
  detail: Record<string, unknown> | null;
  occurredAt: string;
}

export interface SavedSegment {
  id: string;
  name: string;
  definition: Omit<CampaignAudienceDefinition, 'savedSegmentId'>;
  createdAt: string;
  updatedAt: string;
}

export interface SeriesPoint {
  start: string;
  count: number;
}

export interface CampaignAnalyticsOverview {
  organizationId: string;
  range: { from: string; to: string; unit: 'day' | 'week' };
  threshold: number;
  followers: {
    total: number;
    newInRange: number;
    bySource: { source: string; followers: number }[];
    series: SeriesPoint[];
  };
  subscribers: { purpose: CampaignPurpose; subscribers: number }[];
  optInRate: number | null;
  buyers: { buyers: number; returningCustomers: number; repeatBuyerRate: number | null };
  unsubscribes: { total: number; series: SeriesPoint[] };
  cities: {
    buckets: { city: string; country: string | null; buyers: number }[];
    hiddenBuckets: number;
    threshold: number;
  };
  categories: {
    buckets: { category: string; buyers: number }[];
    hiddenBuckets: number;
    threshold: number;
  };
  campaigns: {
    items: {
      id: string;
      name: string;
      status: CampaignStatus;
      startedAt: string | null;
      targeted: number;
      delivered: number;
      bounced: number;
      complained: number;
      unsubscribed: number;
      uniqueClicks: number;
      clickRate: number | null;
      attributed: CurrencyAttribution[] | null;
    }[];
    attributionLocked: boolean;
    windowDays: number;
  };
}

export interface CampaignDraftBody {
  name?: string;
  subject?: string;
  previewText?: string | null;
  senderName?: string;
  replyTo?: string | null;
  purpose?: CampaignPurpose;
  templateKey?: CampaignTemplateKey;
  content?: { blocks: CampaignBlock[] };
  eventId?: string | null;
  audience?: CampaignAudienceDefinition;
  timezone?: string;
  quietHours?: QuietHours | null;
  locale?: 'en' | 'fr-CA';
}

/** One campaign's figures in the admin console. Counts of recipient rows; never an address. */
export interface AdminCampaignStats {
  recipients: number;
  skipped: number;
  pending: number;
  /** Accepted by the email provider. The denominator of every rate. */
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  failed: number;
  /** Of `sent`, how many went to the Amazon SES mailbox simulator (test mail). */
  simulatorSent: number;
  /** Of `sent`, how many only went to the log transport (delivered nowhere). */
  logSent: number;
  /** People who clicked a link at least once. Opens are not tracked. */
  uniqueClicks: number;
}

export interface AdminCampaignAudience {
  sources: string[];
  eventCount: number;
  cities: string[];
  savedSegment: boolean;
}

export interface AdminCampaignRow {
  id: string;
  organizationId: string;
  organizationName: string | null;
  /** Where the organizer is registered (ISO code or a stored spelling). */
  organizationCountry: string | null;
  name: string;
  subject: string;
  purpose: string;
  templateKey: CampaignTemplateKey;
  eventId: string | null;
  eventTitle: string | null;
  audience: AdminCampaignAudience;
  status: CampaignStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  pausedReason: string | null;
  failureReason: string | null;
  createdAt: string;
  stats: AdminCampaignStats;
}

export type AdminCampaignSort = 'created' | 'scheduled' | 'started' | 'name' | 'status';

export type AdminCampaignListParams = {
  q?: string;
  status?: CampaignStatus;
  organizationId?: string;
  country?: string;
  type?: CampaignTemplateKey;
  from?: string;
  to?: string;
  sort?: AdminCampaignSort;
  dir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
};

export interface AdminCampaignPage {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  items: AdminCampaignRow[];
}

/** One stream's rates over a window, over messages the provider ACCEPTED in it. */
export interface CampaignHealthWindow {
  days: number;
  accepted: number;
  hardBounced: number;
  softBounced: number;
  complained: number;
  hardBounceRate: number | null;
  complaintRate: number | null;
}

export interface CampaignSendingHealth {
  /** Real mailboxes through Amazon SES. The only figures SES judges the account by. */
  real: CampaignHealthWindow[];
  /** The SES mailbox simulator: real SES events for test addresses. Never a warning. */
  simulator: CampaignHealthWindow[];
  /** The log transport: accepted by nothing, delivered nowhere. */
  logOnly: { days: number; accepted: number }[];
  thresholds: {
    bounceReview: number;
    bouncePause: number;
    complaintReview: number;
    complaintPause: number;
  };
  /** Below this many emails a rate is noted as too small to mean much. */
  smallSample: number;
  campaignsInFlight: number;
  generatedAt: string;
}

export type CampaignMailStream = 'SES' | 'SIMULATOR' | 'LOG' | 'NONE';

export interface CampaignStreamTotals {
  recipients: number;
  skipped: number;
  pending: number;
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  failed: number;
}

export interface AdminCampaignOverview {
  campaigns: { total: number; byStatus: Partial<Record<CampaignStatus, number>> };
  emails: Record<CampaignMailStream, CampaignStreamTotals>;
  generatedAt: string;
}

export interface AdminCampaignDetail extends Omit<
  AdminCampaignRow,
  'organizationName' | 'organizationCountry' | 'eventTitle'
> {
  previewText: string | null;
  senderName: string;
  timezone: string;
  quietHours: { start: string; end: string } | null;
  locale: string;
  confirmedAt: string | null;
  queuedAt: string | null;
  updatedAt: string;
  organization: { id: string; name: string; registeredCountry: string | null } | null;
  event: { id: string; title: string } | null;
  bounceKinds: { permanent: number; temporary: number; unknown: number };
  failureReasons: { reason: string; count: number }[];
  history: {
    id: string;
    type: string;
    byPerson: boolean;
    detail: Record<string, string | boolean | null>;
    occurredAt: string;
  }[];
}
