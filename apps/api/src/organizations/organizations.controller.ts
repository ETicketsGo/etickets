import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, OrganizationStatus, Role } from '@eticketsgo/shared-types';
import {
  claimInvitedAccountSchema,
  changeMemberRoleSchema,
  createOrganizationSchema,
  inviteMemberSchema,
  paginationSchema,
  reviewDecisionSchema,
  updateOrganizationLegalIdentitySchema,
  updateOrganizationProfileSchema,
  type ClaimInvitedAccountInput,
  type ChangeMemberRoleInput,
  type CreateOrganizationInput,
  type InviteMemberInput,
  type ReviewDecisionInput,
  type UpdateOrganizationLegalIdentityInput,
  type UpdateOrganizationProfileInput,
} from '@eticketsgo/validation';
import {
  ACTIVE_ORGANIZERS,
  OrganizationsService,
  type ApplicationFilter,
} from './organizations.service';
import { OrganizationLifecycleService } from './organization-lifecycle.service';
import { ORG_REGISTRATION_THROTTLE } from './organization-limits';
import {
  RequiresAdmin,
  RequiresRecentMfa,
  CurrentUser,
  Public,
  Roles,
  type RequestUser,
} from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { RequiresHumanCheck } from '../human-check/human-check.guard';
import { groupScopeFields, type GroupScope } from '../admin/group-scope';
import { countryFilterField } from '../admin/country-filter';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { AUTH_THROTTLE } from '../common/throttle';
import { requestClientIp } from '../common/client-ip';
import {
  ORG_COVER_MAX_BYTES,
  ORG_LOGO_MAX_BYTES,
  OrganizationImagesService,
} from './organization-images.service';
import type { UploadedImageFile } from '../events/event-image.service';
import { OrganizerOnly } from '../tenancy/organizer-only.guard';
import {
  CORRECTABLE_KEYS,
  OrganizationApplicationService,
} from './organization-application.service';

