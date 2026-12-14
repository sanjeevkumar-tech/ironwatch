import { Body, Controller, Delete, Get, NotFoundException, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { KvmService, type KvmSession } from './kvm.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { AuditBmc } from '../../common/interceptors/bmc-audit.interceptor';
import { RequireAssetAction } from '../../common/access/asset-action.guard';
import { IsInt, IsOptional } from 'class-validator';

/** Never send the stored VNC password of a shared console back to a browser. */
const withoutSecrets = ({ vncPassword: _vnc, ...rest }: KvmSession) => rest;

/**
 * What anyone but the opener may see of a session: never its bearer token (whoever holds it can attach
 * to the console), the VNC password or the BMC address.
 */
export const publicView = ({ vncPassword: _vnc, token: _token, host: _host, port: _port, ...rest }: KvmSession) => rest;

/** The person who opened a console, or an owner / admin of its organization (or a super admin). */
export function maySeeSession(session: KvmSession, user: JwtPayload): boolean {
  if (session.orgId !== user.orgId && !user.isSuperAdmin) return false;
  return session.userId === user.sub || user.isSuperAdmin || user.orgRole === OrgRole.ADMIN || user.orgRole === OrgRole.OWNER;
}

class KvmSessionDto {
  @IsOptional() @IsInt() port?: number;
}

@ApiTags('KVM')
@ApiBearerAuth('JWT-auth')
@Controller('kvm')
export class KvmController {
  constructor(private readonly kvmService: KvmService) {}

  @Get('sessions')
  @ApiOperation({ summary: 'Active KVM sessions: your own, or all of the organization for owners and admins' })
  async getSessions(@OrganizationId() orgId: string, @CurrentUser() user: JwtPayload) {
    const list = await this.kvmService.getSessions(orgId);
    return list.filter((s) => maySeeSession(s, user)).map(publicView);
  }

  @AuditBmc({ action: 'KVM_SESSION_OPEN', assetParam: 'assetId', bodyFields: ['port'] })
  @RequireAssetAction('kvm', 'assetId')
  @Post('assets/:assetId/session')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Create a new KVM session for an asset' })
  async createSession(
    @Param('assetId') assetId: string,
    @OrganizationId() orgId: string,
    @CurrentUser() user: JwtPayload,
    @Body() body: KvmSessionDto = {},
  ) {
    const session = await this.kvmService.createSession(assetId, orgId, user.sub, { port: body?.port ? Number(body.port) : undefined });
    return { ...withoutSecrets(session), wsPath: `/kvm/ws?sessionId=${session.id}&token=${session.token}` };
  }

  @RequireAssetAction('kvm', 'assetId')
  @Get('assets/:assetId/vnc')
  @ApiOperation({ summary: 'Does this BMC offer VNC, or only its own web console?' })
  vncCheck(@Param('assetId') assetId: string, @OrganizationId() orgId: string) {
    return this.kvmService.vncCheck(assetId, orgId);
  }

  @Get('sessions/:sessionId')
  @ApiOperation({ summary: 'Get KVM session details' })
  getSession(@Param('sessionId') sessionId: string, @CurrentUser() user: JwtPayload) {
    return publicView(this.visibleSession(sessionId, user));
  }

  @AuditBmc({ action: 'KVM_SESSION_CLOSE', resource: 'kvm-session', idParam: 'sessionId' })
  @Delete('sessions/:sessionId')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Terminate a KVM session' })
  terminateSession(@Param('sessionId') sessionId: string, @CurrentUser() user: JwtPayload) {
    this.visibleSession(sessionId, user);
    return this.kvmService.terminateSession(sessionId);
  }

  /** The session, or 404 when it belongs to another organization or to someone else (its existence is not revealed). */
  private visibleSession(sessionId: string, user: JwtPayload): KvmSession {
    let session: KvmSession;
    try {
      session = this.kvmService.getSession(sessionId);
    } catch {
      throw new NotFoundException('Session not found');
    }
    if (!maySeeSession(session, user)) throw new NotFoundException('Session not found');
    return session;
  }
}
