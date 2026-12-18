import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@eticketsgo/shared-types';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { OrgAccessService } from '../../tenancy/org-access.service';
import { AuditService } from '../../audit/audit.service';
import { AppException, ErrorCodes } from '../../common/errors';
import type { RequestUser } from '../../common/decorators';
import { bankKey, decryptAccountNumber } from '../../payouts/bank-secret';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import type { RouteProductAnswer } from '../provider/razorpay-payment.provider';
import { optInVerifiedAccounts } from '../settlement/automatic-opt-in';
import { isMissingCredential, razorpayNotConfigured } from './razorpay-link-failure';
import {
  buildLinkedAccountRequests,
  DEFAULT_ROUTE_CATEGORY,
  formNeeds,
  LinkedAccountInputError,
  missingSavedFacts,
  onboardingFromActivation,
  ROUTE_BUSINESS_CATEGORIES,
  routeBankOutOfDate,
  routeSetupFromAccount,
  storedRequirements,
  type BankFacts,
  type LinkedAccountFormInput,
  type OrganizationFacts,
  type RouteAccountFacts,
} from './linked-account-request';

const PROVIDER = 'razorpay';
const MANAGE_ROLES = [Role.ORGANIZER_OWNER];
const VIEW_ROLES = [Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER];
/** A submission that crashed mid-way frees its claim after this long. */
const SUBMIT_CLAIM_MS = 2 * 60 * 1000;

/** The Route onboarding surface of the Razorpay adapter. Checked at runtime. */
export interface LinkedAccountAdapter {
  createLinkedAccount(
    body: Record<string, unknown>,
  ): Promise<{ id: string; status: string | null }>;
  editLinkedAccount(
    accountId: string,
    body: Record<string, unknown>,
  ): Promise<{ id: string; status: string | null }>;
  createStakeholder(accountId: string, body: Record<string, unknown>): Promise<{ id: string }>;
  editStakeholder(
    accountId: string,
    stakeholderId: string,
    body: Record<string, unknown>,
  ): Promise<{ id: string }>;
  requestRouteProduct(accountId: string): Promise<RouteProductAnswer>;
  updateRouteProduct(
    accountId: string,
    productId: string,
    body: Record<string, unknown>,
  ): Promise<RouteProductAnswer>;
  getRouteProduct(accountId: string, productId: string): Promise<RouteProductAnswer>;
  getLinkedAccountReference?(accountId: string): Promise<string | null>;
  getConnectedAccount?(accountId: string): Promise<{
    detailsSubmitted: boolean;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    requirementsCurrentlyDue: string[];
    disabledReason?: string | null;
  }>;
}

const ORG_FACTS = {
  id: true,
  name: true,
  status: true,
  legalName: true,
  legalEntityType: true,
  taxRegistrationKind: true,
  taxRegistrationNumber: true,
  registeredAddressLine1: true,
  registeredAddressLine2: true,
  registeredCity: true,
  registeredRegion: true,
  registeredPostalCode: true,
  registeredCountry: true,
  contactEmail: true,
  contactPhone: true,
  financeContactName: true,
  financeContactEmail: true,
  financeContactPhone: true,
} as const;

/** What the organizer console shows on the Payouts page and what the form needs. */
export interface LinkedAccountView {
  organizationId: string;
  /** Route switched on for the platform. Off: the organizer is paid by bank transfer. */
  available: boolean;
  setup: ReturnType<typeof routeSetupFromAccount>;
  /** Created by ETicketsGo from the organizer's details (API), or connected by staff. */
  source: 'API' | 'LINKED' | 'ADMIN' | null;
  hasAccount: boolean;
  automaticPayouts: boolean;
  /** Things we hold that are missing; fixed on another page before the form can be sent. */
  missing: Array<{ key: string; message: string; fixPath: string }>;
  /** What we will send, so the organizer can check it. Never the account number or a PAN. */
  prefill: {
    legalName: string | null;
    legalForm: string | null;
    address: string | null;
    email: string | null;
    phoneLast4: string | null;
    bank: string | null;
    category: string;
    subcategory: string;
    stakeholderName: string;
    stakeholderEmail: string;
  };
  /** Extra fields the form must show. */
  needs: { businessPan: boolean; stakeholderPanRequired: boolean; stakeholderPanOptional: boolean };
  categories: ReadonlyArray<{ category: string; subcategory: string; label: string }>;
  /** The form may be sent (again): nothing missing, and the account is not already verified. */
  canSubmit: boolean;
}