@ApiTags('organizations')
@ApiBearerAuth()
@Controller('organizations')
export class OrganizationsController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly logos: OrganizationImagesService,
    private readonly lifecycle: OrganizationLifecycleService,
    private readonly application: OrganizationApplicationService,
  ) {}

  /*
    A handful an hour from one source. The per-account cap stops one account flooding the
    approval queue slowly; this stops a burst. Accounts themselves are throttled at sign-up.
  */
  @Throttle(ORG_REGISTRATION_THROTTLE)
  @RequiresHumanCheck('organization')
  @Post()
  @ApiOperation({ summary: 'Register a new organization (organizer onboarding).' })
  register(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(createOrganizationSchema)) body: CreateOrganizationInput,
  ) {
    return this.orgs.register(user, body);
  }

  @Get()
  @ApiOperation({ summary: 'List organizations the current user belongs to.' })
  listMine(@CurrentUser() user: RequestUser) {
    return this.orgs.listMine(user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get an organization the user can access.' })
  get(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.orgs.get(user, id);
  }

  /*
    The organization's profile picture. One file per request, multipart, replacing whatever
    was there. The size cap is enforced where multer reads the stream, so an oversized
    upload is refused before it is buffered in full.
  */
  /**
   * What this organizer still has to do, and what each gap costs them.
   *
   * The same list the admin console reads, so the two never disagree about whether an
   * organizer is ready.
   */
  @Get(':id/readiness')
  @ApiOperation({ summary: 'What this organizer still has to complete.' })
  async readiness(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    // `get` asserts membership (or ORGANIZER_READ for platform staff), so the readiness of an
    // organization somebody does not belong to is not readable by asking for it directly.
    await this.orgs.get(user, id);
    return this.lifecycle.readiness(id);
  }

  /**
   * Everything this organizer still has to do, as one list.
   *
   * The dashboard, Get started and the setup card are filtered views of THIS - they were three
   * independent checklists, two of them derived in the browser from different endpoints.
   */
  @Get(':id/actions')
  @ApiOperation({ summary: 'One list of what this organizer still has to do.' })
  async actions(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    // `get` asserts membership (or ORGANIZER_READ for platform staff), as readiness does.
    await this.orgs.get(user, id);
    return this.lifecycle.actions(id);
  }

  /**
   * The application checklist: what approval needs, what paid sales need, where each stands,
   * the stage (Setup incomplete / Ready to submit / Under review / Action required / Approved)
   * and whether it can be submitted.
   */
  @Get(':id/application')
  @ApiOperation({ summary: 'The organizer application checklist and its stage.' })
  applicationChecklist(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.application.forMember(user, id);
  }

  /** Send a complete application for approval. Refused (409) while anything required is missing. */
  @Post(':id/application/submit')
  @ApiOperation({ summary: 'Submit a complete application for approval.' })
  submitApplication(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.application.submit(user, id);
  }

  @Post(':id/logo')
  @ApiOperation({ summary: 'Upload the organization profile picture (JPG, PNG or WebP, 1 MB).' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: ORG_LOGO_MAX_BYTES, files: 1 } }))
  uploadLogo(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @UploadedFile() file?: UploadedImageFile,
  ) {
    return this.logos.upload(user, id, 'LOGO', file);
  }

  /*
    The stored picture's bytes for the console's crop dialog ("Adjust"). The public route may
    redirect to a CDN that sends no CORS headers, which the browser cannot read pixels from.
  */
  @Get(':id/logo/source')
  @ApiOperation({ summary: 'The stored profile picture bytes, for re-cropping (members only).' })
  async logoSource(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    return this.sendSource(res, await this.logos.readSource(user, id, 'LOGO'));
  }

  @Get(':id/cover/source')
  @ApiOperation({ summary: 'The stored cover image bytes, for re-cropping (members only).' })
  async coverSource(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    return this.sendSource(res, await this.logos.readSource(user, id, 'COVER'));
  }

  private sendSource(res: Response, image: { bytes: Uint8Array; contentType: string } | null) {
    if (!image) {
      res.status(404).json({ code: 'NOT_FOUND', message: 'No picture is stored.' });
      return;
    }
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(Buffer.from(image.bytes));
  }

  @Delete(':id/logo')
  @ApiOperation({ summary: 'Remove the organization profile picture.' })
  removeLogo(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.logos.remove(user, id, 'LOGO');
  }

  /* The cover banner. Same rules as the picture above, with a larger cap: it is a wide
     image across the top of a profile rather than a small square. */
  @Post(':id/cover')
  @ApiOperation({ summary: 'Upload the organization cover image (JPG, PNG or WebP, 3 MB).' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: ORG_COVER_MAX_BYTES, files: 1 } }))
  uploadCover(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @UploadedFile() file?: UploadedImageFile,
  ) {
    return this.logos.upload(user, id, 'COVER', file);
  }

  @Delete(':id/cover')
  @ApiOperation({ summary: 'Remove the organization cover image.' })
  removeCover(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.logos.remove(user, id, 'COVER');
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update the public organizer profile.' })
  updateProfile(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateOrganizationProfileSchema))
    body: UpdateOrganizationProfileInput,
  ) {
    return this.orgs.updateProfile(user, id, body);
  }

  @Get(':id/legal-identity')
  @ApiOperation({ summary: "The seller's legal + tax identity, and what is still missing." })
  legalIdentity(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.orgs.legalIdentityStatus(user, id);
  }

  @Patch(':id/legal-identity')
  @Roles(Role.ORGANIZER_OWNER)
  // Staff record legal identity on PATCH /admin/organizers/:id/legal-identity (ORGANIZER_REVIEW).
  @OrganizerOnly('organization.legal-identity.update')
  @ApiOperation({ summary: "Update the seller's legal + tax identity (owner only)." })
  updateLegalIdentity(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateOrganizationLegalIdentitySchema))
    body: UpdateOrganizationLegalIdentityInput,
  ) {
    return this.orgs.updateLegalIdentity(user, id, body);
  }

  @Get(':id/members')
  @ApiOperation({ summary: 'List the organization team.' })
  members(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.orgs.listMembers(user, id);
  }

  @Patch(':id/cash-payments')
  @ApiOperation({ summary: 'Turn cash-at-the-venue on or off. Owner only.' })
  setCashPayments(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ enabled: z.boolean() })))
    body: { enabled: boolean },
  ) {
    return this.orgs.setCashPayments(user, id, body.enabled);
  }

  @Get(':id/cash-bookings')
  @ApiOperation({ summary: 'Cash bookings awaiting collection at the counter.' })
  cashBookings(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Query(new ZodValidationPipe(z.object({ includeCollected: z.coerce.boolean().optional() })))
    q: { includeCollected?: boolean },
  ) {
    return this.orgs.cashBookings(user, id, q.includeCollected ?? false);
  }

  @Post(':id/members')
  @ApiOperation({ summary: 'Invite a team member.' })
  invite(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(inviteMemberSchema)) body: InviteMemberInput,
  ) {
    return this.orgs.inviteMember(user, id, body);
  }

  @Delete(':id/members/:memberId')
  @ApiOperation({ summary: 'Remove a team member. Owner only; their access ends at once.' })
  removeMember(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('memberId') memberId: string,
  ) {
    return this.orgs.removeMember(user, id, memberId);
  }

  @Patch(':id/members/:memberId')
  @ApiOperation({ summary: 'Change the role of a team member. Owner only.' })
  changeMemberRole(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('memberId') memberId: string,
    @Body(new ZodValidationPipe(changeMemberRoleSchema)) body: ChangeMemberRoleInput,
  ) {
    return this.orgs.changeMemberRole(user, id, memberId, body.role);
  }

  @Post(':id/members/:memberId/resend-invite')
  @ApiOperation({
    summary: 'Issue a fresh invitation link for a member who has not accepted yet.',
  })
  resendInvite(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('memberId') memberId: string,
  ) {
    return this.orgs.resendInvitation(user, id, memberId);
  }
}

