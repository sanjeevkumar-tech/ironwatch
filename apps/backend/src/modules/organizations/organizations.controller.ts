import { Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { OrganizationsService } from './organizations.service';
import { CreateOrganizationDto, InviteMemberDto, UpdateMemberRoleDto, UpdateOrganizationDto } from './dto/organization.dto';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { Audited } from '../../common/interceptors/bmc-audit.interceptor';

/** Super admins only (listing every organization, creating new ones). */
function superAdmin(user: JwtPayload) {
  if (!user?.isSuperAdmin) throw new ForbiddenException('Only a super administrator can do this');
}

/**
 * The organization in the URL must be the caller's current organization (whose role the guard checked);
 * otherwise an admin of one organization could manage another. Super admins may act on any.
 */
function ownOrg(id: string, user: JwtPayload) {
  if (!user?.isSuperAdmin && id !== user?.orgId) throw new NotFoundException('Organization not found');
}

@ApiTags('Organizations')
@ApiBearerAuth('JWT-auth')
@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly organizationsService: OrganizationsService) {}

  @Get()
  @ApiOperation({ summary: 'List organizations (super admin)' })
  findAll(@Query() pagination: PaginationDto, @CurrentUser() user: JwtPayload) {
    superAdmin(user);
    return this.organizationsService.findAll(pagination);
  }

  @Post()
  @ApiOperation({ summary: 'Create organization' })
  @Audited({ action: 'ORG_CREATE', resource: 'organization', bodyFields: ['name', 'slug'] })
  create(@Body() dto: CreateOrganizationDto, @CurrentUser() user: JwtPayload) {
    superAdmin(user);
    return this.organizationsService.create(dto, user.sub);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get organization by ID' })
  findOne(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.findOne(id);
  }

  @Patch(':id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Update organization' })
  @Audited({ action: 'ORG_SETTINGS_UPDATE', resource: 'organization', idParam: 'id', orgParam: 'id', fieldNames: true })
  update(@Param('id') id: string, @Body() dto: UpdateOrganizationDto, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.update(id, dto);
  }

  @Delete(':id')
  @Roles(OrgRole.OWNER)
  @ApiOperation({ summary: 'Delete organization' })
  @Audited({ action: 'ORG_DELETE', resource: 'organization', idParam: 'id', orgParam: 'id' })
  remove(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.remove(id);
  }

  @Get(':id/members')
  @ApiOperation({ summary: 'Get organization members' })
  getMembers(@Param('id') id: string, @Query() pagination: PaginationDto, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.getMembers(id, pagination);
  }

  @Post(':id/members')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Invite member to organization' })
  @Audited({ action: 'MEMBER_INVITE', resource: 'organization-member', orgParam: 'id', bodyFields: ['email', 'userId', 'role'] })
  inviteMember(@Param('id') id: string, @Body() dto: InviteMemberDto, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.inviteMember(id, dto, user);
  }

  @Post(':id/members/:userId/invite-link')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'New invitation link for a member who has not set a password yet' })
  @Audited({ action: 'MEMBER_INVITE_LINK', resource: 'user', idParam: 'userId', orgParam: 'id' })
  renewInvite(@Param('id') id: string, @Param('userId') userId: string, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.renewInvite(id, userId, user);
  }

  @Post(':id/members/:userId/reset-link')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'One-time link with which a member who lost their password chooses a new one' })
  @Audited({ action: 'MEMBER_RESET_LINK', resource: 'user', idParam: 'userId', orgParam: 'id' })
  resetLink(@Param('id') id: string, @Param('userId') userId: string, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.resetLink(id, userId, user);
  }

  @Delete(':id/members/:userId')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Remove member from organization' })
  @Audited({ action: 'MEMBER_REMOVE', resource: 'user', idParam: 'userId', orgParam: 'id', resultFields: ['previousRole'] })
  removeMember(@Param('id') id: string, @Param('userId') userId: string, @CurrentUser() user: JwtPayload) {
    ownOrg(id, user);
    return this.organizationsService.removeMember(id, userId, user);
  }

  @Patch(':id/members/:userId/role')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Update member role' })
  @Audited({ action: 'MEMBER_ROLE_CHANGE', resource: 'user', idParam: 'userId', orgParam: 'id', bodyFields: ['role'], resultFields: ['previousRole'] })
  updateMemberRole(
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() body: UpdateMemberRoleDto,
    @CurrentUser() user: JwtPayload,
  ) {
    ownOrg(id, user);
    return this.organizationsService.updateMemberRole(id, userId, body.role, user);
  }
}
