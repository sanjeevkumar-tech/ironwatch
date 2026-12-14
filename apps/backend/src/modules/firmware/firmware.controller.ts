import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { FirmwareService } from './firmware.service';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { RequireAssetAction } from '../../common/access/asset-action.guard';

class FirmwareQueryDto extends PaginationDto {
  @ApiPropertyOptional() @IsOptional() @IsString() status?: string;
}

class FirmwareUploadDto {
  @IsOptional() @IsString() @MaxLength(40) component?: string;
  @IsOptional() @IsString() @MaxLength(100) targetVersion?: string;
}

@ApiTags('Firmware')
@ApiBearerAuth('JWT-auth')
@Controller('firmware')
export class FirmwareController {
  constructor(private readonly firmwareService: FirmwareService) {}

  @Get()
  @ApiOperation({ summary: 'List all firmware updates for the organization' })
  listOrgUpdates(
    @OrganizationId() orgId: string,
    @Query() query: FirmwareQueryDto,
  ) {
    return this.firmwareService.listOrgUpdates(orgId, query, query.status);
  }

  @Get('assets')
  @ApiOperation({ summary: 'List assets with their current firmware versions' })
  async listFirmwareAssets(@OrganizationId() orgId: string) {
    const assets = await this.firmwareService['prisma'].asset.findMany({
      // Only the servers in the user's scope (IW-AUD-065)
      where: { AND: [{ organizationId: orgId }, await this.firmwareService.assetScope()] },
      select: { id: true, hostname: true, ipAddress: true, vendor: true, model: true, firmwareVersion: true, biosVersion: true },
      orderBy: { hostname: 'asc' },
    });
    return {
      items: assets.map((a) => ({
        assetId: a.id,
        hostname: a.hostname ?? a.id,
        ipAddress: a.ipAddress ?? '—',
        vendor: a.vendor ?? '—',
        model: a.model ?? '—',
        bios: a.biosVersion,
        bmc: a.firmwareVersion,
        hasUpdates: false,
      })),
    };
  }

  @RequireAssetAction('view', 'assetId')
  @Get('assets/:assetId')
  @ApiOperation({ summary: 'List firmware updates for an asset' })
  getUpdates(
    @Param('assetId') assetId: string,
    @OrganizationId() orgId: string,
    @Query() pagination: PaginationDto,
  ) {
    return this.firmwareService.getUpdates(assetId, orgId, pagination);
  }

  @RequireAssetAction('manage', 'assetId')
  @Post('assets/:assetId/upload')
  @Roles(OrgRole.ADMIN)
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload firmware file for an asset' })
  uploadFirmware(
    @Param('assetId') assetId: string,
    @OrganizationId() orgId: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Body() body: FirmwareUploadDto,
  ) {
    return this.firmwareService.uploadFirmware(assetId, orgId, file, user.sub, {
      component: body?.component,
      targetVersion: body?.targetVersion,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a specific firmware update record' })
  getUpdate(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.firmwareService.getUpdate(id, orgId);
  }

  @Patch(':id/schedule')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Schedule a firmware update' })
  scheduleUpdate(
    @Param('id') id: string,
    @OrganizationId() orgId: string,
    @Body('scheduledAt') scheduledAt: string,
  ) {
    return this.firmwareService.scheduleUpdate(id, orgId, new Date(scheduledAt));
  }

  @Post(':id/start')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Start a firmware update immediately' })
  startUpdate(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.firmwareService.startUpdate(id, orgId);
  }

  @Delete(':id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Cancel a pending or in-progress firmware update' })
  cancelUpdate(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.firmwareService.cancelUpdate(id, orgId);
  }

  @Post(':id/rollback')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Rollback to previous firmware version' })
  rollback(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.firmwareService.rollback(id, orgId);
  }
}