/**
 * A team invitation, as its link reaches the invitee.
 *
 * Under `public/` for history and for the log redaction (the segment after
 * `public/invitations` is a credential and is never logged). Not every route here is public:
 *
 *   - describe (public): what the link is for, so the page can render before sign-in;
 *   - account/request-code and account (public): an account the invitation CREATED is claimed
 *     with a code sent to the invited address - the person cannot sign in yet;
 *   - accept (SIGNED IN): only the invited account's own session, with its email proved, can
 *     accept. The link alone is never enough (owner decision, 2026-10-26).
 *
 * The token is single-use, hashed at rest, and expires; an unknown token is answered exactly
 * like a spent one, so these routes cannot be used to discover which invitations exist.
 */
@ApiTags('invitations')
@Controller('public/invitations')
export class PublicInvitationsController {
  constructor(private readonly orgs: OrganizationsService) {}

  @Public()
  @Get(':token')
  @ApiOperation({ summary: 'What this invitation is for, so the page can be rendered.' })
  describe(@Param('token') token: string) {
    return this.orgs.describeInvitation(token);
  }

  /*
    Sends mail, so human-checked like every other code route, and throttled. The code goes only
    to the invited address; the per-account email-code limits apply on top.
  */
  @Public()
  @Throttle(AUTH_THROTTLE)
  @RequiresHumanCheck('otp')
  @Post(':token/account/request-code')
  @ApiOperation({ summary: 'Send a code to the invited address, to claim the account it made.' })
  requestAccountCode(@Param('token') token: string, @Req() req: Request) {
    return this.orgs.requestInvitationAccountCode(token, { ip: requestClientIp(req) });
  }

  @Public()
  @Throttle(AUTH_THROTTLE)
  @Post(':token/account')
  @ApiOperation({ summary: 'Claim the account an invitation made: the code, a name, a password.' })
  claimAccount(
    @Param('token') token: string,
    @Body(new ZodValidationPipe(claimInvitedAccountSchema)) body: ClaimInvitedAccountInput,
    @Req() req: Request,
  ) {
    return this.orgs.claimInvitedAccount(token, body, { ip: requestClientIp(req) });
  }

  /*
    NOT @Public: the global auth guard requires a session, and the service requires it to be the
    invited account's own, with its email proved. Any body is ignored - nothing the link holder
    can type changes the answer.
  */
  @ApiBearerAuth()
  @Throttle(AUTH_THROTTLE)
  @Post(':token/accept')
  @ApiOperation({ summary: 'Accept an invitation, signed in as the invited account.' })
  accept(@CurrentUser() user: RequestUser, @Param('token') token: string, @Req() req: Request) {
    return this.orgs.acceptInvitation(user, token, { ip: requestClientIp(req) });
  }
}

