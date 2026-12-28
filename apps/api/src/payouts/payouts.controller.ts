import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { PayoutsService } from './payouts.service';
import { ProviderFundsService } from './provider-funds.service';
import { FinanceOverviewService } from './finance-overview.service';
import { PayoutDeskService } from './payout-desk.service';
import { PayoutSettingsService } from './payout-settings.service';
import { PayoutAccountsService } from './payout-accounts.service';
import { UnifiedFinanceService } from '../finance/unified-finance.service';
import {
  RequiresAdmin,
  RequiresRecentMfa,
  CurrentUser,
  Roles,
  type RequestUser,
} from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { OrganizerOnly } from '../tenancy/organizer-only.guard';
import { VERIFICATION_METHODS } from './payout-account-safety';
import {
  EXTERNAL_PAYOUT_FUNDING,
  EXTERNAL_PAYOUT_METHODS,
  RECEIPT_MAX_BYTES,
  type ExternalPayoutInput,
} from './external-payout';

/** Recording a payment ALREADY made outside the console. See external-payout.ts. */
const EXTERNAL_PAYOUT_BODY = z.object({
  currency: z.string().trim().length(3),
  bookingIds: z.array(z.string().min(1).max(64)).min(1).max(5000),
  amountMinor: z.number().int().positive(),
  method: z.enum(EXTERNAL_PAYOUT_METHODS),
  methodDetail: z.string().trim().max(60).nullable().optional(),
  reference: z.string().trim().min(4).max(120),
  paidAt: z.string().trim().min(10).max(40),
  fundingSource: z.enum(EXTERNAL_PAYOUT_FUNDING),
  beneficiaryName: z.string().trim().min(2).max(140),
  beneficiaryAccount: z.string().trim().min(3).max(140),
  reason: z.string().trim().min(10).max(500),
  receiptId: z.string().min(1).max(64),
  attestation: z.literal(true),
});

/**
 * What an admin may write. `null` clears an override back to inherited; an absent field
 * leaves it exactly as it was, so a screen that edits one term cannot blank the other.
 */
const SETTINGS_BODY = z.object({
  holdDays: z.number().int().min(0).max(30).nullable().optional(),
  minPayoutMinor: z
    .record(z.number().int().min(0))
    .refine((r) => Object.keys(r).length <= 50, { message: 'At most 50 entries.' })
    .nullable()
    .optional(),
  autoGenerate: z.boolean().nullable().optional(),
  runFrequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']).nullable().optional(),
  runAnchorDay: z.number().int().min(1).max(28).nullable().optional(),
  /** Required (by the service) when an organizer's hold goes below the platform's. */
  reason: z.string().trim().max(500).nullable().optional(),
});

/** An event's own holding period. Null returns it to the organizer's terms. */
const EVENT_HOLD_BODY = z.object({
  holdDays: z.number().int().min(0).max(30).nullable(),
  reason: z.string().trim().min(10).max(500),
});

/** Bank details an organizer enters. The number never comes back out of the API. */
const ACCOUNT_BODY = z.object({
  organizationId: z.string().cuid(),
  currency: z.string().trim().length(3),
  holderName: z.string().trim().min(2).max(140),
  bankName: z.string().trim().min(2).max(140),
  /** IFSC, routing number or SWIFT/BIC. Not a secret, and not validated per country here. */
  bankCode: z.string().trim().min(4).max(34),
  accountNumber: z.string().trim().min(6).max(34),
});
type SettingsBody = z.infer<typeof SETTINGS_BODY>;

@ApiTags('payouts')
@ApiBearerAuth()
@Controller('payouts')
export class PayoutsController {
  constructor(
    private readonly payouts: PayoutsService,
    private readonly accounts_: PayoutAccountsService,
    private readonly finance: UnifiedFinanceService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List payouts for an organization.' })
  list(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(z.object({ organizationId: z.string().cuid() })))
    q: { organizationId: string },
  ) {
    return this.payouts.listForOrg(user, q.organizationId);
  }