/**
 * Razorpay Route linked accounts, created through Razorpay's API from what the organizer already
 * gave us (organizer application + verified rupee bank account), plus the few extra fields
 * Razorpay requires, typed once in one form. The organizer never sees or types a Razorpay id.
 *
 * Steps (each recorded as it succeeds, so a resubmission continues where the last one stopped and
 * never creates a second account): linked account -> stakeholder -> Route product -> settlement
 * bank details. Razorpay then penny-tests the bank and reviews; webhooks
 * (`product.route.*`, `account.*`) and the automatic payout job read the product status back.
 *
 * Privacy: PANs and the account number are sent to Razorpay and never stored by us. We keep only
 * ids, the activation status and the field names Razorpay still asks about.
 */
@Injectable()
export class RazorpayLinkedAccountService {
  private readonly logger = new Logger(RazorpayLinkedAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
    private readonly resolver: PaymentProviderResolver,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  private routeEnabled(): boolean {
    const raw = this.config.get<string | boolean>('RAZORPAY_ROUTE_ENABLED');
    return raw === true || raw === 'true';
  }

  private adapter(): LinkedAccountAdapter {
    let p: unknown;
    try {
      p = this.resolver.get(PROVIDER);
    } catch (err) {
      if (isMissingCredential(err)) throw razorpayNotConfigured();
      throw err;
    }
    const a = p as Partial<LinkedAccountAdapter> | null;
    if (
      !a ||
      typeof a.createLinkedAccount !== 'function' ||
      typeof a.requestRouteProduct !== 'function' ||
      typeof a.updateRouteProduct !== 'function' ||
      typeof a.getRouteProduct !== 'function'
    ) {
      throw razorpayNotConfigured();
    }
    return a as LinkedAccountAdapter;
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────────────

  async view(user: RequestUser, organizationId: string): Promise<LinkedAccountView> {
    await this.access.assertMember(user, organizationId, VIEW_ROLES);
    // Best effort: a stale status is better than an error page.
    await this.refresh(organizationId).catch(() => undefined);
    return this.buildView(organizationId, user);
  }

  private async buildView(organizationId: string, user?: RequestUser): Promise<LinkedAccountView> {
    const [org, bank, account] = await Promise.all([
      this.orgFacts(organizationId),
      this.bankFacts(organizationId),
      this.prisma.organizerPaymentAccount.findUnique({
        where: { organizationId_provider: { organizationId, provider: PROVIDER } },
      }),
    ]);
    const needs = formNeeds(org);
    const setup = this.setupOf(account);
    const missing = missingSavedFacts(org, bank);
    const owner = user ? await this.prisma.user.findUnique({ where: { id: user.id } }) : null;
    const phone = (org.financeContactPhone ?? org.contactPhone ?? '').replace(/\D/g, '');
    const source = (account?.accountSource as LinkedAccountView['source']) ?? null;
    return {
      organizationId,
      available: this.routeEnabled(),
      setup,
      source: account?.providerAccountId ? (source ?? 'LINKED') : null,
      hasAccount: Boolean(account?.providerAccountId),
      automaticPayouts: Boolean(account?.automaticPayoutsAt),
      missing,
      prefill: {
        legalName: org.legalName,
        legalForm: org.legalEntityType,
        address: [
          org.registeredAddressLine1,
          org.registeredAddressLine2,
          org.registeredCity,
          org.registeredRegion,
          org.registeredPostalCode,
        ]
          .filter((x) => x?.trim())
          .join(', '),
        email: org.financeContactEmail ?? org.contactEmail,
        phoneLast4: phone ? phone.slice(-4) : null,
        bank: bank ? `${bank.bankName} ending ${bank.accountLast4}` : null,
        category: account?.businessCategory ?? DEFAULT_ROUTE_CATEGORY.category,
        subcategory: account?.businessSubcategory ?? DEFAULT_ROUTE_CATEGORY.subcategory,
        stakeholderName:
          (needs.stakeholderPanRequired ? org.legalName : org.financeContactName) ??
          owner?.fullName ??
          '',
        stakeholderEmail: org.financeContactEmail ?? owner?.email ?? '',
      },
      needs: {
        businessPan: needs.businessPan,
        stakeholderPanRequired: needs.stakeholderPanRequired,
        stakeholderPanOptional: !needs.stakeholderPanRequired,
      },
      categories: ROUTE_BUSINESS_CATEGORIES,
      canSubmit:
        this.routeEnabled() &&
        missing.length === 0 &&
        setup.state !== 'VERIFIED' &&
        // An id staff connected by hand is not ours to edit through the API.
        (!account?.providerAccountId || account.accountSource === 'API'),
    };
  }

  /** Route setup state from the stored row: what the checklist and the Payouts page show. */
  setupOf(account: RouteAccountFacts | null) {
    return routeSetupFromAccount(account);
  }

  // ─── The one form ──────────────────────────────────────────────────────────────────

  async submit(
    user: RequestUser,
    organizationId: string,
    form: LinkedAccountFormInput,
  ): Promise<LinkedAccountView> {
    await this.access.assertMember(user, organizationId, MANAGE_ROLES);
    if (!this.routeEnabled()) throw razorpayNotConfigured();
    const org = await this.orgFacts(organizationId);
    const bank = await this.bankFacts(organizationId);
    const missing = missingSavedFacts(org, bank);
    if (missing.length > 0 || !bank) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        missing.map((m) => m.message).join(' '),
        HttpStatus.CONFLICT,
        { missing },
      );
    }
    const existing = await this.prisma.organizerPaymentAccount.findUnique({
      where: { organizationId_provider: { organizationId, provider: PROVIDER } },
    });
    if (existing?.providerAccountId && existing.accountSource !== 'API') {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Your payout account was connected by ETicketsGo. Contact support to change it.',
        HttpStatus.CONFLICT,
      );
    }
    // Nothing to send: activated and not paused for a bank change.
    if (existing?.routeActivationStatus === 'activated' && existing.onboardingStatus === 'ENABLED')
      return this.buildView(organizationId, user);

