import { Body, Controller, Delete, ForbiddenException, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { OrgRole, SecurityEventType, SecuritySource } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { IsEnum, IsInt, IsIP, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { SecurityService } from './security.service';
import { AuditService } from '../audit/audit.service';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import type { Request } from 'express';

class SummaryQueryDto {
  @ApiPropertyOptional({ default: 24, description: 'Look-back window in hours (1-720)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(720)
  hours?: number;
}

class EventsQueryDto {
  @ApiPropertyOptional({ enum: SecurityEventType })
  @IsOptional()
  @IsEnum(SecurityEventType)
  type?: SecurityEventType;

  @ApiPropertyOptional({ enum: SecuritySource })
  @IsOptional()
  @IsEnum(SecuritySource)
  source?: SecuritySource;

  @ApiPropertyOptional()
  @IsOptional()
  @IsIP()
  ip?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

class IpDetailQueryDto {
  @ApiPropertyOptional({ description: 'Re-run the ownership lookup instead of using the cache' })
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  refresh?: boolean;
}

class BlockIpDto {
  @IsIP()
  ip: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason: string;

  @ApiPropertyOptional({ description: 'Minutes; omit to block until unblocked' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(525_600)
  minutes?: number;
}

class TrustIpDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  cidr: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

function platformOnly(user: JwtPayload | undefined) {
  if (!user?.isSuperAdmin) {
    throw new ForbiddenException('Blocking and trusting addresses applies to the whole platform; only a super administrator can change it');
  }
}

@ApiTags('Security')
@ApiBearerAuth('JWT-auth')
@Controller('security')
@Roles(OrgRole.ADMIN)
export class SecurityController {
  constructor(
    private readonly security: SecurityService,
    private readonly audit: AuditService,
  ) {}

  private scope(orgId: string, user: JwtPayload) {
    return { orgId, isSuperAdmin: !!user?.isSuperAdmin };
  }

  @Get('summary')
  @ApiOperation({ summary: 'Attack overview: top source IPs with owner/country, targets, incidents, timeline' })
  summary(@OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @Query() q: SummaryQueryDto) {
    return this.security.summary(this.scope(orgId, user), q.hours ?? 24);
  }

  @Get('events')
  @ApiOperation({ summary: 'Security events (failed logins, BMC logins, incidents, blocks)' })
  events(@OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @Query() q: EventsQueryDto) {
    return this.security.listEvents(this.scope(orgId, user), { ...q, page: q.page ?? 1, limit: q.limit ?? 50 });
  }

  @Get('ip/:ip')
  @ApiOperation({ summary: 'Everything known about one source IP: owner, country, reverse DNS, activity' })
  ip(@OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @Param('ip') ip: string, @Query() q: IpDetailQueryDto) {
    return this.security.ipDetail(this.scope(orgId, user), ip, !!q.refresh);
  }

  // The block and trust lists act on the whole platform (every organization's users reach IronWatch
  // through them), so only a super administrator reads or changes them (IW-AUD-035). An organization
  // admin gets empty lists, so the Security page and the phone app keep working.

  @Get('blocked')
  @ApiOperation({ summary: 'Currently blocked IP addresses (super administrators)' })
  blocked(@CurrentUser() user: JwtPayload) {
    return user?.isSuperAdmin ? this.security.listBlocked() : [];
  }

  @Post('blocked')
  @ApiOperation({ summary: 'Block an IP address from reaching IronWatch (super administrators)' })
  async block(@CurrentUser() user: JwtPayload, @OrganizationId() orgId: string, @Body() dto: BlockIpDto) {
    platformOnly(user);
    const row = await this.security.blockIp(dto.ip, dto.reason, dto.minutes ?? null, 'manual', user?.sub);
    await this.audit.log({ orgId, userId: user.sub, action: 'IP_BLOCK', resource: 'blocked-ip', resourceId: dto.ip, newValue: { reason: dto.reason, minutes: dto.minutes ?? null } });
    return row;
  }

  @Delete('blocked/:ip')
  @ApiOperation({ summary: 'Unblock an IP address (super administrators)' })
  async unblock(@CurrentUser() user: JwtPayload, @OrganizationId() orgId: string, @Param('ip') ip: string) {
    platformOnly(user);
    const res = await this.security.unblockIp(ip);
    await this.audit.log({ orgId, userId: user.sub, action: 'IP_UNBLOCK', resource: 'blocked-ip', resourceId: ip });
    return res;
  }

  @Get('my-ip')
  @ApiOperation({ summary: 'The address this browser reaches IronWatch from' })
  myIp(@Req() req: Request) {
    return { ip: req.ip ?? null, trusted: req.ip ? this.security.isAllowlisted(req.ip) : false };
  }

  @Get('trusted')
  @ApiOperation({ summary: 'Addresses IronWatch never blocks automatically (super administrators)' })
  trusted(@CurrentUser() user: JwtPayload) {
    return user?.isSuperAdmin ? this.security.listTrusted() : [];
  }

  @Post('trusted')
  @ApiOperation({ summary: 'Trust an IP or IPv4 range (office, VPN); lifts any block on it (super administrators)' })
  async trust(@CurrentUser() user: JwtPayload, @OrganizationId() orgId: string, @Body() dto: TrustIpDto) {
    platformOnly(user);
    const row = await this.security.addTrusted(dto.cidr, dto.note, user?.sub);
    await this.audit.log({ orgId, userId: user.sub, action: 'IP_TRUST', resource: 'trusted-ip', resourceId: dto.cidr, newValue: { note: dto.note ?? null } });
    return row;
  }

  @Delete('trusted/:id')
  @ApiOperation({ summary: 'Stop trusting an address (super administrators)' })
  async untrust(@CurrentUser() user: JwtPayload, @OrganizationId() orgId: string, @Param('id') id: string) {
    platformOnly(user);
    const res = await this.security.removeTrusted(id);
    await this.audit.log({ orgId, userId: user.sub, action: 'IP_UNTRUST', resource: 'trusted-ip', resourceId: id });
    return res;
  }
}