@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.ORGANIZER_REVIEW)
@Controller('admin/organizers')
export class AdminOrganizationsController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly lifecycle: OrganizationLifecycleService,
    private readonly application: OrganizationApplicationService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List organizations for review (admin).' })
  list(
    @Query(
      new ZodValidationPipe(
        paginationSchema.extend({
          // ACTIVE = every status except SUSPENDED (the admin console's default list).
          status: z
            .union([z.nativeEnum(OrganizationStatus), z.literal(ACTIVE_ORGANIZERS)])
            .optional(),
          // Searched in the DATABASE. The console used to filter the fetched page.
          q: z.string().trim().optional(),
          // Scope to one row of the grouped summary. See `admin/group-scope.ts`.
          ...groupScopeFields,
          // Where the organization is registered, by ISO code. See `admin/country-filter.ts`.
          country: countryFilterField,
          // Organizers whose changed legal details wait for a decision (payouts held meanwhile).
          legalIdentity: z.literal('PENDING_REVIEW').optional(),
          // Pending organizers by where their application stands. SUBMITTED is the review queue.
          application: z.enum(['SUBMITTED', 'CORRECTIONS', 'NOT_SUBMITTED']).optional(),
        }),
      ),
    )
    q: {
      page: number;
      pageSize: number;
      status?: OrganizationStatus | typeof ACTIVE_ORGANIZERS;
      q?: string;
      country?: string;
      legalIdentity?: 'PENDING_REVIEW';
      application?: ApplicationFilter;
    } & GroupScope,
  ) {
    return this.orgs.adminList(
      q.status,
      q.page,
      q.pageSize,
      q.q || undefined,
      q,
      q.country,
      q.legalIdentity,
      q.application,
    );
  }

  /**
   * What a reviewer needs before deciding, in one call.
   *
   * Sits beside the decision rather than inside the list, because the list is a queue and
   * this is the file: assembling it for fifty rows nobody will open would make the queue
   * slow in order to answer a question nobody asked yet.
   */
  @Get(':id/review-signals')
  @ApiOperation({
    summary:
      'Registration signals for review (admin): declared legal identity, owner account age ' +
      'and email domain, other organizations by the same owner, and name collisions.',
  })
  reviewSignals(@Param('id') id: string) {
    return this.orgs.reviewSignals(id);
  }

  /** The organizer's application, as the organizer sees it: every item, its value and state. */
  @Get(':id/application')
  @ApiOperation({ summary: "An organizer's application checklist (admin)." })
  adminApplication(@Param('id') id: string) {
    return this.application.compute(id);
  }

  /**
   * Ask for specific corrections. The application goes back to the organizer ("Action
   * required") and the owners are emailed each item with what to change.
   */
  @Post(':id/application/corrections')
  @ApiOperation({ summary: 'Ask an organizer to correct specific items (admin).' })
  requestCorrections(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          corrections: z
            .array(
              z.object({
                key: z.enum(CORRECTABLE_KEYS),
                note: z.string().trim().min(1).max(500),
              }),
            )
            .min(1)
            .max(CORRECTABLE_KEYS.length),
        }),
      ),
    )
    body: { corrections: { key: (typeof CORRECTABLE_KEYS)[number]; note: string }[] },
  ) {
    return this.application.requestCorrections(admin, id, body.corrections);
  }

  @Post(':id/review')
  @ApiOperation({ summary: 'Approve or reject an organization (admin).' })
  review(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(reviewDecisionSchema)) body: ReviewDecisionInput,
  ) {
    return this.orgs.review(admin, id, body);
  }

  /*
    Stopping an organizer, and removing one.

    Most organizers somebody wants gone cannot be deleted: they have taken money and issued
    tickets, and those records answer a chargeback months later. Suspension is the real
    answer in that case, and it stops new sales the moment it is set - see the booking path.
  */
  @Post(':id/suspension')
  // Step-up: it stops (or restarts) every sale an organizer makes, and their payouts with it.
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Suspend an organizer, or reinstate one (admin).' })
  setSuspension(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({ suspended: z.boolean(), reason: z.string().trim().max(500).optional() }),
      ),
    )
    body: { suspended: boolean; reason?: string },
  ) {
    return this.lifecycle.setSuspended(admin, id, body.suspended, body.reason);
  }

  @Get(':id/readiness')
  @ApiOperation({ summary: 'What this organizer still has to complete (admin).' })
  adminReadiness(@Param('id') id: string) {
    return this.lifecycle.readiness(id);
  }

  @Get(':id/deletion-blockers')
  @ApiOperation({ summary: 'What stands in the way of deleting this organizer (admin).' })
  deletionBlockers(@Param('id') id: string) {
    return this.lifecycle
      .deletionBlockers(id)
      .then((blockers) => ({ blockers, deletable: blockers.length === 0 }));
  }

  @Delete(':id')
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Delete an organizer that never traded (admin).' })
  removeOrganization(@CurrentUser() admin: RequestUser, @Param('id') id: string) {
    return this.lifecycle.remove(admin, id);
  }

  @Get(':id/legal-identity')
  @ApiOperation({ summary: "An organization's legal + tax identity, read by an admin." })
  adminLegalIdentity(@CurrentUser() admin: RequestUser, @Param('id') id: string) {
    return this.orgs.adminLegalIdentityStatus(id, admin);
  }

  @Patch(':id/legal-identity')
  @ApiOperation({
    summary: "Record an organization's legal + tax identity on their behalf (admin).",
  })
  adminUpdateLegalIdentity(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateOrganizationLegalIdentitySchema))
    body: UpdateOrganizationLegalIdentityInput,
  ) {
    return this.orgs.adminUpdateLegalIdentity(admin, id, body);
  }

  /*
    An independent decision on a changed legal identity. Until it is approved the
    organizer's payouts are on hold (markPaid and settlement release both refuse); their
    sales and events are untouched. The reviewer may not be whoever made the change or a
    member of the organization (checked in the service).
  */
  @Post(':id/legal-identity/review')
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Approve a changed legal identity, or ask for changes (admin).' })
  reviewLegalIdentity(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(
        z.object({
          decision: z.enum(['APPROVE', 'REQUEST_CHANGES']),
          note: z.string().trim().max(500).optional(),
          selfApproval: z.boolean().optional(),
          reason: z.string().trim().max(500).optional(),
        }),
      ),
    )
    body: {
      decision: 'APPROVE' | 'REQUEST_CHANGES';
      note?: string;
      selfApproval?: boolean;
      reason?: string;
    },
  ) {
    return this.orgs.reviewLegalIdentity(admin, id, body);
  }

  @Patch(':id/auto-approve')
  @ApiOperation({
    summary: 'Let a trusted organizer publish events without review, or stop them (admin).',
  })
  setAutoApprove(
    @CurrentUser() admin: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ enabled: z.boolean() })))
    body: { enabled: boolean },
  ) {
    return this.orgs.setAutoApprove(admin, id, body.enabled);
  }
}

