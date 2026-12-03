import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiGoneResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, MovieStatus, Role } from '@eticketsgo/shared-types';
import { paginationSchema } from '@eticketsgo/validation';
import { PaymentStatus } from '@prisma/client';
import { AdminService } from './admin.service';
import { AdminGroupingService } from './admin-grouping.service';
import { groupScopeFields, type GroupScope } from './group-scope';
import { countryFilterField } from './country-filter';
import {
  dayField,
  idField,
  listFilterFields,
  refineDateOrder,
  type ListFilters,
} from './list-filters';
import { TaxRulesService } from './tax-rules.service';
import { CinemaPricingPoliciesService, type PolicyInput } from './cinema-pricing-policies.service';
import { MoviesService } from '../movies/movies.service';
import {
  RequiresAdmin,
  RequiresRecentMfa,
  CurrentUser,
  Roles,
  type RequestUser,
} from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { AppException, ErrorCodes } from '../common/errors';

/** When the single-band fee routes were deprecated (RFC 9745 `@` + Unix seconds). */
export const SINGLE_BAND_FEE_DEPRECATED_AT = '@1793318400'; // 2026-10-30T00:00:00Z
/** When they may be removed (RFC 8594 HTTP-date). */
export const SINGLE_BAND_FEE_SUNSET = 'Thu, 31 Dec 2026 00:00:00 GMT';
export const FEE_SCHEDULES_PATH = '/api/admin/fee-schedules';

/**
 * The refusal every single-band fee write gets. Sets the deprecation headers first (the
 * response object is shared with the exception filter, so they survive the throw), then throws
 * 410 with a stable code. Nothing is read or written.
 */
export function refuseSingleBandFeeWrite(res: Pick<Response, 'setHeader'>): never {
  res.setHeader('Deprecation', SINGLE_BAND_FEE_DEPRECATED_AT);
  res.setHeader('Sunset', SINGLE_BAND_FEE_SUNSET);
  res.setHeader('Link', `<${FEE_SCHEDULES_PATH}>; rel="successor-version"`);
  throw new AppException(
    ErrorCodes.FEE_RULE_ENDPOINT_GONE,
    'Fee bands are no longer changed one at a time. Start a draft of the whole schedule at ' +
      '/admin/fee-schedules, check it, then publish it.',
    HttpStatus.GONE,
    { replacement: FEE_SCHEDULES_PATH },
  );
}

/*
  A tax rule as an administrator types it.

  Rates are BASIS POINTS — 1800 is 18%, not 1800%. Stated in the message on the bound rather
  than only in a doc comment, because a form that accepts 18 and charges 0.18% is a mistake
  nobody notices until a return is filed.
*/
const taxRuleBodySchema = z.object({
  label: z.string().trim().min(1).max(40),
  rateBasisPoints: z.number().int().min(0).max(10_000, 'Basis points: 1800 = 18%. Max 10000.'),
  // PLATFORM_SERVICES: tax on organizer plans and credit packs (never on a ticket order).
  appliesTo: z.enum(['TICKETS', 'FEES', 'TICKETS_AND_FEES', 'PLATFORM_SERVICES']),
  /** Rules sharing a group are alternatives; one wins. Empty means it always applies. */
  taxGroup: z.string().trim().max(40).optional(),
  country: z.string().trim().max(60).optional(),
  region: z.string().trim().max(60).optional(),
  currency: z.string().trim().max(3).optional(),
  category: z.string().trim().max(60).optional(),
  /** Band bounds are on the price of ONE ticket, inclusive, in minor units. */
  minUnitMinor: z.number().int().min(0).nullable().optional(),
  maxUnitMinor: z.number().int().min(0).nullable().optional(),
  inclusive: z.boolean().optional(),
  split: z.enum(['NONE', 'CGST_SGST']).optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  effectiveFrom: z.coerce.date().nullable().optional(),
  effectiveTo: z.coerce.date().nullable().optional(),
  active: z.boolean().optional(),
});
type TaxRuleBody = z.infer<typeof taxRuleBodySchema>;

