import { Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import type { Response } from 'express';
import { FleetService } from './fleet.service';
import type { FleetFilters } from './fleet.util';
import type { ReportFormat, ReportType } from './fleet.reports';
import { OrganizationId } from '../../../common/decorators/organization.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { Audited } from '../../../common/interceptors/bmc-audit.interceptor';

class FleetFilterDto implements FleetFilters {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) search?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) datacenter?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) rack?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) vendor?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(150) model?: string;
  @ApiPropertyOptional({ description: 'CPU model, generation or vendor' }) @IsOptional() @IsString() @MaxLength(100) cpu?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsNumber() @Min(0) ramMinGiB?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsNumber() @Min(0) ramMaxGiB?: number;
  @ApiPropertyOptional({ enum: ['NVMe', 'SSD', 'HDD'] }) @IsOptional() @IsIn(['NVMe', 'SSD', 'HDD']) storageType?: 'NVMe' | 'SSD' | 'HDD';
  @ApiPropertyOptional({ enum: ['OK', 'Warning', 'Critical', 'Unknown'] }) @IsOptional() @IsIn(['OK', 'Warning', 'Critical', 'Unknown']) health?: 'OK' | 'Warning' | 'Critical' | 'Unknown';
  @ApiPropertyOptional() @IsOptional() @IsIn(['expired', 'expiring30', 'expiring90', 'expiring365', 'active', 'unknown']) warranty?: FleetFilters['warranty'];
}

class ReportQueryDto extends FleetFilterDto {
  @ApiPropertyOptional({ enum: ['pdf', 'xlsx', 'csv'] }) @IsOptional() @IsIn(['pdf', 'xlsx', 'csv']) format?: ReportFormat;
}

const filtersOf = (q: FleetFilterDto): FleetFilters => {
  const { ...f } = q as FleetFilterDto & { format?: string };
  delete (f as { format?: string }).format;
  return f;
};

@ApiTags('Hardware inventory')
@ApiBearerAuth('JWT-auth')
@Controller('inventory')
export class FleetController {
  constructor(private readonly fleet: FleetService) {}

  @Get('summary')
  @ApiOperation({ summary: 'Totals for the inventory dashboard: servers, cores, RAM, storage, health, warranty' })
  summary(@OrganizationId() orgId: string) {
    return this.fleet.summary(orgId);
  }

  @Get('servers')
  @ApiOperation({ summary: 'Asset explorer: one hardware row per server, filterable' })
  servers(@OrganizationId() orgId: string, @Query() q: FleetFilterDto) {
    return this.fleet.servers(orgId, filtersOf(q));
  }

  @Get('filters')
  @ApiOperation({ summary: 'Values for the explorer filters (datacenters, racks, vendors, models, CPUs)' })
  filters(@OrganizationId() orgId: string) {
    return this.fleet.filterOptions(orgId);
  }

  @Get('disk-risks')
  @ApiOperation({ summary: 'Disks that are failing or wearing out, across the servers you can see' })
  diskRisks(@OrganizationId() orgId: string) {
    return this.fleet.diskRisks(orgId);
  }

  @Get('firmware')
  @ApiOperation({ summary: 'Servers behind the newest BIOS/BMC firmware of their model' })
  firmware(@OrganizationId() orgId: string) {
    return this.fleet.firmware(orgId);
  }

  @Get('sync')
  syncStatus(@OrganizationId() orgId: string) {
    return this.fleet.syncStatus(orgId);
  }

  @Post('sync')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Read the inventory of every server with a Redfish credential now (background)' })
  syncAll(@OrganizationId() orgId: string) {
    return this.fleet.syncAll(orgId);
  }

  @Get('capacity')
  @ApiOperation({ summary: 'Capacity planning: memory headroom, storage, rack utilization, 30/60/90-day forecast' })
  capacity(@OrganizationId() orgId: string) {
    return this.fleet.capacity(orgId);
  }

  @Post('reports/send')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Send the weekly hardware summary and server report PDF to the alert channels now' })
  sendWeekly(@OrganizationId() orgId: string) {
    return this.fleet.sendWeeklyReport(orgId);
  }

  @Get('reports/:type')
  @ApiOperation({ summary: 'Download a report (servers, memory, storage, assets) as PDF, Excel or CSV' })
  @Audited({ action: 'REPORT_EXPORT', resource: 'fleet-report', idParam: 'type', query: true })
  async report(@OrganizationId() orgId: string, @Param('type') type: string, @Query() q: ReportQueryDto, @Res() res: Response) {
    if (!['servers', 'memory', 'storage', 'assets'].includes(type)) {
      res.status(400).json({ success: false, message: 'Report must be servers, memory, storage or assets' });
      return;
    }
    const file = await this.fleet.report(orgId, type as ReportType, q.format ?? 'pdf', filtersOf(q));
    res.type(file.type).setHeader('Content-Disposition', `attachment; filename="${file.filename}"`).send(file.body);
  }
}
