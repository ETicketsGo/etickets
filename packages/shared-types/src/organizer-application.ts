import { marketFor } from './markets';

/**
 * An organizer's application to sell on ETicketsGo: what it still needs, where it stands, and
 * whether it can be sent for approval.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * Registering made an organization PENDING and paged the admins at once, whether or not the
 * organizer had told us anything. The owner then chased each one for a legal name, an address,
 * a complaints contact. Registering an ACCOUNT and APPLYING for approval are now two steps:
 * an organizer fills the checklist at their own pace, and only a complete application can be
 * sent (the API refuses anything else), so every application the owner sees can be decided.
 *
 * ── HOW THE STAGES MAP ONTO THE STORED STATUS ──────────────────────────────────────
 * No status was added. `Organization.status` keeps its four values; the stage is read from it
 * and two timestamps:
 *
 *   PENDING + not submitted + checklist incomplete   SETUP_INCOMPLETE  "Setup incomplete"
 *   PENDING + not submitted + checklist complete     READY_TO_SUBMIT   "Ready to submit"
 *   PENDING + submittedForReviewAt set               UNDER_REVIEW      "Under review"
 *   PENDING + corrections asked, not resubmitted     ACTION_REQUIRED   "Action required"
 *   APPROVED                                         APPROVED          "Approved"
 *   REJECTED / SUSPENDED                             unchanged
 *
 * Asking for corrections clears `submittedForReviewAt`, so "under review" and "action required"
 * are each one column test and a list can filter on them in the database.
 *
 * Pure: no database, so the API, the organizer console and the admin console read one answer.
 */

export type OrganizerApplicationStage =
  | 'SETUP_INCOMPLETE'
  | 'READY_TO_SUBMIT'
  | 'UNDER_REVIEW'
  | 'ACTION_REQUIRED'
  | 'APPROVED'
  | 'REJECTED'
  | 'SUSPENDED';

export const ORGANIZER_STAGE_LABEL: Record<OrganizerApplicationStage, string> = {
  SETUP_INCOMPLETE: 'Setup incomplete',
  READY_TO_SUBMIT: 'Ready to submit',
  UNDER_REVIEW: 'Under review',
  ACTION_REQUIRED: 'Action required',
  APPROVED: 'Approved',
  REJECTED: 'Not approved',
  SUSPENDED: 'Suspended',
};

/** What an item is needed for. */
export type ApplicationRequirement =
  /** Needed before the application can be sent for approval. */
  | 'APPROVAL'
  /** Needed before paid tickets can go on sale. Free events never need it. */
  | 'PAID_SALES'
  /** Helps, never blocks. */
  | 'RECOMMENDED';

export type ApplicationItemState =
  | 'DONE'
  | 'MISSING'
  /** Given; somebody at ETicketsGo still has to check it. */
  | 'PENDING_VERIFICATION'
  /** We looked at it and asked for a change. */
  | 'NEEDS_CORRECTION'
  /** Does not apply to this organizer (for example payout setup with only free events). */
  | 'NOT_NEEDED';

export interface ApplicationItem {
  key: string;
  title: string;
  /** Exactly what to do, in the organizer's words. */
  instruction: string;
  requirement: ApplicationRequirement;
  state: ApplicationItemState;
  /** What is on file now, for the admin's review screen. Null when nothing is. */
  summary: string | null;
  /** Our note: the correction asked for, or why a bank account was turned down. */
  note: string | null;
  /** Where to fix it in the organizer console. */
  fixPath: string;
  actionLabel: string;
}

/**
 * Where getting paid stands, per organization.
 *
 * Today it is read from the bank accounts the organizer saved (`OrganizerPayoutAccount`), which
 * is how every organizer is paid while provider transfers are off. A provider-backed status
 * (Razorpay Route / Stripe Connect) plugs in by producing this same shape - see
 * `payoutSetupFromBankAccounts` in the API, the one function that builds it.
 */
export type PayoutSetupState =
  'NOT_STARTED' | 'PENDING_VERIFICATION' | 'NEEDS_CORRECTION' | 'VERIFIED';