const taxRulePatchSchema = taxRuleBodySchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to update.' });
type TaxRulePatchBody = z.infer<typeof taxRulePatchSchema>;

/** Closing one rate and opening the next, at one instant. */
const taxRuleSupersedeSchema = z.object({
  rateBasisPoints: z.number().int().min(0).max(10_000),
  effectiveFrom: z.coerce.date(),
  label: z.string().trim().min(1).max(40).optional(),
});
type TaxRuleSupersedeBody = z.infer<typeof taxRuleSupersedeSchema>;

/** A checker's note on approving a filed tax change; a reason is required to reject one. */
const taxChangeNoteSchema = z.object({ note: z.string().trim().max(1000).optional() });
type TaxChangeNoteBody = z.infer<typeof taxChangeNoteSchema>;
const taxChangeRejectSchema = z.object({ note: z.string().trim().min(5).max(1000) });
type TaxChangeRejectBody = z.infer<typeof taxChangeRejectSchema>;
const taxChangeListSchema = z.object({
  status: z.enum(['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'WITHDRAWN']).optional(),
});
type TaxChangeListQuery = z.infer<typeof taxChangeListSchema>;

/**
 * The jurisdiction the cinema pricing list is filtered to, and which page.
 *
 * `page` is optional on purpose: without it the endpoint answers with the plain array it always
 * returned, which the overview summary counts. Blank place fields mean "any".
 */
const cinemaPolicyListQuerySchema = z.object({
  country: z.string().trim().max(80).optional(),
  region: z.string().trim().max(120).optional(),
  city: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
type CinemaPolicyListQuery = z.infer<typeof cinemaPolicyListQuerySchema>;

/**
 * Which grouping a summary is being asked for.
 *
 * Deliberately a bare string here rather than a `z.enum`: the resource is fixed by the route, so
 * the valid groupings differ per route, and `AdminGroupingService` refuses an unsupported one
 * with a message that names the ones that ARE supported. A schema per route would state the same
 * list twice and let the two drift.
 */
const groupQuerySchema = z
  .object({
    groupBy: z.string().trim().min(1),
    /*
    The same two filters the list below the summary is showing.

    Without them the summary counted every row of the resource while the list was filtered, so the
    refund queue - which opens on REQUESTED - read "India, 1 row" above an empty table. A summary
    that does not add up to the list it sits on is worse than no summary.
  */
    status: z.string().trim().optional(),
    q: z.string().trim().optional(),
    // The list's country filter too, for the same reason.
    country: countryFilterField,
    /*
    And the organizer, event and day window the money queues filter by. A queue whose list does
    not take one of these ignores it, and so does its summary - `FILTERS` in the grouping service
    names a column only where the list has the same filter.
  */
    organizationId: idField,
    eventId: idField,
    from: dayField,
    to: dayField,
    // The event list's city. Every other queue ignores it, as its list does.
    city: z.string().trim().max(120).optional(),
    // A page of groups (events by organizer or city can run to hundreds). Optional: without it
    // the summary returns the largest groups, as every other queue's does.
    groupPage: z.coerce.number().int().min(1).max(10_000).optional(),
    groupPageSize: z.coerce.number().int().min(1).max(100).optional(),
  })
  .superRefine(refineDateOrder);
type GroupQuery = z.infer<typeof groupQuerySchema>;

@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.BOOKING_READ)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly movies: MoviesService,
    // Underscored because `taxRules` is the route handler's name on this class.
    private readonly taxRules_: TaxRulesService,
    private readonly cinemaPolicies: CinemaPricingPoliciesService,
    private readonly grouping: AdminGroupingService,
  ) {}

  @Get('bookings')
  @ApiOperation({ summary: 'List/search all bookings (admin).' })
  bookings(
    @Query(
      new ZodValidationPipe(
        paginationSchema
          .extend({
            status: z.string().optional(),
            q: z.string().optional(),
            // Scope to one row of the grouped summary. See `group-scope.ts`.
            ...groupScopeFields,
            // Market (every spelling, by ISO code), organizer, event and a UTC day window on
            // when the booking was made. See `list-filters.ts`.
            ...listFilterFields,
          })
          .superRefine(refineDateOrder),
      ),
    )
    q: {
      page: number;
      pageSize: number;
      status?: string;
      q?: string;
    } & GroupScope &
      ListFilters,
  ) {
    return this.admin.bookings(q);
  }

  @Get('payments')
  @ApiOperation({ summary: 'List payments (admin).' })
  payments(
    @Query(
      new ZodValidationPipe(
        paginationSchema
          .extend({
            // The payment's own lifecycle, so a typo is a 400 and not an empty ledger.
            status: z.nativeEnum(PaymentStatus).optional(),
            // Searched in the DATABASE: buyer email, booking reference or provider reference.
            q: z.string().trim().optional(),
            ...groupScopeFields,
            // Market, organizer, event and a UTC day window. See `list-filters.ts`.
            ...listFilterFields,
          })
          .superRefine(refineDateOrder),
      ),
    )
    q: {
      page: number;
      pageSize: number;
      status?: PaymentStatus;
      q?: string;
    } & GroupScope &
      ListFilters,
  ) {
    return this.admin.payments(q);
  }

  /*
    ── THE GROUPED SUMMARIES ──────────────────────────────────────────────────────────
    One route per resource rather than one route taking the resource as a path segment.

    That looks like repetition and is the opposite: each queue answers to a DIFFERENT
    capability, and only a static decorator can say which. `AdminPermissionGuard` reads
    `@RequiresAdmin` off the handler, so a single `grouped/:resource` route could carry only one
    permission for all six - either the support desk's `BOOKING_READ`, which would hand it every
    organizer's settlement payable, or `PAYOUT_MANAGE`, which would stop the support desk grouping
    the bookings it is already allowed to read one at a time.

    Each summary carries the SAME capability as the list it summarises, taken from that list's own
    controller - `admin/settlements` is `PAYOUT_MANAGE`, `admin/events` is `EVENT_REVIEW`,
    `admin/organizers` is `ORGANIZER_REVIEW`, and `admin/payments` is this class's `BOOKING_READ`.
    Stricter would be worse, not safer: a console that offers a grouping control beside a list the
    operator can already read, and answers it with 403, is a bug wearing a permission's clothes.

    Each body is one line because the query lives in `AdminGroupingService`; what is being
    repeated here is the authorisation, which is exactly the thing that must not be shared.
  */
  @Get('grouped/bookings')
  @RequiresAdmin(AdminPermission.BOOKING_READ)
  @ApiOperation({ summary: 'Bookings grouped by country, organizer or event (admin).' })
  groupedBookings(@Query(new ZodValidationPipe(groupQuerySchema)) q: GroupQuery) {
    return this.grouping.grouped('bookings', q.groupBy, q);
  }

  @Get('grouped/payments')
  @RequiresAdmin(AdminPermission.BOOKING_READ)
  @ApiOperation({ summary: 'Payments grouped by country, organizer or event (admin).' })
  groupedPayments(@Query(new ZodValidationPipe(groupQuerySchema)) q: GroupQuery) {
    return this.grouping.grouped('payments', q.groupBy, q);
  }

  @Get('grouped/refunds')
  @RequiresAdmin(AdminPermission.REFUND_REVIEW)
  @ApiOperation({ summary: 'Refunds grouped by country, organizer or event (admin).' })
  groupedRefunds(@Query(new ZodValidationPipe(groupQuerySchema)) q: GroupQuery) {
    return this.grouping.grouped('refunds', q.groupBy, q);
  }

  @Get('grouped/settlements')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE)
  @ApiOperation({ summary: 'Settlements grouped by country, organizer, event or currency.' })
  groupedSettlements(@Query(new ZodValidationPipe(groupQuerySchema)) q: GroupQuery) {
    return this.grouping.grouped('settlements', q.groupBy, q);
  }

  @Get('grouped/events')
  @RequiresAdmin(AdminPermission.EVENT_REVIEW)
  @ApiOperation({ summary: 'Events grouped by organizer, country, city, category or status.' })
  groupedEvents(@Query(new ZodValidationPipe(groupQuerySchema)) q: GroupQuery) {
    return this.grouping.grouped(
      'events',
      q.groupBy,
      q,
      q.groupPage ? { page: q.groupPage, pageSize: q.groupPageSize ?? 20 } : undefined,
    );
  }

  @Get('grouped/organizers')
  @RequiresAdmin(AdminPermission.ORGANIZER_REVIEW)
  @ApiOperation({ summary: 'Organizers grouped by country (admin).' })
  groupedOrganizers(@Query(new ZodValidationPipe(groupQuerySchema)) q: GroupQuery) {
    return this.grouping.grouped('organizers', q.groupBy, q);
  }

  /*
    ── PLATFORM CONFIGURATION: EVERY ROUTE NAMES ITS OWN CAPABILITY ────────────────────
    Fee rules, tax rules and cinema pricing policies used to inherit this class's
    `BOOKING_READ`, so the support desk - whose job is reading bookings - could also add a fee
    band, switch on a tax rate or activate a regulated price ceiling. Each of those changes what
    every later buyer pays.

    Reads need `PLATFORM_CONFIG_READ` and writes need `PLATFORM_CONFIG`, declared on each
    handler rather than inherited. A handler's `@RequiresAdmin` REPLACES the class's (the guard
    reads it with `getAllAndOverride`), so a route here without its own decorator silently
    falls back to `BOOKING_READ`; `admin-config-authz.spec.ts` fails if one does.
  */
  @Get('fee-rules')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({ summary: 'List platform fee rules (admin).' })
  feeRules(@Query('includeDeleted') includeDeleted?: string) {
    // Deleted bands price nothing and are hidden unless asked for (history, audits).
    return this.admin.feeRules({ includeDeleted: includeDeleted === 'true' });
  }

  /*
    Every PLATFORM_CONFIG write below also needs a fresh second-factor check (@RequiresRecentMfa):
    a fee, tax or regulated-price rule changes what every buyer pays from the next sale on, so
    a console left open on an unlocked machine must not be able to change one.
  */
  /*
    ── DEPRECATED: SINGLE-BAND FEE WRITES ──────────────────────────────────────────────
    Fee bands are now changed only through /admin/fee-schedules: a whole-currency draft,
    checked, then published under the per-currency publish lock, with a version bump that a
    quote taken before the change is held to, and an audit row. These three routes used to
    edit one band in place, which skipped all of that, so they now REFUSE (410 Gone) and
    change nothing. No console, script or app still calls them (checked 2026-10-30).

    They keep the permission and fresh second-factor check a publish needs, so a caller that
    could not publish learns nothing new here, and the handler names stay for the step-up
    list. Remove the routes once the sunset date has passed.
  */
  @Post('fee-rules')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({
    summary: 'Gone: create fee bands through /admin/fee-schedules (draft, check, publish).',
    deprecated: true,
  })
  @ApiGoneResponse({ description: 'Always. Use /admin/fee-schedules.' })
  createFeeRule(@Res({ passthrough: true }) res: Response): never {
    return refuseSingleBandFeeWrite(res);
  }

  @Patch('fee-rules/:id')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({
    summary: 'Gone: change fee bands through /admin/fee-schedules (draft, check, publish).',
    deprecated: true,
  })
  @ApiGoneResponse({ description: 'Always. Use /admin/fee-schedules.' })
  updateFeeRule(@Res({ passthrough: true }) res: Response): never {
    return refuseSingleBandFeeWrite(res);
  }

  @Delete('fee-rules/:id')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({
    summary: 'Gone: remove fee bands through /admin/fee-schedules (draft, check, publish).',
    deprecated: true,
  })
  @ApiGoneResponse({ description: 'Always. Use /admin/fee-schedules.' })
  deleteFeeRule(@Res({ passthrough: true }) res: Response): never {
    return refuseSingleBandFeeWrite(res);
  }

  /*
    Tax rules.

    Separate service from the fee rules above because the editing RULES are different: a fee
    band can be corrected in place, a live tax rate cannot — it has to be superseded so the
    old rate stays on file. See TaxRulesService for why that matters.
  */
  @Get('tax-rules')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({ summary: 'List tax rules, with whether each is in force right now (admin).' })
  taxRules() {
    return this.taxRules_.list();
  }
  /*
    ── CINEMA PRICING POLICIES ────────────────────────────────────────────────────────
    Deliberately no PATCH on an ACTIVE policy and no DELETE at all. History is superseded,
    never rewritten: an ACTIVE row that real bookings were priced under is evidence, and the
    audit trail disagreeing with an invoice already in a customer's hands is a worse problem
    than the one editing in place would solve.
  */
  @Get('cinema-pricing-policies')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({
    summary:
      'Cinema pricing policies in a jurisdiction, all statuses; paged with filter choices when `page` is sent (admin).',
  })
  cinemaPricingPolicies(
    @Query(new ZodValidationPipe(cinemaPolicyListQuerySchema)) q: CinemaPolicyListQuery,
  ) {
    return this.cinemaPolicies.list(q);
  }

  @Get('cinema-pricing-policies/inspect')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({ summary: 'Which policy would apply to a cinema right now, and why.' })
  inspectCinemaPricing(@Query() q: Record<string, string>) {
    return this.cinemaPolicies.inspect({
      country: q.country,
      region: q.region ?? null,
      district: q.district ?? null,
      city: q.city ?? null,
      currency: q.currency ?? 'INR',
      localBodyType: (q.localBodyType as never) ?? null,
      cinemaFormat: (q.cinemaFormat as never) ?? null,
      climateType: (q.climateType as never) ?? null,
      seatCategory: q.seatCategory ?? null,
      at: q.at ? new Date(q.at) : undefined,
    });
  }

  @Post('cinema-pricing-policies')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Create a DRAFT cinema pricing policy (admin).' })
  createCinemaPricingPolicy(@CurrentUser() admin: RequestUser, @Body() body: PolicyInput) {
    return this.cinemaPolicies.create(admin.id, this.coercePolicyDates(body));
  }

  @Patch('cinema-pricing-policies/:id')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Edit a DRAFT policy. Refused once it is ACTIVE (admin).' })
  updateCinemaPricingPolicy(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body() body: Partial<PolicyInput>,
  ) {
    return this.cinemaPolicies.updateDraft(admin.id, id, this.coercePolicyDates(body));
  }

  @Get('cinema-pricing-policies/:id/preflight')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({
    summary: 'Everything blocking activation of this policy, before anyone presses activate.',
  })
  cinemaPricingPolicyPreflight(@Param('id') id: string) {
    return this.cinemaPolicies.activationPreflight(id);
  }

  @Post('cinema-pricing-policies/:id/activate')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'DRAFT to ACTIVE, refusing an ambiguous scope (admin).' })
  activateCinemaPricingPolicy(@CurrentUser() admin: RequestUser, @Param('id') id: string) {
    return this.cinemaPolicies.activate(admin.id, id);
  }

  @Post('cinema-pricing-policies/:id/supersede')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Replace an ACTIVE policy with a new version (admin).' })
  supersedeCinemaPricingPolicy(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body() body: PolicyInput,
  ) {
    return this.cinemaPolicies.supersede(admin.id, id, this.coercePolicyDates(body));
  }

  @Post('cinema-pricing-policies/:id/disable')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Withdraw a policy. Its scope then fails closed (admin).' })
  disableCinemaPricingPolicy(@CurrentUser() admin: RequestUser, @Param('id') id: string) {
    return this.cinemaPolicies.disable(admin.id, id);
  }

  /** JSON carries dates as strings; the service and Prisma both want real ones. */
  private coercePolicyDates<T extends Partial<PolicyInput>>(body: T): T {
    return {
      ...body,
      ...(body.effectiveFrom ? { effectiveFrom: new Date(body.effectiveFrom) } : {}),
      ...(body.effectiveTo ? { effectiveTo: new Date(body.effectiveTo) } : {}),
    };
  }

  @Get('tax-rules/readiness')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({
    summary: 'How many active organizers would collect tax without a tax registration.',
  })
  async taxReadiness() {
    return { unregisteredSellers: await this.taxRules_.unregisteredSellerCount() };
  }

  /*
    Tax rule maker-checker (AR-56), the fee-schedule pattern: switching a rule on, changing who
    or when a live rule charges, and superseding a live rule are FILED by these PLATFORM_CONFIG
    routes and applied only by a different administrator holding FEE_SCHEDULE_APPROVE, with a
    fresh second factor. Switching a rule off and editing a draft still take effect at once.
  */
  @Get('tax-rules/changes')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({ summary: 'Filed tax rule changes, newest first (filter by status).' })
  taxRuleChanges(@Query(new ZodValidationPipe(taxChangeListSchema)) q: TaxChangeListQuery) {
    return this.taxRules_.listChanges(q.status);
  }

  @Post('tax-rules/changes/:changeId/approve')
  @RequiresAdmin(AdminPermission.FEE_SCHEDULE_APPROVE)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Approve and apply a filed tax rule change (not its maker).' })
  approveTaxRuleChange(
    @CurrentUser() user: { id: string },
    @Param('changeId') changeId: string,
    @Body(new ZodValidationPipe(taxChangeNoteSchema)) body: TaxChangeNoteBody,
  ) {
    return this.taxRules_.approveChange(user.id, changeId, body.note);
  }

  @Post('tax-rules/changes/:changeId/reject')
  @RequiresAdmin(AdminPermission.FEE_SCHEDULE_APPROVE)
  @ApiOperation({ summary: 'Reject a filed tax rule change with a reason. Changes no rule.' })
  rejectTaxRuleChange(
    @CurrentUser() user: { id: string },
    @Param('changeId') changeId: string,
    @Body(new ZodValidationPipe(taxChangeRejectSchema)) body: TaxChangeRejectBody,
  ) {
    return this.taxRules_.rejectChange(user.id, changeId, body.note);
  }

  @Post('tax-rules/changes/:changeId/withdraw')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @ApiOperation({ summary: 'Withdraw a tax rule change you filed.' })
  withdrawTaxRuleChange(@CurrentUser() user: { id: string }, @Param('changeId') changeId: string) {
    return this.taxRules_.withdrawChange(user.id, changeId);
  }

  @Post('tax-rules')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({
    summary:
      'Create a tax rule, switched off. Asking for active files the activation for a second approver.',
  })
  createTaxRule(
    @CurrentUser() user: { id: string },
    @Body(new ZodValidationPipe(taxRuleBodySchema)) body: TaxRuleBody,
  ) {
    return this.taxRules_.create(user.id, body);
  }

  @Patch('tax-rules/:id')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({
    summary:
      'Update a draft or switch a rule off at once; switching on or changing a live rule is filed for approval.',
  })
  updateTaxRule(
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
    @Body(new ZodValidationPipe(taxRulePatchSchema)) body: TaxRulePatchBody,
  ) {
    return this.taxRules_.update(user.id, id, body);
  }

  @Post('tax-rules/:id/supersede')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({
    summary: 'Supersede a rule at a new rate. A live rule is filed for a second approver.',
  })
  supersedeTaxRule(
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
    @Body(new ZodValidationPipe(taxRuleSupersedeSchema)) body: TaxRuleSupersedeBody,
  ) {
    return this.taxRules_.supersede(user.id, id, body);
  }

  @Delete('tax-rules/:id')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Delete a tax rule that is switched off (admin).' })
  deleteTaxRule(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return this.taxRules_.remove(user.id, id);
  }

  @Get('movies')
  @ApiOperation({ summary: 'List movies across all organizations (admin).' })
  moviesList(
    @Query(
      new ZodValidationPipe(
        paginationSchema.extend({
          status: z.nativeEnum(MovieStatus).optional(),
          q: z.string().optional(),
        }),
      ),
    )
    q: {
      page: number;
      pageSize: number;
      status?: MovieStatus;
      q?: string;
    },
  ) {
    return this.movies.adminList(q.status, q.q, q.page, q.pageSize);
  }
}