  /**
   * What this organization is owed, has been paid, and is waiting on.
   *
   * A GET, and observational by contract: it creates no payout, claims no revenue, changes no
   * status and contacts no provider. It reuses the payout ledger's own eligibility rules and the
   * one settlement calculation, so a finance screen and the payout it would raise cannot
   * disagree. Figures are per currency and never combined.
   */

  /**
   * Every financial record this organization has, by currency - across BOTH settlement paths.
   *
   * ── WHY THIS SITS BESIDE /payouts/summary RATHER THAN REPLACING IT ─────────────────
   * They answer different questions and both are wanted. `summary` is forward-looking: what a
   * payout raised right now would come to, computed from current booking state, which is what an
   * organizer asking "when do I get paid" needs. This is historical: which financial records
   * exist, what they say, and which path owns them. Folding the second into the first would make
   * a live projection carry immutable evidence, and neither question would be answered cleanly.
   *
   * ── WHAT IT DOES NOT DO ────────────────────────────────────────────────────────────
   * No writes, no provider calls, no reconciliation. Opening a finance screen must not move money
   * or ask a payment provider anything. Authorization happens inside the service BEFORE any
   * financial row is read - see `UnifiedFinanceService` - so a refused request never loads another
   * tenant's evidence at all.
   *
   * `eventId` narrows to one event's authoritative participation. A period payout with
   * `eventId: null` is still returned when its allocations prove the event took part; a legacy
   * period payout whose membership was never recorded is not, and the response says why rather
   * than implying the event was unpaid.
   */
  @Get('finance')
  @ApiOperation({
    summary: "An organization's financial records across both settlement paths, by currency.",
  })
  finance_(
    @CurrentUser() user: RequestUser,
    @Query(
      new ZodValidationPipe(
        z.object({ organizationId: z.string().cuid(), eventId: z.string().cuid().optional() }),
      ),
    )
    q: { organizationId: string; eventId?: string },
  ) {
    return this.finance.forOrganization(user, q.organizationId, q.eventId);
  }

  @Get('summary')
  @ApiOperation({ summary: "An organization's settlement position, per currency (read only)." })
  summary(
    @CurrentUser() user: RequestUser,
    @Query(
      new ZodValidationPipe(
        z.object({ organizationId: z.string().cuid(), eventId: z.string().cuid().optional() }),
      ),
    )
    q: { organizationId: string; eventId?: string },
  ) {
    return this.payouts.summary(user, q.organizationId, q.eventId);
  }

