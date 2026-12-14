import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { SlaService } from './sla.service';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { PortalRoute } from '../../common/decorators/portal-route.decorator';
import { Audited } from '../../common/interceptors/bmc-audit.interceptor';

class SlaQuery {
  @Matches(/^\d{4}-\d{2}$/, { message: 'month must look like 2026-10' }) month: string;
  @IsOptional() @IsString() @MaxLength(40) customerId?: string;
  @IsOptional() @IsIn(['pdf', 'xlsx', 'csv']) format?: 'pdf' | 'xlsx' | 'csv';
}

/**
 * Uptime / SLA report. Staff see the servers in their scope; portal customers see only theirs, because the
 * per-request access scope limits the asset query.
 */
@ApiTags('SLA')
@ApiBearerAuth('JWT-auth')
@PortalRoute()
@Controller('sla')
export class SlaController {
  constructor(private readonly sla: SlaService) {}

  @Get()
  @ApiOperation({ summary: 'Monthly uptime per server (from 5-minute status checks; maintenance excluded)' })
  report(@OrganizationId() orgId: string, @Query() q: SlaQuery) {
    return this.sla.report(orgId, q.month, q.customerId);
  }

  @Get('export')
  @ApiOperation({ summary: 'The uptime report as PDF, Excel or CSV' })
  @Audited({ action: 'REPORT_EXPORT', resource: 'sla-report', query: true })
  async export(@OrganizationId() orgId: string, @Query() q: SlaQuery, @Res() res: Response) {
    const file = await this.sla.export(orgId, q.month, q.format ?? 'pdf', q.customerId);
    res.setHeader('Content-Type', file.type);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(file.body);
  }
}