export interface PayoutSetupStatus {
  state: PayoutSetupState;
  /** Why it was turned down, when it was. */
  note?: string | null;
  /** e.g. "HDFC Bank ending 4321". */
  summary?: string | null;
  /** Where to set it up or check it. */
  fixPath: string;
  /** VERIFIED through a payment provider that pays automatically, not a bank account. */
  automatic?: boolean;
  /**
   * The automatic payout account the provider is still setting up (India: Razorpay Route), with
   * the exact next step. Absent when automatic payouts do not apply. Never blocks: the bank
   * account above is what the paid-ticket gate reads.
   */
  automaticSetup?: AutomaticPayoutSetup | null;
}

export interface AutomaticPayoutSetup {
  provider: 'razorpay' | 'stripe';
  state: 'NOT_STARTED' | 'IN_PROGRESS' | 'ACTION_REQUIRED' | 'VERIFIED';
  /** e.g. "Razorpay is checking your details". */
  summary: string;
  /** Exactly what to do next, in plain words; null when nothing is needed. */
  nextAction: string | null;
}

export interface ApplicationCorrection {
  /** An item key, or 'other' for a note that is about no single item. */
  key: string;
  note: string;
}

export interface OrganizerApplicationInput {
  status: string;
  name?: string | null;
  legalName?: string | null;
  legalEntityType?: string | null;
  registeredCountry?: string | null;
  registeredAddressLine1?: string | null;
  registeredCity?: string | null;
  registeredRegion?: string | null;
  registeredPostalCode?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  financeContactEmail?: string | null;
  grievanceOfficerName?: string | null;
  grievanceOfficerEmail?: string | null;
  taxRegistrationNumber?: string | null;
  /** True when the organizer said they have no tax registration. */
  saidNotTaxRegistered?: boolean;
  logoUrl?: string | null;
  description?: string | null;
  legalIdentityStatus?: string | null;
  legalIdentityReviewNote?: string | null;
  submittedForReviewAt?: Date | string | null;
  correctionsRequestedAt?: Date | string | null;
  reviewCorrections?: ApplicationCorrection[] | null;
  /** Whether any of this organizer's events sells paid tickets (drafts included). */
  hasPaidEvents: boolean;
  payout: PayoutSetupStatus;
}

export interface OrganizerApplication {
  stage: OrganizerApplicationStage;
  stageLabel: string;
  /** One sentence on what happens next. */
  stageDetail: string;
  items: ApplicationItem[];
  /** Over the items this organizer actually needs (approval, plus payout when they sell paid). */
  progress: { done: number; total: number; percent: number };
  /** The APPROVAL items still not given, by key. Empty means the application is complete. */
  missingForApproval: string[];
  /** Whether "Submit for approval" is allowed right now. The API checks the same thing. */
  canSubmit: boolean;
  /** The corrections we asked for last, with the date; kept after a resubmission for the reviewer. */
  corrections: ApplicationCorrection[];
  correctionsRequestedAt: string | null;
  submittedForReviewAt: string | null;
}

const blank = (v?: string | null) => !v || !v.trim();
const iso = (v?: Date | string | null) =>
  v ? (typeof v === 'string' ? v : v.toISOString()) : null;

type EntityKind = 'PERSON' | 'COMMUNITY' | 'BUSINESS';

/** What kind of party a legal form names, for wording only - the requirements are the same. */
export function entityKind(legalEntityType?: string | null): EntityKind {
  const t = (legalEntityType ?? '').toLowerCase();
  if (!t || t === 'individual' || t.startsWith('sole proprietor')) return 'PERSON';
  if (/society|trust|non-profit|nonprofit|charity|association|club|community/.test(t)) {
    return 'COMMUNITY';
  }
  return 'BUSINESS';
}

const LEGAL = '/organizer/settings#legal';
const PROFILE = '/organizer/settings#public-profile';

/**
 * The stage, from the stored status and the two review timestamps. `complete` is whether every
 * APPROVAL item is given; it only matters before the application is sent.
 */
export function organizerStage(
  org: Pick<
    OrganizerApplicationInput,
    'status' | 'submittedForReviewAt' | 'correctionsRequestedAt'
  >,
  complete: boolean,
): OrganizerApplicationStage {
  switch (org.status) {
    case 'APPROVED':
      return 'APPROVED';
    case 'REJECTED':
      return 'REJECTED';
    case 'SUSPENDED':
      return 'SUSPENDED';
  }
  if (org.submittedForReviewAt) return 'UNDER_REVIEW';
  if (org.correctionsRequestedAt) return 'ACTION_REQUIRED';
  return complete ? 'READY_TO_SUBMIT' : 'SETUP_INCOMPLETE';
}

