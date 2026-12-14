import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { ProxmoxService } from './proxmox.service';
import type { AddClusterDto, VmAction } from './proxmox.service';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { IsIn, IsOptional } from 'class-validator';

class VmPowerDto {
  @IsOptional() @IsIn(['start', 'stop', 'shutdown', 'reboot', 'suspend', 'resume']) action?: VmAction;
}

@ApiTags('Proxmox')
@ApiBearerAuth('JWT-auth')
@Controller('proxmox')
export class ProxmoxController {
  constructor(private readonly proxmoxService: ProxmoxService) {}

  @Get('clusters')
  @ApiOperation({ summary: 'List all Proxmox clusters in the organization' })
  listClusters(@OrganizationId() orgId: string) {
    return this.proxmoxService.listClusters(orgId);
  }

  @Post('clusters')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Add a Proxmox cluster' })
  addCluster(
    @OrganizationId() orgId: string,
    @Body() dto: AddClusterDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.proxmoxService.addCluster(orgId, dto, user.sub);
  }

  @Delete('clusters/:clusterId')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Remove a Proxmox cluster and its node assets' })
  deleteCluster(@Param('clusterId') clusterId: string, @OrganizationId() orgId: string) {
    return this.proxmoxService.deleteCluster(clusterId, orgId);
  }

  @Post('clusters/:clusterId/sync')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Sync Proxmox cluster data' })
  syncCluster(@Param('clusterId') clusterId: string, @OrganizationId() orgId: string) {
    return this.proxmoxService.syncCluster(clusterId, orgId);
  }

  @Get('clusters/:clusterId/nodes')
  @ApiOperation({ summary: 'List nodes in a Proxmox cluster' })
  getNodes(
    @Param('clusterId') clusterId: string,
    @OrganizationId() orgId: string,
    @Query() pagination: PaginationDto,
  ) {
    return this.proxmoxService.getNodes(clusterId, orgId, pagination);
  }

  @Get('nodes/:nodeId/vms')
  @ApiOperation({ summary: 'List VMs and containers on a Proxmox node' })
  getVMs(
    @Param('nodeId') nodeId: string,
    @OrganizationId() orgId: string,
    @Query() pagination: PaginationDto,
  ) {
    return this.proxmoxService.getVMs(nodeId, orgId, pagination);
  }

  @Get('nodes/:nodeId/metrics')
  @ApiOperation({ summary: 'Get Proxmox node metrics' })
  getNodeMetrics(@Param('nodeId') nodeId: string, @OrganizationId() orgId: string) {
    return this.proxmoxService.getNodeMetrics(nodeId, orgId);
  }

  @Post('nodes/:nodeId/vms/:vmId/action')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Perform an action on a VM (start/stop/reboot/suspend/resume)' })
  vmAction(
    @Param('vmId') vmId: string,
    @Param('nodeId') nodeId: string,
    @OrganizationId() orgId: string,
    @Body('action') action: VmAction,
  ) {
    return this.proxmoxService.vmAction(vmId, nodeId, orgId, action);
  }

  @Post('vms/:vmId/power')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Power action on a Proxmox VM (unified endpoint)' })
  vmPowerAction(
    @Param('vmId') vmId: string,
    @OrganizationId() orgId: string,
    @Body() body: VmPowerDto,
  ) {
    return this.proxmoxService.vmActionById(vmId, orgId, body?.action ?? 'start');
  }
}
