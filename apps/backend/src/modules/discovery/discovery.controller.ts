import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { DiscoveryService } from './discovery.service';
import type { CreateDiscoveryJobDto } from './discovery.service';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

@ApiTags('Discovery')
@ApiBearerAuth('JWT-auth')
@Controller('discovery')
export class DiscoveryController {
  constructor(private readonly discoveryService: DiscoveryService) {}

  @Get()
  @ApiOperation({ summary: 'List all discovery jobs for the organization' })
  getJobs(
    @OrganizationId() orgId: string,
    @Query() pagination: PaginationDto,
  ) {
    return this.discoveryService.getJobs(orgId, pagination);
  }

  @Post()
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Create a new discovery job' })
  createJob(
    @OrganizationId() orgId: string,
    @Body() dto: CreateDiscoveryJobDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.discoveryService.createJob(orgId, dto, user.sub, undefined, user);
  }

  @Post('subnets/:id/scan')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Scan a managed IP block now, through the DC agent of its network' })
  scanSubnet(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.discoveryService.scanSubnetNow(id, orgId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get discovery job details' })
  getJob(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.discoveryService.getJob(id, orgId);
  }

  @Post(':id/run')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Start/trigger a discovery job' })
  runJob(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.discoveryService.runJob(id, orgId);
  }

  @Delete(':id')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Cancel a running discovery job' })
  cancelJob(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.discoveryService.cancelJob(id, orgId);
  }

  @Get(':id/results')
  @ApiOperation({ summary: 'Get discovery job results' })
  getResults(
    @Param('id') id: string,
    @OrganizationId() orgId: string,
    @Query() pagination: PaginationDto,
  ) {
    return this.discoveryService.getResults(id, orgId, pagination);
  }

  @Post(':id/remove-imports')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Delete the servers this scan imported that have no login or hardware data yet' })
  removeImports(@Param('id') id: string, @OrganizationId() orgId: string, @CurrentUser('sub') userId: string) {
    return this.discoveryService.removeImports(id, orgId, userId);
  }

  @Post('results/:resultId/import')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Import a discovered host as an asset' })
  importResult(@Param('resultId') resultId: string, @OrganizationId() orgId: string) {
    return this.discoveryService.importResult(resultId, orgId);
  }
}