  /**
   * Where this organization's payout setup stands, as one state rather than five booleans.
   *
   * The server decides what the facts mean, so every consumer - this console, mobile, admin -
   * reads the same answer. `organizerActionRequired` is false whenever the wait is ETicketsGo's,
   * and no action is ever offered alongside it.
   */
  @Get('account-state')
  @ApiOperation({ summary: "An organization's payout account state (read only)." })
  accountState(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(z.object({ organizationId: z.string().cuid() })))
    q: { organizationId: string },
  ) {
    return this.payouts.accountState(user, q.organizationId);
  }

  /**
   * The organizer's own bank details.
   *
   * Entered by the owner, shown back masked. The full number is never returned here - see
   * the admin reveal, which is audited.
   */
  @Get('accounts')
  @ApiOperation({ summary: 'Payout bank accounts for an organization (masked).' })
  accounts(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(z.object({ organizationId: z.string().cuid() })))
    q: { organizationId: string },
  ) {
    return this.accounts_.listForOrg(user, q.organizationId);
  }

  /**
   * Every version this organization has saved, masked, newest first. The same people who may
   * read the accounts may read the history; nobody is shown a full number here or anywhere.
   */
  @Get('accounts/history')
  @ApiOperation({ summary: 'Version history of the payout bank accounts (masked).' })
  accountHistory(
    @CurrentUser() user: RequestUser,
    @Query(
      new ZodValidationPipe(
        z.object({ organizationId: z.string().cuid(), currency: z.string().length(3).optional() }),
      ),
    )
    q: { organizationId: string; currency?: string },
  ) {
    return this.accounts_.historyForOrg(user, q.organizationId, q.currency);
  }

  @Post('accounts')
  @Roles(Role.ORGANIZER_OWNER)
  /*
    Never platform staff. A bank account saved by staff could be verified by staff (PAYOUT_MANAGE)
    and then paid by staff - one person choosing where an organizer's money goes. Staff verify
    and reveal accounts on /admin/payouts; only the organization's owner enters them.
  */
  @OrganizerOnly('payout.account.save')
  @ApiOperation({ summary: 'Add or replace the payout bank account for one currency.' })
  saveAccount(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(ACCOUNT_BODY)) body: z.infer<typeof ACCOUNT_BODY>,
  ) {
    const { organizationId, ...rest } = body;
    return this.accounts_.save(user, organizationId, rest);
  }

  /**
   * An owner confirms, in their own console, that the CURRENT version of the account is
   * theirs, by typing the full number and bank code again. Organizer-only: platform staff can
   * never confirm on an organizer's behalf. Required before the founder-operated exception
   * may pay into an account the same person verified.
   */
  @Post('accounts/:id/confirm')
  @Roles(Role.ORGANIZER_OWNER)
  @OrganizerOnly('payout.account.confirm')
  @ApiOperation({ summary: 'Owner confirms the current bank account version is theirs.' })
  confirmAccount(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          version: z.number().int().min(1),
          accountNumber: z.string().trim().min(6).max(34),
          bankCode: z.string().trim().min(4).max(34),
        }),
      ),
    )
    body: { version: number; accountNumber: string; bankCode: string },
  ) {
    return this.accounts_.confirm(user, id, body);
  }

  /** An owner reports the details are not theirs or are wrong. Holds every payout into it. */
  @Post('accounts/:id/dispute')
  @Roles(Role.ORGANIZER_OWNER)
  @OrganizerOnly('payout.account.dispute')
  @ApiOperation({ summary: 'Owner reports the bank account is not theirs (holds payouts).' })
  disputeAccount(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          version: z.number().int().min(1),
          reason: z.string().trim().min(1).max(300),
        }),
      ),
    )
    body: { version: number; reason: string },
  ) {
    return this.accounts_.dispute(user, id, body);
  }

  /*
    One settlement's statement for the organizer: every booking it pays or deducts, by reference,
    with the fees their buyers paid shown apart from anything taken from them. Owners and managers
    of the payout's own organization only (checked in the service, before anything is read).
  */
  @Get(':payoutId/statement')
  @ApiOperation({ summary: 'A settlement statement: every booking it covers (organizer).' })
  statement(@CurrentUser() user: RequestUser, @Param('payoutId') payoutId: string) {
    return this.payouts.statementForOrg(user, payoutId);
  }

  @Post('generate')
  @Roles(Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER)
  // Staff do not raise an organizer's payouts; settlement runs and /admin/payouts do.
  @OrganizerOnly('payout.generate')
  @ApiOperation({ summary: 'Generate a settlement payout for an organization/event.' })
  generate(
    @CurrentUser() user: RequestUser,
    @Body(
      new ZodValidationPipe(
        z.object({ organizationId: z.string().cuid(), eventId: z.string().cuid().optional() }),
      ),
    )
    body: { organizationId: string; eventId?: string },
  ) {
    return this.payouts.generate(user, body.organizationId, body.eventId);
  }
}

@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.PAYOUT_MANAGE)
@Controller('admin/payouts')
export class AdminPayoutsController {
  constructor(
    private readonly payouts: PayoutsService,
    private readonly accounts_: PayoutAccountsService,
    private readonly funds: ProviderFundsService,
    private readonly overview_: FinanceOverviewService,
    private readonly desk: PayoutDeskService,
  ) {}

  /*
    ── THE PAYOUT DESK ────────────────────────────────────────────────────────────────────
    Every organizer owed money, what stops each being paid, and preparing the payout without the
    organizer. Declared before `:id` so these paths are never read as a payout id.
  */
  @Get('desk')
  @ApiOperation({
    summary: 'Organizers owed money, with what is payable and what blocks it (admin).',
  })
  deskList(@CurrentUser() admin: RequestUser) {
    return this.desk.list(admin);
  }