    const full = await this.prisma.organizerPayoutAccount.findUniqueOrThrow({
      where: { id: bank.id },
      select: { accountCipher: true },
    });
    let requests: ReturnType<typeof buildLinkedAccountRequests>;
    try {
      const accountNumber = decryptAccountNumber(
        full.accountCipher,
        bankKey(this.config.get<string>('PAYOUT_BANK_ENCRYPTION_KEY')),
      );
      requests = buildLinkedAccountRequests(org, { ...bank, accountNumber }, form);
    } catch (err) {
      if (err instanceof LinkedAccountInputError) {
        throw new AppException(ErrorCodes.VALIDATION_FAILED, err.message, HttpStatus.BAD_REQUEST, {
          field: err.field,
        });
      }
      this.logger.error(
        `saved bank details unreadable for ${organizationId}: ${(err as Error).name}`,
      );
      throw new AppException(
        ErrorCodes.CONFLICT,
        'We could not read your saved bank account. Save it again on this page.',
        HttpStatus.CONFLICT,
      );
    }
    const adapter = this.adapter();

    // One submission at a time per organization: two clicks never create two Razorpay accounts.
    const row = await this.prisma.organizerPaymentAccount.upsert({
      where: { organizationId_provider: { organizationId, provider: PROVIDER } },
      create: {
        organizationId,
        provider: PROVIDER,
        accountType: 'route_linked',
        country: 'IN',
        defaultCurrency: 'inr',
        accountSource: 'API',
      },
      update: {},
    });
    const claimAt = new Date();
    const claimed = await this.prisma.organizerPaymentAccount.updateMany({
      where: {
        id: row.id,
        OR: [
          { routeSubmittingAt: null },
          { routeSubmittingAt: { lt: new Date(Date.now() - SUBMIT_CLAIM_MS) } },
        ],
      },
      data: {
        routeSubmittingAt: claimAt,
        businessCategory: form.category,
        businessSubcategory: form.subcategory,
      },
    });
    if (claimed.count !== 1) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Your details are already being sent to Razorpay. Wait a minute and refresh the page.',
        HttpStatus.CONFLICT,
      );
    }

    const steps: string[] = [];
    try {
      const current = await this.prisma.organizerPaymentAccount.findUniqueOrThrow({
        where: { id: row.id },
      });
      const correcting = current.routeActivationStatus === 'needs_clarification';

      // 1. Linked account.
      let accountId = current.providerAccountId;
      if (!accountId) {
        accountId = await this.createAccount(
          adapter,
          row.id,
          organizationId,
          user,
          requests.account,
        );
        steps.push('account');
      } else if (correcting) {
        // Razorpay asked for a correction: send the saved details again (email and type stay).
        const { email: _e, type: _t, reference_id: _r, ...editable } = requests.account;
        await this.step(row.id, () => adapter.editLinkedAccount(accountId!, editable));
        steps.push('account-corrected');
      }

      // 2. Stakeholder (owner / signatory).
      if (!current.routeStakeholderId) {
        const st = await this.step(row.id, () =>
          adapter.createStakeholder(accountId!, requests.stakeholder),
        );
        await this.prisma.organizerPaymentAccount.update({
          where: { id: row.id },
          data: { routeStakeholderId: st.id || null },
        });
        steps.push('stakeholder');
      } else if (correcting) {
        await this.step(row.id, () =>
          adapter.editStakeholder(accountId!, current.routeStakeholderId!, requests.stakeholder),
        );
        steps.push('stakeholder-corrected');
      }

      // 3. Route product.
      let productId = current.routeProductId;
      if (!productId) {
        const p = await this.step(row.id, () => adapter.requestRouteProduct(accountId!));
        productId = p.id;
        await this.saveProduct(row.id, p);
        steps.push('product');
      }

      // 4. Settlement bank details + terms (again whenever the saved bank changed or on correction).
      if (
        current.routeBankAccountId !== bank.id ||
        current.routeBankVersion !== bank.version ||
        correcting ||
        !current.routeActivationStatus
      ) {
        const p = await this.step(row.id, () =>
          adapter.updateRouteProduct(accountId!, productId!, requests.settlements),
        );
        await this.saveProduct(row.id, p, bank);
        steps.push('settlements');
      }
      await this.prisma.organizerPaymentAccount.update({
        where: { id: row.id },
        data: { routeLastError: null },
      });
    } finally {
      // Only our own claim: a later submission that took over an expired claim keeps its own.
      await this.prisma.organizerPaymentAccount.updateMany({
        where: { id: row.id, routeSubmittingAt: claimAt },
        data: { routeSubmittingAt: null },
      });
      await this.audit
        .record({
          actorUserId: user.id,
          organizationId,
          action: 'RAZORPAY_LINKED_ACCOUNT_SUBMITTED',
          entityType: 'OrganizerPaymentAccount',
          entityId: row.id,
          // Step names only: never a PAN, an account number or a name.
          metadata: { steps, category: form.category, subcategory: form.subcategory },
        })
        .catch(() => undefined);
    }
    await optInVerifiedAccounts(this.prisma, this.config, this.audit, { organizationId }).catch(
      () => undefined,
    );
    return this.buildView(organizationId, user);
  }

  /** Step 1, with recovery of an account Razorpay made but whose answer we lost. */
  private async createAccount(
    adapter: LinkedAccountAdapter,
    rowId: string,
    organizationId: string,
    user: RequestUser,
    body: Record<string, unknown>,
  ): Promise<string> {
    let accountId: string;
    try {
      const created = await adapter.createLinkedAccount(body);
      accountId = created.id;
    } catch (err) {
      /*
        Razorpay keeps no idempotency key for account creation. If an earlier try created the
        account and its answer was lost, the retry is refused naming the existing account (the
        email is already registered). That id is adopted - only if no other organization owns it.
      */
      const existing = existingAccountIn(err);
      if (!existing) throw await this.refusal(rowId, err);
      /*
        The email match alone is not proof: an account made by hand, or for another of our
        organizations, can share it. Adopted only when Razorpay says WE made it for THIS
        organization (`reference_id`, set from our organization id at creation).
      */
      const reference = await adapter.getLinkedAccountReference?.(existing).catch(() => null);
      if (reference !== String(body.reference_id ?? '')) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'Razorpay already has a payout account with this email that we did not create for your organization. Use a different finance contact email under Legal details, or contact support.',
          HttpStatus.CONFLICT,
        );
      }
      accountId = existing;
    }
    if (!/^acc_[A-Za-z0-9]+$/.test(accountId)) {
      throw await this.refusal(rowId, { message: 'Razorpay returned no account id.' });
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`razorpay-linked:${accountId}`}))`;
      const owner = await tx.organizerPaymentAccount.findFirst({
        where: {
          provider: PROVIDER,
          providerAccountId: accountId,
          organizationId: { not: organizationId },
        },
        select: { id: true },
      });
      if (owner) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'Razorpay already has a payout account with this email for another organization. Use a different finance contact email under Legal details, or contact support.',
          HttpStatus.CONFLICT,
        );
      }
      await tx.organizerPaymentAccount.update({
        where: { id: rowId },
        data: {
          providerAccountId: accountId,
          accountSource: 'API',
          accountType: 'route_linked',
          onboardingStatus: 'ONBOARDING',
          detailsSubmitted: true,
          routeLastError: null,
        },
      });
    });
    await this.audit
      .record({
        actorUserId: user.id,
        organizationId,
        action: 'RAZORPAY_LINKED_ACCOUNT_CREATED',
        entityType: 'OrganizerPaymentAccount',
        entityId: rowId,
        metadata: { linkedAccountId: accountId },
      })
      .catch(() => undefined);
    return accountId;
  }

  /** Run one Razorpay call; a refusal is stored in plain words and thrown as one. */
  private async step<T>(rowId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      throw await this.refusal(rowId, err);
    }
  }

  private async refusal(rowId: string, err: unknown): Promise<AppException> {
    if (err instanceof AppException) return err;
    if (isMissingCredential(err)) return razorpayNotConfigured();
    const e = (err ?? {}) as {
      statusCode?: unknown;
      error?: { description?: unknown; field?: unknown };
      message?: unknown;
    };
    const status = typeof e.statusCode === 'number' ? e.statusCode : 0;
    const raw =
      typeof e.error?.description === 'string'
        ? e.error.description
        : typeof e.message === 'string'
          ? e.message
          : 'unknown error';
    const said = redactValues(raw).slice(0, 300);
    this.logger.error(`Razorpay refused a linked-account step: [${status || 'no status'}] ${said}`);
    /*
      Our account cannot do this at all. Probed on the QA test account 2026-12-17 (Route off):
      POST /v2/accounts answered 403 "Access is forbidden"; /v1/transfers 400 "The requested URL
      was not found on the server". Neither is the organizer's input.
    */
    if (
      status === 401 ||
      status === 403 ||
      /requested url was not found|access is forbidden/i.test(raw)
    ) {
      return razorpayNotConfigured();
    }
    if (status >= 400 && status < 500 && status !== 429) {
      await this.prisma.organizerPaymentAccount
        .update({ where: { id: rowId }, data: { routeLastError: `Razorpay said: ${said}` } })
        .catch(() => undefined);
      return new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `Razorpay could not accept these details: ${said}`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    return new AppException(
      ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
      'Razorpay is not answering right now. Your details are kept; send the form again in a few minutes.',
      HttpStatus.SERVICE_UNAVAILABLE,
      { retryable: true },
    );
  }

  /**
   * Store the Route product's state. `sentBank` is the bank account just sent to Razorpay (step 4);
   * without it the stored one stands, and an activated account is PAUSED (RESTRICTED, so no
   * automatic release) while Razorpay still holds a bank the organizer has since changed.
   */
  private async saveProduct(
    rowId: string,
    p: RouteProductAnswer,
    sentBank?: BankFacts,
    attempt = 0,
  ): Promise<void> {
    const row = await this.prisma.organizerPaymentAccount.findUniqueOrThrow({
      where: { id: rowId },
      select: {
        organizationId: true,
        accountSource: true,
        routeBankAccountId: true,
        routeBankVersion: true,
        updatedAt: true,
      },
    });
    const bankNow = sentBank ?? (await this.bankFacts(row.organizationId));
    const stored = sentBank
      ? { ...row, routeBankAccountId: sentBank.id, routeBankVersion: sentBank.version }
      : row;
    const paused = p.activationStatus === 'activated' && routeBankOutOfDate(stored, bankNow);
    const mapped = paused
      ? { onboardingStatus: 'RESTRICTED' as const, payoutsEnabled: false }
      : onboardingFromActivation(p.activationStatus);
    /*
      Conditional on the row being unchanged since it was read: a bank save that paused the
      account in between (pauseRouteForBankChange) must never be overwritten with ENABLED. On a
      miss the decision is taken again from fresh reads.
    */
    const written = await this.prisma.organizerPaymentAccount.updateMany({
      where: { id: rowId, updatedAt: row.updatedAt },
      data: {
        ...(p.id ? { routeProductId: p.id } : {}),
        routeActivationStatus: p.activationStatus,
        routeRequirements: storedRequirements(p.requirements) as unknown as Prisma.InputJsonValue,
        routeStatusAt: new Date(),
        onboardingStatus: mapped.onboardingStatus,
        payoutsEnabled: mapped.payoutsEnabled,
        chargesEnabled: mapped.payoutsEnabled,
        requirementsDue: storedRequirements(p.requirements).map((r) => r.fieldReference),
        ...(sentBank
          ? { routeBankAccountId: sentBank.id, routeBankVersion: sentBank.version }
          : {}),
      },
    });
    if (written.count === 0) {
      if (attempt >= 2) throw new Error('Payout account changed while its status was saved.');
      await this.saveProduct(rowId, p, sentBank, attempt + 1);
    }
  }

  // ─── Status sync (page load, webhooks, the automatic payout job) ──────────────────

  /** Read the Route product (or, for an id connected by hand, the account) back from Razorpay. */
  async refresh(organizationId: string): Promise<boolean> {
    // Route off (the PROD default): never call Razorpay and never rewrite a dashboard-linked
    // account's status here; RazorpayConnectService keeps its existing mapping.
    if (!this.routeEnabled()) return false;
    const row = await this.prisma.organizerPaymentAccount.findUnique({
      where: { organizationId_provider: { organizationId, provider: PROVIDER } },
    });
    if (!row?.providerAccountId) return false;
    const adapter = this.adapter();
    const before = row.routeActivationStatus ?? row.onboardingStatus;
    if (row.routeProductId) {
      const p = await adapter.getRouteProduct(row.providerAccountId, row.routeProductId);
      await this.saveProduct(row.id, p);
    } else if (row.accountSource !== 'API' && adapter.getConnectedAccount) {
      const s = await adapter.getConnectedAccount(row.providerAccountId);
      await this.prisma.organizerPaymentAccount.update({
        where: { id: row.id },
        data: {
          onboardingStatus: s.disabledReason
            ? 'DISABLED'
            : s.chargesEnabled
              ? 'ENABLED'
              : s.requirementsCurrentlyDue.length > 0
                ? 'RESTRICTED'
                : 'PENDING_VERIFICATION',
          chargesEnabled: s.chargesEnabled,
          payoutsEnabled: s.payoutsEnabled,
          detailsSubmitted: s.detailsSubmitted,
          requirementsDue: s.requirementsCurrentlyDue,
          routeStatusAt: new Date(),
        },
      });
    } else {
      return false;
    }
    const after = await this.prisma.organizerPaymentAccount.findUniqueOrThrow({
      where: { id: row.id },
    });
    const now = after.routeActivationStatus ?? after.onboardingStatus;
    if (now !== before) {
      await this.audit
        .record({
          organizationId,
          action: 'RAZORPAY_LINKED_ACCOUNT_STATUS_CHANGED',
          entityType: 'OrganizerPaymentAccount',
          entityId: row.id,
          metadata: { from: before, to: now },
        })
        .catch(() => undefined);
    }
    await optInVerifiedAccounts(this.prisma, this.config, this.audit, { organizationId });
    return true;
  }

  /**
   * A Route account webhook (`product.route.*`, `account.*`). The payload only tells us WHICH
   * account changed; the state is read back from Razorpay, so a forged or reordered event can
   * never set it. False when the account is not one of ours.
   */
  async onAccountEvent(linkedAccountId: string): Promise<boolean> {
    if (!this.routeEnabled()) return false;
    if (!/^acc_[A-Za-z0-9]+$/.test(linkedAccountId)) return false;
    const row = await this.prisma.organizerPaymentAccount.findFirst({
      where: { provider: PROVIDER, providerAccountId: linkedAccountId },
      select: { organizationId: true },
    });
    if (!row) return false;
    return this.refresh(row.organizationId);
  }

  /** The job: re-read accounts still waiting on Razorpay (a missed webhook). */
  async refreshPending(limit = 20): Promise<number> {
    if (!this.routeEnabled()) return 0;
    const rows = await this.prisma.organizerPaymentAccount.findMany({
      where: {
        provider: PROVIDER,
        providerAccountId: { not: null },
        routeProductId: { not: null },
        OR: [
          { routeActivationStatus: null },
          { routeActivationStatus: { notIn: ['activated', 'suspended'] } },
        ],
      },
      orderBy: { routeStatusAt: 'asc' },
      select: { organizationId: true },
      take: limit,
    });
    let n = 0;
    for (const r of rows) {
      if (await this.refresh(r.organizationId).catch(() => false)) n += 1;
    }
    return n;
  }

  // ─── Facts ─────────────────────────────────────────────────────────────────────────

  private async orgFacts(organizationId: string): Promise<OrganizationFacts> {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: ORG_FACTS,
    });
    if (!org) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Organization not found.', HttpStatus.NOT_FOUND);
    }
    return org;
  }

  /** The newest rupee bank account; `verified` only when staff verified it and nobody disputes it. */
  private async bankFacts(organizationId: string): Promise<BankFacts | null> {
    const b = await this.prisma.organizerPayoutAccount.findFirst({
      where: { organizationId, currency: { in: ['INR', 'inr'] } },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        version: true,
        holderName: true,
        bankName: true,
        bankCode: true,
        accountLast4: true,
        verifiedAt: true,
        disputedAt: true,
      },
    });
    if (!b) return null;
    return {
      id: b.id,
      version: b.version,
      holderName: b.holderName,
      bankName: b.bankName,
      bankCode: b.bankCode,
      accountLast4: b.accountLast4,
      verified: Boolean(b.verifiedAt) && !b.disputedAt,
    };
  }
}

/** Razorpay's "already exists" refusal names the account: `... - acc_XXXX`. */
export function existingAccountIn(err: unknown): string | null {
  const e = (err ?? {}) as { error?: { description?: unknown }; message?: unknown };
  const d =
    typeof e.error?.description === 'string'
      ? e.error.description
      : typeof e.message === 'string'
        ? e.message
        : '';
  if (!/already exists/i.test(d)) return null;
  return d.match(/\bacc_[A-Za-z0-9]{6,}\b/)?.[0] ?? null;
}

/** Strip anything that could be a PAN, a GSTIN or an account number from a provider message. */
export function redactValues(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}\b/g, '[GSTIN]')
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[PAN]')
    .replace(/\b\d{6,}\b/g, '[number]');
}
