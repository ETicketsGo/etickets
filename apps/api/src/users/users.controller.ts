import { Body, Controller, Delete, Get, Patch, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';
import { AdminPermission, Role, UserStatus, isResidenceCountry } from '@eticketsgo/shared-types';
import { paginationSchema } from '@eticketsgo/validation';
import { UsersService } from './users.service';
import { AccountDeletionService } from './account-deletion.service';
import { PersonalDataExportService } from './personal-data-export.service';
import { CurrentUser, RequiresAdmin, Roles } from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';

/*
  Both fields optional, at least one present: the profile name form sends only `fullName`
  (unchanged), the residence picker sends only `countryOfResidence`. `null` clears the
  residence - "I would rather not say" is a real answer.
*/
export const updateProfileSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    countryOfResidence: z
      .string()
      .trim()
      .toUpperCase()
      .refine(isResidenceCountry, 'Choose a country from the list.')
      .nullable()
      .optional(),
  })
  .refine((b) => b.fullName !== undefined || b.countryOfResidence !== undefined, {
    message: 'Nothing to update.',
  });

/**
 * Per client (network address), on top of the per-ACCOUNT limit of three an hour that the
 * service enforces from the audit log. The throttler runs before authentication, so it cannot
 * count per account itself; this only stops one client hammering the route. 30, not 10: many
 * people share one address on mobile networks (carrier NAT), and one of them must not lock the
 * rest out for an hour.
 */
export const DATA_EXPORT_THROTTLE = { default: { limit: 30, ttl: 60 * 60_000 } };

/**
 * Optional coarse reason for leaving. Bounded here and reduced to a known category by
 * the service — free text typed by a user should not survive in an audit table that
 * outlives the deletion they just requested.
 */
const deleteAccountSchema = z
  .object({
    reason: z.string().trim().max(200).optional(),
    /*
      Optional "anything else?" Kept only while EXIT_FEEDBACK_ENABLED is on, and then with no
      link to the account (see AccountDeletionService.recordLeavingFeedback). Never audited.
    */
    comment: z.string().trim().max(1000).optional(),
  })
  .optional()
  .default({});

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly accountDeletion: AccountDeletionService,
    private readonly dataExport: PersonalDataExportService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'Get the current user profile.' })
  me(@CurrentUser('id') userId: string) {
    return this.users.profile(userId);
  }

  @Patch('me')
  @ApiOperation({ summary: 'Update the current user profile.' })
  updateMe(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(updateProfileSchema))
    body: { fullName?: string; countryOfResidence?: string | null },
  ) {
    return this.users.updateProfile(userId, body);
  }

  /**
   * Download my data: the caller's own records as a JSON file (right of access).
   *
   * Only ever the caller's: the user id comes from the verified token, never from the request.
   * No re-authentication step: customer accounts have no step-up primitive (the admin MFA
   * step-up is for back-office sessions), for the reason given on DELETE /users/me below.
   * Limits, audit and what is left out: PersonalDataExportService.
   *
   * Errors (429, 404) are thrown before any header is set, so they reach the client as the
   * usual JSON error. The file itself is sent raw, not in the API's `{ data }` envelope.
   */
  @Get('me/data-export')
  @Throttle(DATA_EXPORT_THROTTLE)
  @ApiOperation({ summary: 'Download the current user personal data as JSON.' })
  @ApiResponse({ status: 200, description: 'A JSON file, sent as an attachment.' })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED - three downloads an hour.' })
  async downloadMyData(@CurrentUser('id') userId: string, @Res() res: Response) {
    const file = await this.dataExport.exportFor(userId);
    const day = file.generatedAt.slice(0, 10);
    res.status(200);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="eticketsgo-my-data-${day}.json"`);
    // The web app fetches this cross-origin; without this the browser hides the file name.
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    // A person's whole record must never sit in a shared or browser cache.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.send(JSON.stringify(file, null, 2));
  }

  /**
   * Delete the caller's account.
   *
   * Required by both app stores for any app that lets you create an account. Idempotent:
   * a retry after a dropped response returns the same success rather than a 404, because
   * a mobile client must never be told a completed deletion failed.
   *
   * Re-authentication is NOT required here. The mobile flow gates it behind an explicit
   * typed confirmation, and the API has no re-auth primitive short of asking for the
   * password again — which for an OAuth-less, password-only account adds a step without
   * adding assurance, since the bearer token already proves the same secret.
   */
  @Delete('me')
  @ApiOperation({ summary: 'Delete the current user account (irreversible).' })
  @ApiResponse({ status: 200, description: 'Account deleted, or already deleted.' })
  @ApiResponse({ status: 409, description: 'ACCOUNT_DELETION_BLOCKED — sole organization owner.' })
  deleteMe(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(deleteAccountSchema)) body: { reason?: string; comment?: string },
  ) {
    // No IP or user agent is passed on: the deletion audit row keeps neither.
    return this.accountDeletion.deleteMe(userId, { reason: body?.reason, comment: body?.comment });
  }

  /*
    Every account's name, email, roles and status — the platform's whole customer directory.

    It carried `@Roles(ADMIN)` and no capability, and the permission guard lets a route that
    declares no capability through. So an admin account granted nothing at all, or only
    moderation, could page through every customer's email address — the "every admin can do
    everything" behaviour the capability model replaced, surviving in the one admin route that
    does not live under `/admin`. BOOKING_READ is the support desk's floor for reading customer
    records, which is what this is.
  */
  @Get()
  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  @RequiresAdmin(AdminPermission.BOOKING_READ)
  @ApiOperation({ summary: 'List users (admin).' })
  list(
    @Query(
      new ZodValidationPipe(
        paginationSchema.extend({
          q: z.string().optional(),
          /*
            Role, status and country are filtered in the DATABASE now.

            The console used to fetch a page and then hide the rows that did not match, so
            "suspended accounts" showed the suspended ones among the first twenty - usually none -
            under a pager that still counted the whole directory.
          */
          role: z.nativeEnum(Role).optional(),
          status: z.nativeEnum(UserStatus).optional(),
          /** A country in any spelling. Matched against where the account bought or belongs. */
          country: z.string().optional(),
        }),
      ),
    )
    q: {
      page: number;
      pageSize: number;
      q?: string;
      role?: Role;
      status?: UserStatus;
      country?: string;
    },
  ) {
    return this.users.list(q.page, q.pageSize, {
      query: q.q,
      role: q.role,
      status: q.status,
      country: q.country,
    });
  }

  /*
    The shape of the directory, so the console can show what is there before somebody filters.

    Same capability as the list: it is a count of the same records, and a count of customers per
    country is not a lesser fact than their names.
  */
  @Get('directory-summary')
  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  @RequiresAdmin(AdminPermission.BOOKING_READ)
  @ApiOperation({ summary: 'Account counts by country, role and status (admin).' })
  directorySummary() {
    return this.users.directorySummary();
  }
}
