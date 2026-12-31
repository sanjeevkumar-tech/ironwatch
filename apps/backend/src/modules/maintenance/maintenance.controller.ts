import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { ArrayMaxSize, IsArray, IsDateString, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { LONG_DOWN_HOURS, MAINTENANCE_SCOPES, MaintenanceService } from './maintenance.service';

class CreateMaintenanceDto {
  @IsString() @MinLength(2) @MaxLength(120) title: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  @IsOptional() @IsDateString() startsAt?: string;
  @IsDateString() endsAt: string;
  @IsIn(MAINTENANCE_SCOPES) scopeType: string;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(200, { each: true }) scopeValues?: string[];
}

/** Planned work: alerts paused for the covered servers. */
@ApiTags('Maintenance')
@ApiBearerAuth('JWT-auth')
@Controller('maintenance')
export class MaintenanceController {
  constructor(private readonly maintenance: MaintenanceService) {}

  @Get()
  @ApiOperation({ summary: 'Active and planned windows (when=current) or finished and cancelled ones (when=past)' })
  list(@OrganizationId() orgId: string, @Query('when') when?: string) {
    return this.maintenance.list(orgId, when === 'past' ? 'past' : 'current');
  }

  @Get('long-down')
  @ApiOperation({ summary: 'Servers offline for 2+ hours (or ?hours=), with the end of any maintenance window that already covers them' })
  longDown(@OrganizationId() orgId: string, @Query('hours') hours?: string) {
    const h = Number(hours);
    return this.maintenance.longDown(orgId, Number.isFinite(h) && h >= 1 && h <= 168 ? h : LONG_DOWN_HOURS);
  }

  @Get('assets/:assetId')
  forAsset(@OrganizationId() orgId: string, @Param('assetId') assetId: string) {
    return this.maintenance.forAsset(orgId, assetId);
  }

  @Post()
  @Roles(OrgRole.MEMBER)
  create(@OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @Body() dto: CreateMaintenanceDto) {
    return this.maintenance.create(orgId, { sub: user.sub, name: user.username ?? user.email }, dto);
  }

  @Post(':id/end')
  @HttpCode(HttpStatus.OK)
  @Roles(OrgRole.MEMBER)
  end(@OrganizationId() orgId: string, @CurrentUser('sub') userId: string, @Param('id') id: string) {
    return this.maintenance.end(orgId, userId, id);
  }
}