/**
 * The organization's profile picture, for anybody's browser.
 *
 * Public and unthrottled for the same reason an event poster is: it is an `<img>` on pages
 * that render many of them, and a throttle here shows customers broken images. The headers
 * are the poster's headers - cross-origin so the console and storefront can render it, a
 * locked-down CSP and `nosniff` so the bytes can only ever be treated as an image, and an
 * ETag so a repeat visit is a 304.
 */
@ApiTags('public')
@Controller('public/organizers')
export class PublicOrganizerLogoController {
  constructor(private readonly logos: OrganizationImagesService) {}

  @Public()
  @SkipThrottle()
  @Get(':id/logo')
  @ApiOperation({ summary: "An organization's profile picture." })
  async logo(
    @Param('id') id: string,
    @Query('v') version: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    return this.send(res, await this.logos.read(id, 'LOGO'), version, ifNoneMatch);
  }

  @Public()
  @SkipThrottle()
  @Get(':id/cover')
  @ApiOperation({ summary: "An organization's cover image." })
  async cover(
    @Param('id') id: string,
    @Query('v') version: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    return this.send(res, await this.logos.read(id, 'COVER'), version, ifNoneMatch);
  }

  private send(
    res: Response,
    image: {
      bytes?: Uint8Array;
      /** Set when the object is in a public bucket with a reachable CDN address. */
      redirectTo?: string;
      contentType: string;
      sha256: string;
    } | null,
    version: string | undefined,
    ifNoneMatch: string | undefined,
  ): void {
    if (!image) {
      res.status(404).json({ code: 'NOT_FOUND', message: 'This organizer has no such image.' });
      return;
    }
    /*
      Once the object is on a CDN, stop proxying it. 301 because the content hash is in the URL
      on both sides, so this address will always answer with this picture - and the link an
      organizer already pasted somewhere keeps working.
    */
    /*
      The redirect needs the cross-origin policy too, and that is not obvious.

      `Cross-Origin-Resource-Policy` is checked against EVERY response in the chain, not just the
      one carrying the bytes. This branch set only `Cache-Control`, so helmet's default
      `same-origin` went out on the 301 - and the browser refused the image before it ever
      followed the redirect to the bucket. The object was in R2, the bucket was public, curl
      fetched it happily, and every `<img>` on the storefront was broken.

      `curl` does not enforce CORP, which is why this survived an end-to-end check that looked
      thorough. Only a browser shows it.
    */
    if (image.redirectTo) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.redirect(301, image.redirectTo);
      return;
    }
    const current = image.sha256.slice(0, 16);
    const etag = `"${current}"`;
    res.setHeader('ETag', etag);
    res.setHeader(
      'Cache-Control',
      version === current ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    );
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (ifNoneMatch === etag) {
      res.status(304).end();
      return;
    }
    // Reached only when there is no CDN address, so the bytes are always present here.
    const bytes = Buffer.from(image.bytes ?? new Uint8Array());
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Content-Length', String(bytes.length));
    res.status(200).end(bytes);
  }
}
