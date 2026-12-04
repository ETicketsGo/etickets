import { Body, Controller, Get, Header, Ip, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { RequiresAdmin, CurrentUser, Roles, type RequestUser } from '../../common/decorators';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { FinanceReconciliationService } from './finance-reconciliation.service';

function parseDate(raw: string | undefined, fallback: Date): Date {
  if (!raw) return fallback;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

/**
 * Finance reconciliation console (ADR-029). ADMIN/SUPER_ADMIN only. Detect + triage
 * discrepancies, assign, resolve (never auto-correct financial records), export CSV,
 * and see the aging report.
 */
@ApiTags('admin-finance')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.FINANCE_READ)
@Controller('admin/payments/finance')
export class FinanceReconciliationController {
  constructor(private readonly finance: FinanceReconciliationService) {}

  /*
    Reading the queue (list, CSV, aging) is FINANCE_READ, the class guard. Running detection files
    new discrepancy rows, and assign / resolve / ignore close or hand off a money finding - each
    an audited decision - so they need FINANCE_RESOLVE. All four used to inherit FINANCE_READ.
  */
  @Post('detect')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @ApiOperation({ summary: 'Run discrepancy detection over a window (admin).' })
  detect(
    @CurrentUser() user: RequestUser,
    @Ip() ip: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const toDate = parseDate(to, new Date());
    const fromDate = parseDate(from, new Date(toDate.getTime() - 24 * 3600 * 1000));
    return this.finance.detect(fromDate, toDate, { userId: user.id, ip });
  }

  @Get('discrepancies')
  @ApiOperation({ summary: 'List discrepancies (admin).' })
  list(@Query('status') status?: string, @Query('type') type?: string) {
    return this.finance.list({ status, type });
  }

  @Get('discrepancies.csv')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="discrepancies.csv"')
  @ApiOperation({ summary: 'Export discrepancies as CSV (admin).' })
  csv(@Query('status') status?: string, @Query('type') type?: string) {
    return this.finance.csv({ status, type });
  }

  @Get('aging')
  @ApiOperation({ summary: 'Aging report of open discrepancies (admin).' })
  aging() {
    return this.finance.aging();
  }

  @Get('resolved-without-evidence')
  @ApiOperation({
    summary:
      'Read-only audit: customer-money items resolved or ignored without provider evidence (admin).',
  })
  resolvedWithoutEvidence() {
    return this.finance.resolvedWithoutEvidence();
  }

  @Post('discrepancies/:id/acknowledge')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @ApiOperation({ summary: 'Mark an item seen without resolving it (admin).' })
  acknowledge(
    @CurrentUser() user: RequestUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ notes: z.string().min(1) }))) body: { notes: string },
  ) {
    return this.finance.acknowledge(id, body.notes, { userId: user.id, ip });
  }

  @Post('discrepancies/:id/assign')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  assign(
    @CurrentUser() user: RequestUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ userId: z.string().min(1) }))) body: { userId: string },
  ) {
    return this.finance.assign(id, body.userId, { userId: user.id, ip });
  }

  @Post('discrepancies/:id/resolve')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  resolve(
    @CurrentUser() user: RequestUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ notes: z.string().min(1) }))) body: { notes: string },
  ) {
    return this.finance.resolve(id, body.notes, { userId: user.id, ip });
  }

  @Post('discrepancies/:id/ignore')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  ignore(
    @CurrentUser() user: RequestUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ notes: z.string().min(1) }))) body: { notes: string },
  ) {
    return this.finance.ignore(id, body.notes, { userId: user.id, ip });
  }
}