  @Get('organizations/:organizationId')
  @ApiOperation({ summary: "One organizer's payout position, payouts and bank accounts (admin)." })
  deskOrganization(
    @CurrentUser() admin: RequestUser,
    @Param('organizationId') organizationId: string,
  ) {
    return this.desk.organization(admin, organizationId);
  }

  // Read only, live from Razorpay/Stripe: has the platform been paid for this organizer's money?
  @Get('organizations/:organizationId/provider-funds')
  @ApiOperation({
    summary: "Provider settlement of an organizer's unpaid money (admin, GET only).",
  })
  deskProviderFunds(
    @CurrentUser() admin: RequestUser,
    @Param('organizationId') organizationId: string,
    @Query('currency') currency: string,
  ) {
    return this.desk.providerFunds(organizationId, currency || 'INR', admin.id);
  }

  /**
   * Prepare the organizer's payout: one consolidated payout per currency (or for one event),
   * every booking traceable. The same rules as the organizer's own Generate; sends no money.
   */
  @RequiresRecentMfa()
  @Post('organizations/:organizationId/prepare')
  @ApiOperation({ summary: "Prepare an organizer's payout without the organizer (admin)." })
  deskPrepare(
    @CurrentUser() admin: RequestUser,
    @Param('organizationId') organizationId: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          eventId: z.string().min(1).optional(),
          // Super Admin only: prepare before the provider has settled, paid from company funds.
          companyFunds: z.boolean().optional(),
        }),
      ),
    )
    body: { eventId?: string; companyFunds?: boolean },
  ) {
    return this.payouts.adminGenerate(admin, organizationId, body.eventId, {
      companyFunds: body.companyFunds,
    });
  }

  /*
    ── PAYMENTS ALREADY MADE OUTSIDE THE CONSOLE ─────────────────────────────────────────────
    Recording, never sending. Super Admin with PAYOUT_EXECUTE and recent MFA for every write;
    the service checks the role again and refuses an organizer's own member.
  */
  @Get('organizations/:organizationId/external-candidates')
  @ApiOperation({
    summary: 'Bookings an already-made external payment can be recorded against (admin).',
  })
  externalCandidates(
    @Param('organizationId') organizationId: string,
    @Query('currency') currency: string,
  ) {
    return this.payouts.externalCandidates(organizationId, currency || 'INR');
  }

  @RequiresRecentMfa()
  @Post('external/receipts')
  @Roles(Role.SUPER_ADMIN)
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: RECEIPT_MAX_BYTES, files: 1 } }))
  @ApiOperation({ summary: 'Upload the receipt of an external payment (PDF or image, 5 MB).' })
  uploadExternalReceipt(
    @CurrentUser() admin: RequestUser,
    @UploadedFile() file?: { buffer?: Buffer; originalname?: string; size?: number },
  ) {
    return this.payouts.uploadExternalReceipt(admin, file);
  }

  @RequiresRecentMfa()
  @Post('organizations/:organizationId/external')
  @Roles(Role.SUPER_ADMIN)
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({
    summary: 'Record a payment already made to the organizer outside the console (admin).',
  })
  recordExternal(
    @CurrentUser() admin: RequestUser,
    @Param('organizationId') organizationId: string,
    @Body(new ZodValidationPipe(EXTERNAL_PAYOUT_BODY)) body: ExternalPayoutInput,
  ) {
    return this.payouts.recordExternal(admin, organizationId, body);
  }

  @Get('external/advances')
  @ApiOperation({ summary: 'Owner-funded advances and what the company still owes back (admin).' })
  ownerAdvances() {
    return this.payouts.ownerAdvances();
  }

  // Read only: the platform's money per currency, for the admin finance overview.
  @Get('overview')
  @ApiOperation({
    summary: 'Finance overview per currency: collections, fees, earnings, payouts (admin).',
  })
  overview() {
    return this.overview_.overview();
  }

  @Get()
  @ApiOperation({ summary: 'List all payouts (admin).' })
  list(@CurrentUser() admin: RequestUser) {
    // The viewer decides one hold: an account they verified themselves (see adminList).
    return this.payouts.adminList(admin);
  }

  @RequiresRecentMfa()
  @Post(':id/pay')
  // Executing a payment is its own duty; the verifier rule is enforced in `markPaid`.
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Mark a payout as paid, with the bank reference (admin).' })
  pay(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          // The bank's own reference (UTR, wire ref). Optional because a correction posted by
          // hand may have none, and refusing would leave money paid and the ledger disagreeing.
          reference: z.string().trim().max(120).optional(),
          note: z.string().trim().max(500).optional(),
          // The amount typed again, in minor units. Refused when it differs from the payout.
          amountConfirmedMinor: z.number().int().min(0).optional(),
          // Accepted from older consoles; no longer required (owner policy 2026-12-15).
          soleOperatorAttestation: z.boolean().optional(),
          // Super Admin only: pay before the provider has settled, from company funds.
          companyFunds: z.boolean().optional(),
        }),
      ),
    )
    body: {
      reference?: string;
      note?: string;
      amountConfirmedMinor?: number;
      soleOperatorAttestation?: boolean;
      companyFunds?: boolean;
    } = {},
  ) {
    return this.payouts.markPaid(admin, id, body);
  }

  /**
   * Every payout bank account, masked; or one organizer's, for their page in the admin console.
   * Masked either way: the full number only ever leaves through the audited reveal below.
   */
  @Get('accounts')
  @ApiOperation({ summary: 'Payout bank accounts, masked, optionally for one organizer (admin).' })
  accounts(
    @CurrentUser() admin: RequestUser,
    @Query(new ZodValidationPipe(z.object({ organizationId: z.string().cuid().optional() })))
    q: { organizationId?: string },
  ) {
    return this.accounts_.adminList(admin, q.organizationId);
  }

  /**
   * The full account number, once, for the person about to make the transfer.
   *
   * A reveal is somebody taking a bank account number out of the system, so it is recorded
   * with who asked and why - the same shape as the SNS confirmation reveal.
   */
  @RequiresRecentMfa()
  @Post('accounts/:id/reveal')
  @ApiOperation({ summary: 'Reveal one account number, recorded in the audit log (admin).' })
  revealAccount(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ reason: z.string().trim().min(1).max(200) })))
    body: { reason: string },
  ) {
    return this.accounts_.reveal(admin, id, body.reason);
  }

  @Get('accounts/:id/history')
  @ApiOperation({ summary: 'Version history of one payout bank account, masked (admin).' })
  accountHistory(@Param('id') id: string) {
    return this.accounts_.adminHistory(id);
  }

  /**
   * Maker-checker: refused for the person who entered the details and for any member of the
   * organization. `version` is the version the reviewer was looking at; if the owner saved
   * something else since, the check is refused rather than applied to the wrong account.
   */
  @RequiresRecentMfa()
  @Post('accounts/:id/verified')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.BANK_VERIFY)
  @ApiOperation({ summary: 'Record that the account has been checked (admin).' })
  verifyAccount(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          version: z.number().int().min(1),
          // How the account was checked and a reference for that evidence. Required for the
          // founder-operated exception; the console always asks for them.
          method: z.enum(VERIFICATION_METHODS).optional(),
          evidenceReference: z.string().trim().min(3).max(200).optional(),
          accountLast4: z
            .string()
            .regex(/^[0-9]{4}$/)
            .optional(),
        }),
      ),
    )
    body: {
      version: number;
      method?: (typeof VERIFICATION_METHODS)[number];
      evidenceReference?: string;
      accountLast4?: string;
    },
  ) {
    return this.accounts_.markVerified(admin, id, body.version, {
      method: body.method,
      reference: body.evidenceReference,
      accountLast4: body.accountLast4,
    });
  }

  @RequiresRecentMfa()
  @Post('accounts/:id/reject')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.BANK_VERIFY)
  @ApiOperation({
    summary: 'Turn the account details down, with a reason the owner is told (admin).',
  })
  rejectAccount(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({ reason: z.string().trim().min(1).max(200), version: z.number().int().min(1) }),
      ),
    )
    body: { reason: string; version: number },
  ) {
    return this.accounts_.reject(admin, id, body.reason, body.version);
  }

  @RequiresRecentMfa()
  @Post(':id/fail')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Record that a payout did not reach the organizer (admin).' })
  fail(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ reason: z.string().trim().min(1).max(500) })))
    body: { reason: string },
  ) {
    return this.payouts.markFailed(admin, id, body.reason);
  }

  @RequiresRecentMfa()
  @Post(':id/external/reimbursed')
  @Roles(Role.SUPER_ADMIN)
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Record that an owner-funded advance was paid back (admin).' })
  externalReimbursed(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          reference: z.string().trim().min(3).max(120),
          reimbursedAt: z.string().trim().min(10).max(40),
        }),
      ),
    )
    body: { reference: string; reimbursedAt: string },
  ) {
    return this.payouts.recordExternalReimbursement(admin, id, body);
  }

  @Get(':id/external/receipt')
  @ApiOperation({ summary: 'Download the receipt of an external payment (admin).' })
  async externalReceipt(@Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const receipt = await this.payouts.externalReceipt(id);
    res.setHeader('Content-Type', receipt.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${receipt.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(Buffer.from(receipt.bytes));
  }

  // Read only: which of this payout's payments the provider has settled to the platform account.
  @Get(':id/provider-funds')
  @ApiOperation({ summary: "Which of a payout's payments the provider has settled (admin)." })
  providerFunds(@Param('id') id: string) {
    return this.funds.forPayout(id);
  }

  // Declared last: `accounts` and every other literal path above must win over `:id`.
  @Get(':id')
  @ApiOperation({
    summary: 'One payout: its bookings, destination (masked), hold and history (admin).',
  })
  get(@CurrentUser() admin: RequestUser, @Param('id') id: string) {
    return this.payouts.adminGet(id, admin);
  }
}

/**
 * The terms settlements run under: the platform default, and per-organization overrides.
 *
 * Admin-only and audited. These are commercial terms - how long money is held, how small a
 * payout is worth banking - and they used to be environment variables, which meant one number
 * for every organizer and a deploy to change it.
 */
@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.PAYOUT_MANAGE)
@Controller('admin/payout-settings')
export class AdminPayoutSettingsController {
  constructor(private readonly settings: PayoutSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'The platform terms and every organization override (admin).' })
  list() {
    return this.settings.list();
  }

  @Get('effective/:organizationId')
  @ApiOperation({ summary: 'The terms one organization settles on, and where each came from.' })
  effective(@Param('organizationId') organizationId: string) {
    return this.settings.effectiveFor(organizationId);
  }

  @RequiresRecentMfa()
  @Post()
  @ApiOperation({ summary: 'Set the platform terms (admin).' })
  updatePlatform(
    @CurrentUser() admin: RequestUser,
    @Body(new ZodValidationPipe(SETTINGS_BODY)) body: SettingsBody,
  ) {
    return this.settings.update(admin, null, body);
  }

  /**
   * One event's own holding period. Declared before `:organizationId` so "events" is never read
   * as an organization id. Below the platform's hold it is an early release: super admin, a
   * reason, a recent MFA check, audited (see PayoutSettingsService.setEventHold).
   */
  @Get('events/:eventId/hold')
  @ApiOperation({ summary: "One event's holding period and when its money becomes payable." })
  eventHold(@Param('eventId') eventId: string) {
    return this.settings.eventHold(eventId);
  }

  @RequiresRecentMfa()
  @Post('events/:eventId/hold')
  @ApiOperation({ summary: "Set one event's holding period, with a reason (admin)." })
  setEventHold(
    @CurrentUser() admin: RequestUser,
    @Param('eventId') eventId: string,
    @Body(new ZodValidationPipe(EVENT_HOLD_BODY)) body: z.infer<typeof EVENT_HOLD_BODY>,
  ) {
    return this.settings.setEventHold(admin, eventId, body.holdDays, body.reason);
  }

  @RequiresRecentMfa()
  @Post(':organizationId')
  @ApiOperation({ summary: "Set one organization's terms (admin). Null inherits." })
  updateOrganization(
    @CurrentUser() admin: RequestUser,
    @Param('organizationId') organizationId: string,
    @Body(new ZodValidationPipe(SETTINGS_BODY)) body: SettingsBody,
  ) {
    return this.settings.update(admin, organizationId, body);
  }
}
