import { indiaState } from '@eticketsgo/shared-types';

/**
 * Pure rules for creating an organizer's Razorpay Route linked account from what the organizer
 * already gave us. No I/O: every rule here is unit-tested on its own.
 *
 * Razorpay Route v2 (docs/finance/AUTOMATED-PAYOUTS.md section 8 has the links):
 *   1. POST  /v2/accounts                              the linked account (type "route")
 *   2. POST  /v2/accounts/:id/stakeholders             the owner / signatory
 *   3. POST  /v2/accounts/:id/products                 {product_name: "route", tnc_accepted}
 *   4. PATCH /v2/accounts/:id/products/:product_id     settlement bank details + tnc_accepted
 * Razorpay then penny-tests the bank and reviews the account; the product's
 * `activation_status` moves requested -> under_review / needs_clarification -> activated.
 */

/** Business categories offered to an event organizer. Razorpay's own enum strings. */
export const ROUTE_BUSINESS_CATEGORIES = [
  {
    category: 'media_and_entertainment',
    subcategory: 'ticketing',
    label: 'Event ticketing',
  },
  { category: 'services', subcategory: 'event_planning', label: 'Event planning and management' },
  {
    category: 'services',
    subcategory: 'bands_orchestras_and_miscellaneous_entertainers',
    label: 'Performers, bands and entertainers',
  },
  { category: 'services', subcategory: 'recreation_services', label: 'Recreation and sports' },
  {
    category: 'media_and_entertainment',
    subcategory: 'amusement_parks_and_circuses',
    label: 'Amusement parks, fairs and circuses',
  },
  {
    category: 'education',
    subcategory: 'professional_courses',
    label: 'Workshops, courses and training',
  },
] as const;

export const DEFAULT_ROUTE_CATEGORY = ROUTE_BUSINESS_CATEGORIES[0];

export function isOfferedCategory(category: string, subcategory: string): boolean {
  return ROUTE_BUSINESS_CATEGORIES.some(
    (c) => c.category === category && c.subcategory === subcategory,
  );
}

/** Our legal forms (markets.ts, India) to Razorpay `business_type`. */
const BUSINESS_TYPES: Record<string, string> = {
  'sole proprietorship': 'proprietorship',
  'partnership firm': 'partnership',
  llp: 'llp',
  'private limited company': 'private_limited',
  'public limited company': 'public_limited',
  trust: 'trust',
  society: 'society',
  'hindu undivided family': 'other',
  individual: 'individual',
};

export function razorpayBusinessType(legalEntityType: string | null | undefined): string | null {
  if (!legalEntityType?.trim()) return null;
  return BUSINESS_TYPES[legalEntityType.trim().toLowerCase()] ?? null;
}

/**
 * Individuals and sole proprietors are KYC'd on the OWNER's PAN (Razorpay integration guide,
 * KYC table); every registered business type on the BUSINESS PAN.
 */
export function needsOwnerPan(businessType: string): boolean {
  return businessType === 'individual' || businessType === 'proprietorship';
}
export function needsBusinessPan(businessType: string): boolean {
  return !needsOwnerPan(businessType);
}

/** A personal PAN: 5 letters, 4 digits, 1 letter, 4th letter P. */
export const PERSONAL_PAN = /^[A-Z]{3}P[A-Z]\d{4}[A-Z]$/;
/** A business PAN: 4th letter one of C H F A T B J G L (Razorpay create-linked-account docs). */
export const BUSINESS_PAN = /^[A-Z]{3}[CHFATBJGL][A-Z]\d{4}[A-Z]$/;
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/**
 * The business PAN and GSTIN we already hold. A GSTIN carries the PAN in characters 3-12, so an
 * organizer who gave a GSTIN is never asked for the PAN again.
 */
export function savedTaxIds(kind: string | null | undefined, num: string | null | undefined) {
  const n = (num ?? '').trim().toUpperCase();
  if (kind === 'GSTIN' && GSTIN.test(n)) {
    const pan = n.slice(2, 12);
    return { gst: n, pan: BUSINESS_PAN.test(pan) ? pan : null };
  }
  if (kind === 'PAN' && BUSINESS_PAN.test(n)) return { gst: null, pan: n };
  return { gst: null, pan: null };
}

