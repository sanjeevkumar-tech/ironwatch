import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';

import { AssetsService } from './assets.service';
import { CredentialsService, CreateCredentialDto } from './credentials.service';
import { CreateAssetDto, UpdateAssetDto, AssetFilterDto } from './dto/asset.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { RequireAssetAction } from '../../common/access/asset-action.guard';
import { Audited } from '../../common/interceptors/bmc-audit.interceptor';

@ApiTags('Assets')
@ApiBearerAuth('JWT-auth')
@Controller('assets')
export class AssetsController {
  constructor(
    private readonly assetsService: AssetsService,
    private readonly credentialsService: CredentialsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List all assets for the organization' })
  findAll(
    @OrganizationId() orgId: string,
    @Query() query: AssetFilterDto,
  ) {
    return this.assetsService.findAll(orgId, query, query);
  }

  @Get('stats')
  @ApiOperation({ summary: 'Get asset statistics' })
  getStats(@OrganizationId() orgId: string) {
    return this.assetsService.getStats(orgId);
  }

  @Get('recent')
  @ApiOperation({ summary: 'Get recently added assets' })
  getRecent(@OrganizationId() orgId: string, @Query('limit') limit?: number) {
    return this.assetsService.getRecentlyAdded(orgId, limit);
  }

  @Get('activity')
  @ApiOperation({ summary: 'Get recent asset activity from audit log' })
  getActivity(@OrganizationId() orgId: string, @Query('limit') limit?: number) {
    return this.assetsService.getActivity(orgId, limit);
  }

  @Post()
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Create a new asset' })
  create(
    @OrganizationId() orgId: string,
    @Body() dto: CreateAssetDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.assetsService.create(orgId, dto, user.sub);
  }

  @RequireAssetAction('view', 'id')
  @Get(':id')
  @ApiOperation({ summary: 'Get asset details' })
  findOne(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.assetsService.findOne(id, orgId);
  }

  @RequireAssetAction('manage', 'id')
  @Patch(':id')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Update asset' })
  update(
    @Param('id') id: string,
    @OrganizationId() orgId: string,
    @Body() dto: UpdateAssetDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.assetsService.update(id, orgId, dto, user.sub);
  }

  @RequireAssetAction('manage', 'id')
  @Delete(':id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Delete asset' })
  remove(
    @Param('id') id: string,
    @OrganizationId() orgId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.assetsService.remove(id, orgId, user.sub);
  }

  // Credentials
  @RequireAssetAction('manage', 'id')
  @Get(':id/credentials')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'List asset credentials (masked)' })
  getCredentials(@Param('id') assetId: string, @OrganizationId() orgId: string) {
    // First verify asset belongs to org
    return this.assetsService.findOne(assetId, orgId).then(() =>
      this.assetsService['prisma'].assetCredential.findMany({
        where: { assetId },
        select: {
          id: true,
          type: true,
          username: true,
          port: true,
          isDefault: true,
          authProtocol: true,
          privProtocol: true,
          createdAt: true,
        },
      }),
    );
  }

  @RequireAssetAction('manage', 'id')
  @Post(':id/credentials')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Add credential to asset' })
  @Audited({ action: 'CREDENTIAL_ADD', assetParam: 'id', bodyFields: ['type', 'username', 'port'], fieldNames: true })
  addCredential(
    @Param('id') assetId: string,
    @OrganizationId() orgId: string,
    @Body() dto: CreateCredentialDto,
  ) {
    return this.assetsService.findOne(assetId, orgId).then(() =>
      this.credentialsService.create(assetId, dto),
    );
  }

  @RequireAssetAction('manage', 'id')
  @Delete(':id/credentials/:credId')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Remove credential from asset' })
  @Audited({ action: 'CREDENTIAL_REMOVE', assetParam: 'id' })
  removeCredential(
    @Param('id') assetId: string,
    @Param('credId') credId: string,
    @OrganizationId() orgId: string,
  ) {
    return this.assetsService.findOne(assetId, orgId).then(() =>
      this.credentialsService.delete(credId, assetId),
    );
  }
}
