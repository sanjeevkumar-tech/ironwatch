import { Controller, Delete, Get, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { OrgRole } from '@prisma/client';
import type { Request } from 'express';
import { ConsoleShareService } from './console-share.service';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuditBmc } from '../../common/interceptors/bmc-audit.interceptor';
import { RequireAssetAction } from '../../common/access/asset-action.guard';
import { publicOrigin } from '../../common/utils/public-origin';

/** Public address of the web app: configuration, not the request's Host (IW-AUD-052). */
const originOf = (req: Request): string => publicOrigin(req);

@ApiTags('KVM')
@ApiBearerAuth('JWT-auth')
@Controller('assets')
export class ConsoleShareController {
  constructor(private readonly shares: ConsoleShareService) {}

  @RequireAssetAction('manage', 'id')
  @Get(':id/console-shares')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Console links handed out for this server' })
  list(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.shares.list(id, orgId);
  }

  @AuditBmc({ action: 'KVM_SHARE_CREATE', assetParam: 'id' })
  @RequireAssetAction('manage', 'id')
  @Post(':id/console-shares')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Create a link that gives a customer this server’s console for 5 minutes (link returned once)' })
  create(@Param('id') id: string, @OrganizationId() orgId: string, @CurrentUser('sub') userId: string, @Req() req: Request) {
    return this.shares.create(id, orgId, userId, originOf(req));
  }

  @AuditBmc({ action: 'KVM_SHARE_END', assetParam: 'id' })
  @RequireAssetAction('manage', 'id')
  @Delete(':id/console-shares/:shareId')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'End a console link now (closes the customer’s console)' })
  revoke(@Param('id') id: string, @Param('shareId') shareId: string, @OrganizationId() orgId: string) {
    return this.shares.revoke(id, shareId, orgId);
  }
}

/** Used by the customer's browser: no IronWatch login, only the link token. */
@ApiTags('KVM')
@Public()
@Throttle({ default: { limit: 30, ttl: 60_000 } })
@Controller('public/console')
export class PublicConsoleController {
  constructor(private readonly shares: ConsoleShareService) {}

  @Get(':token')
  info(@Param('token') token: string) {
    return this.shares.info(token);
  }

  @Post(':token/connect')
  connect(@Param('token') token: string, @Req() req: Request) {
    return this.shares.connect(token, req.ip);
  }

  @Get(':token/progress')
  progress(@Param('token') token: string) {
    return this.shares.progress(token);
  }

  @Post(':token/login')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  login(@Param('token') token: string) {
    return this.shares.login(token);
  }
}
