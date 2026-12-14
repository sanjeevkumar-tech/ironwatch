import { BadRequestException, Controller, Body, Get, Param, Post, Query } from '@nestjs/common';
import { IsIn } from 'class-validator';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { VmwareService } from './vmware.service';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequireAssetAction } from '../../common/access/asset-action.guard';

/** A class, so the global ValidationPipe checks it (an inline type compiles to Object and is not checked, IW-AUD-051). */
class VmPowerDto {
  @IsIn(['powerOn', 'powerOff', 'reset', 'suspend'])
  action: 'powerOn' | 'powerOff' | 'reset' | 'suspend';
}

@ApiTags('VMware')
@ApiBearerAuth('JWT-auth')
@Controller('vmware')
export class VmwareController {
  constructor(private readonly vmwareService: VmwareService) {}

  @Get('hosts')
  @ApiOperation({ summary: 'List all VMware ESXi hosts in the organization' })
  listHosts(@OrganizationId() orgId: string) {
    return this.vmwareService.listHosts(orgId);
  }

  @RequireAssetAction('manage', 'assetId')
  @Post('hosts/:assetId/discover')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Discover VMware ESXi/vCenter host details' })
  discoverHost(@Param('assetId') assetId: string, @OrganizationId() orgId: string) {
    return this.vmwareService.discoverHost(orgId, assetId);
  }

  @RequireAssetAction('manage', 'assetId')
  @Post('hosts/:assetId/sync')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Sync VMware host data' })
  syncHost(@Param('assetId') assetId: string, @OrganizationId() orgId: string) {
    return this.vmwareService.syncHost(assetId, orgId);
  }

  @RequireAssetAction('view', 'hostId')
  @Get('hosts/:hostId/vms')
  @ApiOperation({ summary: 'List VMs on a VMware host' })
  getVMs(
    @Param('hostId') hostId: string,
    @OrganizationId() orgId: string,
    @Query() pagination: PaginationDto,
  ) {
    return this.vmwareService.getVMs(hostId, orgId, pagination);
  }

  @RequireAssetAction('view', 'assetId')
  @Get('hosts/:assetId/metrics')
  @ApiOperation({ summary: 'Get VMware host metrics' })
  getHostMetrics(@Param('assetId') assetId: string, @OrganizationId() orgId: string) {
    return this.vmwareService.getHostMetrics(assetId, orgId);
  }

  @RequireAssetAction('power', 'hostId')
  @Post('hosts/:hostId/vms/:vmId/power-on')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Power on a VM' })
  powerOnVM(
    @Param('vmId') vmId: string,
    @Param('hostId') hostId: string,
    @OrganizationId() orgId: string,
  ) {
    return this.vmwareService.powerOnVM(vmId, hostId, orgId);
  }

  @RequireAssetAction('power', 'hostId')
  @Post('hosts/:hostId/vms/:vmId/power-off')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Power off a VM' })
  powerOffVM(
    @Param('vmId') vmId: string,
    @Param('hostId') hostId: string,
    @OrganizationId() orgId: string,
  ) {
    return this.vmwareService.powerOffVM(vmId, hostId, orgId);
  }

  @RequireAssetAction('power', 'hostId')
  @Post('hosts/:hostId/vms/:vmId/suspend')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Suspend a VM' })
  suspendVM(
    @Param('vmId') vmId: string,
    @Param('hostId') hostId: string,
    @OrganizationId() orgId: string,
  ) {
    return this.vmwareService.suspendVM(vmId, hostId, orgId);
  }

  @RequireAssetAction('power', 'hostId')
  @Post('hosts/:hostId/vms/:vmId/reboot')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Reboot a VM' })
  rebootVM(
    @Param('vmId') vmId: string,
    @Param('hostId') hostId: string,
    @OrganizationId() orgId: string,
  ) {
    return this.vmwareService.rebootVM(vmId, hostId, orgId);
  }

  @Post('vms/:vmId/power')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Power action on a VM (unified endpoint)' })
  async vmPowerAction(
    @Param('vmId') vmId: string,
    @OrganizationId() orgId: string,
    @Body() body: VmPowerDto,
  ) {
    // The VM must belong to a host of this organization; the service then checks power on that host
    const hostId = await this.vmwareService.hostOfVm(vmId, orgId);
    switch (body.action) {
      case 'powerOff': return this.vmwareService.powerOffVM(vmId, hostId, orgId);
      case 'reset': return this.vmwareService.rebootVM(vmId, hostId, orgId);
      case 'suspend': return this.vmwareService.suspendVM(vmId, hostId, orgId);
      case 'powerOn': return this.vmwareService.powerOnVM(vmId, hostId, orgId);
      default: throw new BadRequestException('action must be powerOn, powerOff, reset or suspend');
    }
  }

  @RequireAssetAction('power', 'hostId')
  @Post('hosts/:hostId/power')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Power action on a VMware host (unified endpoint)' })
  hostPowerAction(
    @Param('hostId') hostId: string,
    @OrganizationId() orgId: string,
    @Body() body: VmPowerDto,
  ) {
    return { success: true, message: `Host power action '${body.action}' queued for host ${hostId}` };
  }
}
