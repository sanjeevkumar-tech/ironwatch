import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { ApiKeyAuth, ApiKeyGuard, RequireScope } from './api-key.guard';
import type { AuthenticatedKey } from './api-keys.service';
import { IntegrationsService, POWER } from './integrations.service';
import { publicOrigin } from '../../common/utils/public-origin';

class ListQuery {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsString() @MaxLength(100) serial?: string;
  @IsOptional() @IsString() @MaxLength(64) ip?: string;
  @IsOptional() @IsString() @MaxLength(64) clientId?: string;
}
class PowerDto {
  @IsIn(Object.keys(POWER)) action: keyof typeof POWER;
}
class MonthQuery {
  @Matches(/^\d{4}-\d{2}$/, { message: 'month must look like 2026-10' }) month: string;
}
class ProvisionDto {
  @IsString() @IsNotEmpty() @MaxLength(40) serverId: string;
  @IsString() @IsNotEmpty() @MaxLength(64) clientId: string;
  @IsString() @IsNotEmpty() @MaxLength(120) name: string;
  @IsOptional() @IsEmail() email?: string;
  // Service id in the billing system, e.g. the WHMCS service id
  @IsOptional() @IsString() @MaxLength(64) serviceRef?: string;
}
class SuspendDto {
  @IsOptional() @IsString() @MaxLength(200) reason?: string;
  @IsOptional() @IsBoolean() powerOff?: boolean;
}
class TerminateDto {
  @IsOptional() @IsBoolean() powerOff?: boolean;
}
class SsoDto {
  @IsString() @IsNotEmpty() @MaxLength(64) clientId: string;
  @IsEmail() email: string;
  @IsOptional() @IsString() @MaxLength(120) name?: string;
}

/** Address of this IronWatch as the customer's browser reaches it: from configuration (IW-AUD-052). */
export { publicOrigin };

/**
 * Integration API for WHMCS and scripts. Signed in with an API key only (`X-API-Key`), never with a user session.
 * Keys see only what their scopes and customer allow; every change is in the audit log with the key's name.
 */
@ApiTags('Integrations (API key)')
@ApiHeader({ name: 'X-API-Key', description: 'iwk_... key from Settings → API keys', required: true })
@Public()
@UseGuards(ApiKeyGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
@Controller('integrations')
export class IntegrationsController {
  constructor(
    private readonly svc: IntegrationsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('ping')
  @ApiOperation({ summary: 'Check the key: returns the organization, key name and scopes' })
  async ping(@ApiKeyAuth() key: AuthenticatedKey) {
    const org = await this.prisma.organization.findUnique({ where: { id: key.organizationId }, select: { name: true } });
    return { ok: true, organization: org?.name, key: key.name, scopes: key.scopes, customerId: key.customerId };
  }

  @Get('servers')
  @RequireScope('servers:read')
  @ApiOperation({ summary: 'Servers the key can reach; filter by search, serial, ip or billing client id' })
  list(@ApiKeyAuth() key: AuthenticatedKey, @Query() q: ListQuery) {
    return this.svc.list(key, q);
  }

  @Get('servers/:id')
  @RequireScope('servers:read')
  get(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string) {
    return this.svc.get(key, id);
  }

  @Get('servers/:id/power')
  @RequireScope('servers:read')
  @ApiOperation({ summary: 'Power state read from the BMC now' })
  powerState(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string) {
    return this.svc.powerState(key, id);
  }

  @Get('servers/:id/uptime')
  @RequireScope('servers:read')
  @ApiOperation({ summary: 'Uptime of one server for a month' })
  uptime(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string, @Query() q: MonthQuery) {
    return this.svc.uptime(key, id, q.month);
  }

  @Post('servers/:id/power')
  @HttpCode(HttpStatus.OK)
  @RequireScope('power')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Power on, power off or restart' })
  power(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string, @Body() dto: PowerDto, @Req() req: Request) {
    return this.svc.power(key, id, dto.action, req.ip);
  }

  @Post('servers/:id/console')
  @HttpCode(HttpStatus.OK)
  @RequireScope('console')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'A 5-minute browser console link for the client' })
  console(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string, @Req() req: Request) {
    return this.svc.console(key, id, publicOrigin(req), req.ip);
  }

  @Post('provision')
  @HttpCode(HttpStatus.OK)
  @RequireScope('provision')
  @ApiOperation({ summary: 'Give a server to a billing client (creates the customer by client id when new)' })
  provision(@ApiKeyAuth() key: AuthenticatedKey, @Body() dto: ProvisionDto, @Req() req: Request) {
    return this.svc.provision(key, dto, req.ip);
  }

  @Post('servers/:id/suspend')
  @HttpCode(HttpStatus.OK)
  @RequireScope('provision')
  @ApiOperation({ summary: 'Suspend: the client may still look but not power or open the console; optionally power off' })
  suspend(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string, @Body() dto: SuspendDto, @Req() req: Request) {
    return this.svc.suspend(key, id, dto, req.ip);
  }

  @Post('servers/:id/unsuspend')
  @HttpCode(HttpStatus.OK)
  @RequireScope('provision')
  unsuspend(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string, @Req() req: Request) {
    return this.svc.unsuspend(key, id, req.ip);
  }

  @Post('servers/:id/terminate')
  @HttpCode(HttpStatus.OK)
  @RequireScope('provision')
  @ApiOperation({ summary: 'Take the server away from its customer; optionally power off' })
  terminate(@ApiKeyAuth() key: AuthenticatedKey, @Param('id') id: string, @Body() dto: TerminateDto, @Req() req: Request) {
    return this.svc.terminate(key, id, dto, req.ip);
  }

  @Post('sso')
  @HttpCode(HttpStatus.OK)
  @RequireScope('sso')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'One-time 60-second portal sign-in link for a client signed in to the billing system' })
  sso(@ApiKeyAuth() key: AuthenticatedKey, @Body() dto: SsoDto, @Req() req: Request) {
    return this.svc.sso(key, dto, publicOrigin(req), req.ip);
  }
}