/**
 * The checklist. Requirements depend on the country (India names a complaints officer by law;
 * a state and postal code wherever the market has them), on whether the organizer sells paid
 * tickets (payout setup) and, for wording, on the legal form. Nothing here asks for a document.
 */
export function organizerApplication(org: OrganizerApplicationInput): OrganizerApplication {
  const market = marketFor(org.registeredCountry);
  const kind = entityKind(org.legalEntityType);
  const india = market?.code === 'IN';
  const corrections = (org.reviewCorrections ?? []).filter((c) => c && typeof c.key === 'string');
  const awaitingCorrection = org.status === 'PENDING' && !org.submittedForReviewAt;
  const correctionFor = (key: string) =>
    awaitingCorrection && org.correctionsRequestedAt
      ? (corrections.find((c) => c.key === key)?.note ?? null)
      : null;

  const items: ApplicationItem[] = [];
  const given = new Map<string, boolean>();
  const add = (
    item: Omit<ApplicationItem, 'state' | 'note'> & { given: boolean },
    override?: { state: ApplicationItemState; note?: string | null },
  ) => {
    const correction = correctionFor(item.key);
    const { given: isGiven, ...rest } = item;
    given.set(item.key, isGiven);
    const state: ApplicationItemState =
      override?.state ?? (correction ? 'NEEDS_CORRECTION' : isGiven ? 'DONE' : 'MISSING');
    items.push({ ...rest, state, note: override?.note ?? correction });
  };

  // ── Who you legally are ──────────────────────────────────────────────────────────
  const identityGiven =
    !blank(org.legalName) && !blank(org.legalEntityType) && !blank(org.registeredCountry);
  const identityOverride =
    org.legalIdentityStatus === 'CHANGES_REQUESTED'
      ? { state: 'NEEDS_CORRECTION' as const, note: org.legalIdentityReviewNote ?? null }
      : org.legalIdentityStatus === 'PENDING_REVIEW' && identityGiven
        ? { state: 'PENDING_VERIFICATION' as const }
        : undefined;
  add(
    {
      key: 'legal-identity',
      title: 'Your legal name, legal form and country',
      instruction:
        kind === 'PERSON'
          ? 'Enter your full name exactly as on your government photo ID, choose "Individual" (or sole proprietor if you trade under your own name) and your country.'
          : kind === 'COMMUNITY'
            ? 'Enter the name exactly as on your registration certificate, choose your legal form (for example Society or Trust) and the country you are registered in.'
            : 'Enter your registered business name exactly as on your registration papers, choose your legal form and the country you are registered in.',
      requirement: 'APPROVAL',
      summary: identityGiven
        ? `${org.legalName!.trim()}, ${org.legalEntityType!.trim()}, ${market?.name ?? org.registeredCountry!.trim()}`
        : null,
      fixPath: LEGAL,
      actionLabel: identityGiven ? 'Check details' : 'Add legal details',
      given: identityGiven,
    },
    identityOverride,
  );

  // ── Address ──────────────────────────────────────────────────────────────────────
  const needsRegion = Boolean(market?.regions?.length);
  const needsPostal = Boolean(market?.postalCode);
  const addressGiven =
    !blank(org.registeredAddressLine1) &&
    !blank(org.registeredCity) &&
    (!needsRegion || !blank(org.registeredRegion)) &&
    (!needsPostal || !blank(org.registeredPostalCode));
  const addressParts = [
    org.registeredAddressLine1,
    org.registeredCity,
    org.registeredRegion,
    org.registeredPostalCode,
  ].filter((p) => !blank(p));
  const missingParts = [
    blank(org.registeredAddressLine1) && 'street address',
    blank(org.registeredCity) && 'city',
    needsRegion && blank(org.registeredRegion) && (market?.regionLabel ?? 'state').toLowerCase(),
    needsPostal && blank(org.registeredPostalCode) && (market?.postalCode?.label ?? 'postal code'),
  ].filter(Boolean) as string[];
  add({
    key: 'registered-address',
    title: kind === 'PERSON' ? 'Your address' : 'Your registered address',
    instruction:
      (kind === 'PERSON'
        ? 'Enter your home or business address.'
        : 'Enter the registered office address on your papers.') +
      ' It is printed on your buyers’ receipts.' +
      (missingParts.length && addressParts.length
        ? ` Still missing: ${missingParts.join(', ')}.`
        : ''),
    requirement: 'APPROVAL',
    summary: addressParts.length ? addressParts.map((p) => p!.trim()).join(', ') : null,
    fixPath: LEGAL,
    actionLabel: addressGiven ? 'Check address' : 'Add address',
    given: addressGiven,
  });

  // ── How buyers reach you ─────────────────────────────────────────────────────────
  const supportGiven = !blank(org.contactEmail);
  add({
    key: 'support-contact',
    title: 'A support email for your buyers',
    instruction:
      'Enter the email address ticket holders should write to about your events. It is shown on your event pages.',
    requirement: 'APPROVAL',
    summary: supportGiven
      ? [org.contactEmail!.trim(), org.contactPhone?.trim()].filter(Boolean).join(', ')
      : null,
    fixPath: PROFILE,
    actionLabel: supportGiven ? 'Check contact' : 'Add support email',
    given: supportGiven,
  });

  // ── Complaints: required by law in India, good practice elsewhere ────────────────
  const grievanceGiven = !blank(org.grievanceOfficerName) && !blank(org.grievanceOfficerEmail);
  add({
    key: 'grievance-officer',
    title: 'Who answers a customer complaint',
    instruction:
      (india
        ? 'Indian e-commerce rules require a named person who handles complaints. '
        : 'Name the person who handles complaints about your events. ') +
      (kind === 'PERSON'
        ? 'You can name yourself. Enter a name and an email.'
        : 'Enter their name and an email.'),
    requirement: india ? 'APPROVAL' : 'RECOMMENDED',
    summary: grievanceGiven
      ? `${org.grievanceOfficerName!.trim()}, ${org.grievanceOfficerEmail!.trim()}`
      : null,
    fixPath: LEGAL,
    actionLabel: grievanceGiven ? 'Check contact' : 'Add complaints contact',
    given: grievanceGiven,
  });

  // ── Getting paid: only for paid tickets ──────────────────────────────────────────
  const payout = org.payout;
  const payoutState: ApplicationItemState =
    payout.state === 'VERIFIED'
      ? 'DONE'
      : payout.state === 'PENDING_VERIFICATION'
        ? 'PENDING_VERIFICATION'
        : payout.state === 'NEEDS_CORRECTION'
          ? 'NEEDS_CORRECTION'
          : org.hasPaidEvents
            ? 'MISSING'
            : 'NOT_NEEDED';
  add(
    {
      key: 'payout-setup',
      title: 'Payout setup',
      instruction:
        payout.state === 'PENDING_VERIFICATION'
          ? 'We are checking your bank account. Nothing is needed from you unless we ask. Paid tickets go on sale once it is verified.'
          : payout.state === 'NEEDS_CORRECTION'
            ? 'We could not verify your bank account. Correct it on the Payouts page and save it again.'
            : payout.state === 'VERIFIED' && payout.automatic
              ? 'Your payout account is verified. Your earnings are paid to it automatically after each event.'
              : payout.state === 'VERIFIED' &&
                  payout.automaticSetup &&
                  payout.automaticSetup.state !== 'VERIFIED'
                ? `Your bank account is verified. Automatic payouts: ${payout.automaticSetup.summary}. ${payout.automaticSetup.nextAction ?? ''}`.trim()
                : payout.state === 'VERIFIED'
                  ? 'Your bank account is verified. Your settlements are sent to it.'
                  : 'Add the bank account your ticket money is sent to. Needed only for paid tickets; free events do not need it.',
      requirement: org.hasPaidEvents ? 'PAID_SALES' : 'RECOMMENDED',
      summary: payout.summary ?? null,
      fixPath: payout.fixPath,
      actionLabel: payout.state === 'NOT_STARTED' ? 'Set up payouts' : 'Open payouts',
      given: payout.state === 'VERIFIED',
    },
    {
      state: payoutState,
      note:
        payout.state === 'NEEDS_CORRECTION' ? (payout.note ?? null) : correctionFor('payout-setup'),
    },
  );

  // ── Recommended, never blocking ──────────────────────────────────────────────────
  add({
    key: 'finance-contact',
    title: 'A finance contact',
    instruction:
      kind === 'PERSON'
        ? 'Enter the email we write to about payouts, refunds and tax. It can be your own.'
        : 'Enter the email of whoever handles payouts, refunds and tax for you.',
    requirement: 'RECOMMENDED',
    summary: blank(org.financeContactEmail) ? null : org.financeContactEmail!.trim(),
    fixPath: LEGAL,
    actionLabel: blank(org.financeContactEmail) ? 'Add finance contact' : 'Check contact',
    given: !blank(org.financeContactEmail),
  });
  add({
    key: 'tax-registration',
    title: market?.taxRegistrationLabel
      ? `Your ${market.taxRegistrationLabel}, if you have one`
      : 'Your tax registration, if you have one',
    instruction:
      'Not needed for approval. If you are registered, add the number so it is printed on your buyers’ documents. If you are not, say so and this item is done.',
    requirement: 'RECOMMENDED',
    summary: !blank(org.taxRegistrationNumber)
      ? org.taxRegistrationNumber!.trim()
      : org.saidNotTaxRegistered
        ? 'Not registered'
        : null,
    fixPath: LEGAL,
    actionLabel: 'Open legal details',
    given: !blank(org.taxRegistrationNumber) || Boolean(org.saidNotTaxRegistered),
  });
  add({
    key: 'profile',
    title: 'A profile picture and a line about you',
    instruction: 'Shown on your event pages and your public organizer page.',
    requirement: 'RECOMMENDED',
    summary: blank(org.description) ? null : org.description!.trim().slice(0, 120),
    fixPath: PROFILE,
    actionLabel: 'Edit profile',
    given: !blank(org.logoUrl) && !blank(org.description),
  });

  /*
    Complete means every APPROVAL item is GIVEN. An item a reviewer sent back stays given: we
    cannot tell a corrected value from an uncorrected one, so the organizer fixes it and sends
    the application back, and the reviewer sees the result.
  */
  const missingForApproval = items
    .filter((i) => i.requirement === 'APPROVAL' && !given.get(i.key))
    .map((i) => i.key);
  const complete = missingForApproval.length === 0;
  const stage = organizerStage(org, complete);

  const counted = items.filter((i) => i.requirement !== 'RECOMMENDED');
  const done = counted.filter(
    (i) => i.state === 'DONE' || i.state === 'PENDING_VERIFICATION',
  ).length;
  const total = counted.length;

  return {
    stage,
    stageLabel: ORGANIZER_STAGE_LABEL[stage],
    stageDetail: stageDetail(stage, org.hasPaidEvents, payout.state),
    items,
    progress: { done, total, percent: total === 0 ? 100 : Math.round((done / total) * 100) },
    missingForApproval,
    canSubmit: complete && (stage === 'READY_TO_SUBMIT' || stage === 'ACTION_REQUIRED'),
    corrections,
    correctionsRequestedAt: iso(org.correctionsRequestedAt),
    submittedForReviewAt: iso(org.submittedForReviewAt),
  };
}

function stageDetail(
  stage: OrganizerApplicationStage,
  hasPaidEvents: boolean,
  payout: PayoutSetupState,
): string {
  switch (stage) {
    case 'SETUP_INCOMPLETE':
      return 'Finish the required items below, then submit for approval. Your progress is saved, so you can come back any time. You can build draft events meanwhile.';
    case 'READY_TO_SUBMIT':
      return 'Everything approval needs is here. Submit for approval and we will review it, usually within one working day.';
    case 'UNDER_REVIEW':
      return 'We are reviewing your details. We will email you when it is decided. You can keep building draft events.';
    case 'ACTION_REQUIRED':
      return 'We need a change before we can approve you. Fix the items marked below, then send them back for review.';
    case 'APPROVED':
      return hasPaidEvents && payout !== 'VERIFIED'
        ? 'You are approved. Free events can go on sale now; paid tickets need payout setup verified first.'
        : 'You are approved. Submit your events and they go on sale once each one is approved.';
    case 'REJECTED':
      return 'We did not approve this organization. Contact support if you would like to discuss it.';
    case 'SUSPENDED':
      return 'Sales are stopped for this organization. Contact support to find out what is needed.';
  }
}