/** Indian mobile or landline as Razorpay takes it: digits only, 8-15, no +91. */
export function razorpayPhone(raw: string | null | undefined): string | null {
  let d = (raw ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d.length >= 8 && d.length <= 15 ? d : null;
}

/** Razorpay `state`: the name in capitals (2-32 characters), or the short form when longer. */
export function razorpayState(region: string | null | undefined): string | null {
  const s = indiaState(region);
  if (!s) return null;
  const name = s.name.toUpperCase();
  return name.length <= 32 ? name : s.abbr;
}

/** What we hold about the organization, as read from the database. */
export interface OrganizationFacts {
  id: string;
  name: string;
  status: string;
  legalName: string | null;
  legalEntityType: string | null;
  taxRegistrationKind: string | null;
  taxRegistrationNumber: string | null;
  registeredAddressLine1: string | null;
  registeredAddressLine2: string | null;
  registeredCity: string | null;
  registeredRegion: string | null;
  registeredPostalCode: string | null;
  registeredCountry: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  financeContactName: string | null;
  financeContactEmail: string | null;
  financeContactPhone: string | null;
}

/** The saved, verified rupee bank account (number already decrypted by the caller). */
export interface BankFacts {
  id: string;
  version: number;
  holderName: string;
  bankName: string;
  bankCode: string;
  accountLast4: string;
  verified: boolean;
}

/** The few things the organizer types in our one small form. */
export interface LinkedAccountFormInput {
  category: string;
  subcategory: string;
  /** Only when we cannot read it from their GSTIN or saved PAN. */
  businessPan?: string | null;
  stakeholderName: string;
  stakeholderEmail: string;
  /** The owner's (individual, proprietor) or the signatory's personal PAN. */
  stakeholderPan?: string | null;
  acceptTerms: boolean;
}

/** Something we hold is missing or unusable; the organizer fixes it on another page. */
export interface MissingFact {
  key: string;
  message: string;
  fixPath: string;
}

const LEGAL = '/organizer/settings#legal';
const BANK = '/organizer/payouts#bank-account';

/**
 * What stops us creating the account from saved details alone, in plain words. Empty when the
 * saved details are enough (the form then asks only for the extras).
 */
export function missingSavedFacts(org: OrganizationFacts, bank: BankFacts | null): MissingFact[] {
  const out: MissingFact[] = [];
  if (org.status !== 'APPROVED') {
    out.push({
      key: 'approval',
      message: 'Your organizer application must be approved first.',
      fixPath: '/organizer',
    });
  }
  if ((org.registeredCountry ?? '').toUpperCase() !== 'IN') {
    out.push({
      key: 'country',
      message: 'Automatic payouts in rupees are for organizations registered in India.',
      fixPath: LEGAL,
    });
  }
  const legalName = (org.legalName ?? '').trim();
  if (legalName.length < 4 || legalName.length > 200) {
    out.push({
      key: 'legalName',
      message: 'Add your legal name (4 to 200 characters) under Legal details.',
      fixPath: LEGAL,
    });
  }
  if (!razorpayBusinessType(org.legalEntityType)) {
    out.push({
      key: 'legalForm',
      message: 'Choose your legal form under Legal details.',
      fixPath: LEGAL,
    });
  }
  if (
    !org.registeredAddressLine1?.trim() ||
    !org.registeredCity?.trim() ||
    !razorpayState(org.registeredRegion) ||
    !/^[1-9]\d{5}$/.test((org.registeredPostalCode ?? '').trim())
  ) {
    out.push({
      key: 'address',
      message:
        'Add your full registered address with state and 6-digit PIN code under Legal details.',
      fixPath: LEGAL,
    });
  }
  if (!accountEmail(org)) {
    out.push({
      key: 'email',
      message: 'Add a finance contact email under Legal details.',
      fixPath: LEGAL,
    });
  }
  if (!razorpayPhone(org.financeContactPhone) && !razorpayPhone(org.contactPhone)) {
    out.push({
      key: 'phone',
      message: 'Add a finance contact phone number under Legal details.',
      fixPath: LEGAL,
    });
  }
  if (!bank) {
    out.push({ key: 'bank', message: 'Add your bank account in rupees below.', fixPath: BANK });
  } else if (!bank.verified) {
    out.push({
      key: 'bank',
      message: 'Your bank account must be verified first. We will tell you when it is.',
      fixPath: BANK,
    });
  }
  return out;
}

function accountEmail(org: OrganizationFacts): string | null {
  const e = (org.financeContactEmail ?? org.contactEmail ?? '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** Which extra fields our form must ask for, given what we already hold. */
export function formNeeds(org: OrganizationFacts) {
  const businessType = razorpayBusinessType(org.legalEntityType) ?? 'individual';
  const saved = savedTaxIds(org.taxRegistrationKind, org.taxRegistrationNumber);
  return {
    businessType,
    businessPan: needsBusinessPan(businessType) && !saved.pan,
    stakeholderPanRequired: needsOwnerPan(businessType),
    savedBusinessPan: Boolean(saved.pan),
    gst: saved.gst,
  };
}

export class LinkedAccountInputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The three Razorpay request bodies, built from saved details plus the form. Throws
 * LinkedAccountInputError naming the form field to fix.
 */
export function buildLinkedAccountRequests(
  org: OrganizationFacts,
  bank: BankFacts & { accountNumber: string },
  form: LinkedAccountFormInput,
) {
  if (missingSavedFacts(org, bank).length > 0) {
    throw new LinkedAccountInputError('saved', 'Some saved details are missing.');
  }
  if (!form.acceptTerms) {
    throw new LinkedAccountInputError('acceptTerms', 'Tick the box to agree to the terms.');
  }
  if (!isOfferedCategory(form.category, form.subcategory)) {
    throw new LinkedAccountInputError('category', 'Choose what your business does.');
  }
  const needs = formNeeds(org);
  const saved = savedTaxIds(org.taxRegistrationKind, org.taxRegistrationNumber);
  const businessPan = saved.pan ?? normalisePan(form.businessPan);
  if (needsBusinessPan(needs.businessType)) {
    if (!businessPan || !BUSINESS_PAN.test(businessPan)) {
      throw new LinkedAccountInputError(
        'businessPan',
        "Enter your business's PAN: 10 characters, the 4th one is C, F, T or another business letter.",
      );
    }
  }
  const stakeholderPan = normalisePan(form.stakeholderPan);
  if (needs.stakeholderPanRequired && !stakeholderPan) {
    throw new LinkedAccountInputError('stakeholderPan', 'Enter the PAN of the owner.');
  }
  if (stakeholderPan && !PERSONAL_PAN.test(stakeholderPan)) {
    throw new LinkedAccountInputError(
      'stakeholderPan',
      'Enter a personal PAN: 10 characters, the 4th one is P.',
    );
  }
  const stakeholderName = form.stakeholderName.trim();
  if (stakeholderName.length < 2 || stakeholderName.length > 255) {
    throw new LinkedAccountInputError(
      'stakeholderName',
      'Enter the name as it is on the PAN card.',
    );
  }
  const stakeholderEmail = form.stakeholderEmail.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(stakeholderEmail)) {
    throw new LinkedAccountInputError('stakeholderEmail', 'Enter a valid email.');
  }

  const legalName = org.legalName!.trim();
  const phone = (razorpayPhone(org.financeContactPhone) ?? razorpayPhone(org.contactPhone))!;
  const legalInfo: Record<string, string> = {};
  if (needsBusinessPan(needs.businessType) && businessPan) legalInfo.pan = businessPan;
  if (saved.gst) legalInfo.gst = saved.gst;

  const account = {
    email: accountEmail(org)!,
    phone,
    type: 'route',
    // Our id; Razorpay echoes it back and it lets a person match the two (max 20 characters).
    reference_id: org.id.slice(0, 20),
    legal_business_name: legalName,
    customer_facing_business_name: org.name.trim().slice(0, 255) || legalName,
    business_type: needs.businessType,
    contact_name: (org.financeContactName ?? stakeholderName).trim().slice(0, 255),
    profile: {
      category: form.category,
      subcategory: form.subcategory,
      addresses: {
        registered: {
          street1: org.registeredAddressLine1!.trim().slice(0, 100),
          street2:
            (org.registeredAddressLine2 ?? '').trim().slice(0, 100) ||
            org.registeredCity!.trim().slice(0, 100),
          city: org.registeredCity!.trim().slice(0, 100),
          state: razorpayState(org.registeredRegion)!,
          postal_code: org.registeredPostalCode!.trim(),
          country: 'IN',
        },
      },
    },
    ...(Object.keys(legalInfo).length > 0 ? { legal_info: legalInfo } : {}),
    notes: { organizationId: org.id },
  };
  const stakeholder = {
    name: stakeholderName,
    email: stakeholderEmail,
    ...(stakeholderPan ? { kyc: { pan: stakeholderPan } } : {}),
    notes: { organizationId: org.id },
  };
  const settlements = {
    settlements: {
      account_number: bank.accountNumber,
      ifsc_code: bank.bankCode.trim().toUpperCase(),
      beneficiary_name: bank.holderName.trim(),
    },
    tnc_accepted: true,
  };
  return { account, stakeholder, settlements };
}

function normalisePan(v: string | null | undefined): string | null {
  const s = (v ?? '').replace(/\s/g, '').toUpperCase();
  return s ? s : null;
}

// ─── Status, in plain words ─────────────────────────────────────────────────────────

/** One open Razorpay requirement, as stored (never the value itself). */
export interface RouteRequirement {
  fieldReference: string;
  reasonCode: string;
}

/** Razorpay's requirement `field_reference` in the organizer's words. */
const FIELD_WORDS: Array<[RegExp, string]> = [
  [/settlements|bank|account_number|ifsc|beneficiary/i, 'your bank account details'],
  [/legal_info\.pan|business_pan/i, "your business's PAN"],
  [/legal_info\.gst|gst/i, 'your GSTIN'],
  [/kyc\.pan|stakeholder.*pan|individual_proof_of_identification|pan/i, "the owner's PAN"],
  [/address/i, 'your registered address'],
  [/legal_business_name|business_name/i, 'your legal name'],
  [/business_type/i, 'your legal form'],
  [/category|subcategory|business_model/i, 'what your business does'],
  [/name/i, 'the name on the PAN'],
  [/email/i, 'the contact email'],
  [/phone|contact_number/i, 'the contact phone number'],
  [/proof|document|certificate|cancelled_cheque|aadhaar|passport/i, 'a document'],
];

export function requirementWords(r: RouteRequirement): string {
  const what =
    FIELD_WORDS.find(([re]) => re.test(r.fieldReference))?.[1] ??
    r.fieldReference.replace(/[._]/g, ' ');
  switch (r.reasonCode) {
    case 'field_missing':
      return `Razorpay needs ${what}.`;
    case 'document_missing':
      return `Razorpay needs a document for ${what}. Contact ETicketsGo support to send it.`;
    case 'kyc_failed':
      return `Razorpay could not verify ${what}. Check it and send the form again.`;
    case 'needs_clarification':
    default:
      return `Razorpay asked us to correct ${what}. Check it and send the form again.`;
  }
}

export type RouteSetupState = 'NOT_STARTED' | 'IN_PROGRESS' | 'ACTION_REQUIRED' | 'VERIFIED';

/**
 * Where Route onboarding stands and the exact next action, from what we stored. `activation` is
 * the Route product's activation_status; `accountId` the linked account (null before step 1).
 */
export function routeSetupState(input: {
  accountId: string | null;
  productId: string | null;
  activation: string | null;
  requirements: RouteRequirement[];
  lastError: string | null;
}): { state: RouteSetupState; summary: string; nextAction: string | null } {
  if (!input.accountId) {
    return input.lastError
      ? {
          state: 'ACTION_REQUIRED',
          summary: 'Razorpay could not create your payout account.',
          nextAction: `${input.lastError} Check the form and send it again.`,
        }
      : {
          state: 'NOT_STARTED',
          summary: 'Not set up',
          nextAction: 'Fill in the short form on the Payouts page to get paid automatically.',
        };
  }
  if (!input.productId || !input.activation) {
    return {
      state: 'ACTION_REQUIRED',
      summary: 'Your payout account is half set up.',
      nextAction: input.lastError
        ? `${input.lastError} Send the form on the Payouts page again to finish it.`
        : 'Send the form on the Payouts page again to finish it.',
    };
  }
  switch (input.activation) {
    case 'activated':
      return { state: 'VERIFIED', summary: 'Verified by Razorpay', nextAction: null };
    case 'needs_clarification':
      return {
        state: 'ACTION_REQUIRED',
        summary: 'Razorpay needs a correction',
        nextAction:
          input.requirements.length > 0
            ? input.requirements.map(requirementWords).join(' ')
            : 'Razorpay asked for a correction. Check your details and send the form again.',
      };
    case 'suspended':
      return {
        state: 'ACTION_REQUIRED',
        summary: 'Suspended by Razorpay',
        nextAction:
          'Contact ETicketsGo support. Until it is resolved you are paid by bank transfer.',
      };
    case 'under_review':
      return {
        state: 'IN_PROGRESS',
        summary: 'Razorpay is checking your details',
        nextAction: 'Nothing to do. Razorpay usually takes 2 to 7 working days.',
      };
    case 'requested':
    default:
      return input.requirements.length > 0
        ? {
            state: 'ACTION_REQUIRED',
            summary: 'Razorpay needs more details',
            nextAction: input.requirements.map(requirementWords).join(' '),
          }
        : {
            state: 'IN_PROGRESS',
            summary: 'Razorpay is checking your bank account',
            nextAction: 'Nothing to do. This usually takes a few minutes to a few days.',
          };
  }
}

/** Razorpay's `requirements[]` reduced to what we store: field and reason, never values. */
export function storedRequirements(raw: unknown): RouteRequirement[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => r as { field_reference?: unknown; reason_code?: unknown })
    .filter((r) => typeof r.field_reference === 'string')
    .map((r) => ({
      fieldReference: String(r.field_reference).slice(0, 200),
      reasonCode:
        typeof r.reason_code === 'string' ? r.reason_code.slice(0, 60) : 'needs_clarification',
    }))
    .slice(0, 30);
}

/** Map a Route product activation_status to our account columns. */
export function onboardingFromActivation(activation: string | null): {
  onboardingStatus: 'ONBOARDING' | 'PENDING_VERIFICATION' | 'RESTRICTED' | 'ENABLED' | 'DISABLED';
  payoutsEnabled: boolean;
} {
  switch (activation) {
    case 'activated':
      return { onboardingStatus: 'ENABLED', payoutsEnabled: true };
    case 'needs_clarification':
      return { onboardingStatus: 'RESTRICTED', payoutsEnabled: false };
    case 'suspended':
      return { onboardingStatus: 'DISABLED', payoutsEnabled: false };
    case 'under_review':
      return { onboardingStatus: 'PENDING_VERIFICATION', payoutsEnabled: false };
    default:
      return { onboardingStatus: 'ONBOARDING', payoutsEnabled: false };
  }
}

/** The stored account columns the Route setup state is read from. */
export interface RouteAccountFacts {
  providerAccountId: string | null;
  accountSource: string | null;
  routeProductId: string | null;
  routeActivationStatus: string | null;
  routeRequirements: unknown;
  routeLastError: string | null;
  onboardingStatus: string;
}

/** Route setup state from the stored row: what the checklist and the Payouts page show. */
export function routeSetupFromAccount(account: RouteAccountFacts | null) {
  // An id connected by hand (before the API flow, or by a Super Admin) has no Route product row.
  if (account?.providerAccountId && account.accountSource !== 'API') {
    return routeSetupState({
      accountId: account.providerAccountId,
      productId: 'connected',
      activation:
        account.onboardingStatus === 'ENABLED'
          ? 'activated'
          : account.onboardingStatus === 'DISABLED'
            ? 'suspended'
            : account.onboardingStatus === 'RESTRICTED'
              ? 'needs_clarification'
              : 'under_review',
      requirements: [],
      lastError: null,
    });
  }
  /*
    Razorpay activated the account, but our side paused it (`onboardingStatus` not ENABLED): the
    organizer changed or disputed the bank account, and Razorpay still holds the old one.
  */
  if (account?.routeActivationStatus === 'activated' && account.onboardingStatus !== 'ENABLED') {
    return {
      state: 'ACTION_REQUIRED' as const,
      summary: 'Automatic payouts are paused: your bank account changed',
      nextAction:
        'Once your new bank account is verified, send the form on the Payouts page again so Razorpay pays into it.',
    };
  }
  return routeSetupState({
    accountId: account?.providerAccountId ?? null,
    productId: account?.routeProductId ?? null,
    activation: account?.routeActivationStatus ?? null,
    requirements: asRequirements(account?.routeRequirements),
    lastError: account?.routeLastError ?? null,
  });
}

/** The stored `routeRequirements` JSON back as requirements; anything malformed is dropped. */
function asRequirements(json: unknown): RouteRequirement[] {
  if (!Array.isArray(json)) return [];
  return json.filter(
    (r): r is RouteRequirement =>
      !!r && typeof r.fieldReference === 'string' && typeof r.reasonCode === 'string',
  );
}

/**
 * The bank Razorpay pays into is no longer the organizer's current verified rupee account: they
 * saved new details or disputed them. Automatic Route payouts must pause until it is re-sent.
 */
export function routeBankOutOfDate(
  account: {
    accountSource: string | null;
    routeBankAccountId: string | null;
    routeBankVersion: number | null;
  },
  bank: { id: string; version: number; verified: boolean } | null,
): boolean {
  if (account.accountSource !== 'API' || !account.routeBankAccountId) return false;
  return (
    !bank ||
    !bank.verified ||
    bank.id !== account.routeBankAccountId ||
    bank.version !== account.routeBankVersion
  );
}
