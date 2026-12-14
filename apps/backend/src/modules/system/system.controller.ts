import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { JobsService } from './jobs.service';
import { SystemLogService } from './system-log.service';
import { ChecklistService } from './checklist.service';
import { HealthWatchService } from './health-watch.service';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

class PolicyDto {
  @IsBoolean() requireAdminMfa: boolean;
}

class ErrorQuery {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsString() @MaxLength(120) context?: string;
}

function platformOnly(user: JwtPayload) {
  if (!user?.isSuperAdmin) throw new ForbiddenException('The job queues cover the whole server; only a super administrator can see or change them');
}

/** Tools: background jobs, error log and the security checklist. */
@ApiTags('System')
@ApiBearerAuth('JWT-auth')
@Roles(OrgRole.ADMIN)
@Controller('system')
export class SystemController {
  constructor(
    private readonly jobs: JobsService,
    private readonly logs: SystemLogService,
    private readonly checklist: ChecklistService,
    private readonly health: HealthWatchService,
  ) {}

  @Get('health')
  @ApiOperation({ summary: 'IronWatch self-check: jobs, queue, DC agents, backups, disk, certificate (every 5 min)' })
  healthStatus(@OrganizationId() orgId: string) {
    return this.health.status(orgId);
  }

  /**
   * The queues are server-wide: failed jobs name every organization's servers with their errors, and a
   * retry or clear acts on all of them. Super administrators only (IW-AUD-064).
   */
  @Get('jobs')
  @ApiOperation({ summary: 'Scheduled jobs and work queues' })
  jobsOverview(@CurrentUser() user: JwtPayload) {
    platformOnly(user);
    return this.jobs.overview();
  }

  @Post('jobs/:queue/:id/retry')
  @HttpCode(HttpStatus.OK)
  retry(@Param('queue') queue: string, @Param('id') id: string, @CurrentUser() user: JwtPayload) {
    platformOnly(user);
    return this.jobs.retry(queue, id);
  }

  @Delete('jobs/:queue/failed')
  clearFailed(@Param('queue') queue: string, @CurrentUser() user: JwtPayload) {
    platformOnly(user);
    return this.jobs.clearFailed(queue);
  }

  /** Errors are server-wide (they can name any organization's servers), so super administrators only. */
  @Get('errors')
  errors(@CurrentUser() user: JwtPayload, @Query() q: ErrorQuery) {
    if (!user.isSuperAdmin) throw new ForbiddenException('Only a super administrator can read the error log');
    return this.logs.list(q);
  }

  @Delete('errors')
  clearErrors(@CurrentUser() user: JwtPayload) {
    if (!user.isSuperAdmin) throw new ForbiddenException('Only a super administrator can clear the error log');
    return this.logs.clear();
  }

  @Get('security-policy')
  policy(@OrganizationId() orgId: string) {
    return this.checklist.policy(orgId);
  }

  @Put('security-policy')
  @Roles(OrgRole.OWNER)
  @ApiOperation({ summary: 'Require 2-step sign-in for owners and admins (owners only; you need it on yourself first)' })
  setPolicy(@OrganizationId() orgId: string, @Body() dto: PolicyDto, @CurrentUser() user: JwtPayload) {
    return this.checklist.setPolicy(orgId, dto.requireAdminMfa, user);
  }

  @Get('checklist')
  @ApiOperation({ summary: 'Security checklist: serious threats first' })
  run(@OrganizationId() orgId: string) {
    return this.checklist.run(orgId);
  }
}
