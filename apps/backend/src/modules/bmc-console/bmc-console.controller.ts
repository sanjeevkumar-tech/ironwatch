import { Controller, Delete, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import type { Request } from 'express';
import { BmcConsoleService } from './bmc-console.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { RequireAssetAction } from '../../common/access/asset-action.guard';
import { publicOrigin } from '../../common/utils/public-origin';

@ApiTags('BMC web console')
@ApiBearerAuth('JWT-auth')
@Controller('bmc-console')
export class BmcConsoleController {
  constructor(private readonly consoles: BmcConsoleService) {}

  /** Opens a console session; the browser follows the returned one-time URL in a new tab. */
  @RequireAssetAction('kvm', 'assetId')
  @Post('assets/:assetId/session')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: "Open the BMC's own web interface (iLO, iDRAC, ...) through IronWatch" })
  async open(@Param('assetId') assetId: string, @OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @Req() req: Request) {
    const { ticket, sessionId, expiresAt } = await this.consoles.open(assetId, orgId, user.sub, req.ip);
    // The host from configuration (APP_URL), not from the request's headers (IW-AUD-052)
    const app = new URL(publicOrigin(req));
    const base = this.consoles.consoleBaseUrl(app.host, app.protocol.replace(':', ''));
    return { url: `${base}/__ironwatch/start?ticket=${encodeURIComponent(ticket)}`, sessionId, expiresAt };
  }

  @Delete('sessions/:sessionId')
  @Roles(OrgRole.MEMBER)
  close(@Param('sessionId') sessionId: string, @OrganizationId() orgId: string, @CurrentUser() user: JwtPayload) {
    return this.consoles.closeForUser(sessionId, orgId, user.sub);
  }
}
