import { Body, Controller, Get, Post, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { AssetType, CredentialType, OrgRole } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsDateString, IsEnum, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import type { Response } from 'express';
import { AssetImportService } from './asset-import.service';
import { MAX_IMPORT_ROWS } from './asset-import.util';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../../common/decorators/organization.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import type { JwtPayload } from '../../auth/interfaces/jwt-payload.interface';

const upload = FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

/** Optional login applied to every imported server (multipart form fields). */
class ImportCommitDto {
  @ApiPropertyOptional({ enum: ['REDFISH', 'IPMI'] }) @IsOptional() @IsIn(['REDFISH', 'IPMI']) credentialType?: CredentialType;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) credentialUsername?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) credentialPassword?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(65535) credentialPort?: number;
}

class BulkSetDto {
  @IsOptional() @IsString() @MaxLength(60) datacenter?: string;
  @IsOptional() @IsString() @MaxLength(40) rack?: string;
  @IsOptional() @IsEnum(AssetType) type?: AssetType;
  @IsOptional() @IsString() @MaxLength(100) vendor?: string;
  @IsOptional() @IsString() @MaxLength(150) model?: string;
  /** DC agent id, or "" for direct */
  @IsOptional() @IsString() agentId?: string;
  @IsOptional() @IsDateString() purchaseDate?: string;
  @IsOptional() @IsDateString() warrantyExpiry?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(60) heightU?: number;
}

class BulkUpdateDto {
  @IsArray() @ArrayMaxSize(MAX_IMPORT_ROWS) @IsString({ each: true }) ids: string[];
  @IsOptional() @ValidateNested() @Type(() => BulkSetDto) set?: BulkSetDto;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(32, { each: true })
  @Transform(({ value }) => (Array.isArray(value) ? value.map((t) => String(t).trim()).filter(Boolean) : value))
  addTags?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) removeTags?: string[];
}

@ApiTags('Assets')
@ApiBearerAuth('JWT-auth')
@Controller('asset-import')
export class AssetImportController {
  constructor(private readonly imports: AssetImportService) {}

  @Get('template')
  @ApiOperation({ summary: 'Excel template for importing servers' })
  async template(@OrganizationId() orgId: string, @Res() res: Response) {
    const buf = await this.imports.template(orgId);
    res
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .setHeader('Content-Disposition', 'attachment; filename="ironwatch-servers-template.xlsx"')
      .send(buf);
  }

  @Post('preview')
  @Roles(OrgRole.ADMIN)
  @UseInterceptors(upload)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Check an .xlsx/.csv file of servers without saving anything' })
  preview(@OrganizationId() orgId: string, @UploadedFile() file: Express.Multer.File) {
    return this.imports.preview(orgId, file);
  }

  @Post('commit')
  @Roles(OrgRole.ADMIN)
  @UseInterceptors(upload)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Import the valid rows of an .xlsx/.csv file (validated again on the server)' })
  commit(@OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @UploadedFile() file: Express.Multer.File, @Body() body: ImportCommitDto) {
    return this.imports.commit(orgId, user.sub, file, {
      type: body.credentialType,
      username: body.credentialUsername?.trim(),
      password: body.credentialPassword,
      port: body.credentialPort,
    });
  }

  @Post('bulk-update')
  // Same bar as editing one server: Members may not manage servers, so they may not change many at once (IW-AUD-037)
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Apply the same change to many servers' })
  bulkUpdate(@OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @Body() dto: BulkUpdateDto) {
    return this.imports.bulkUpdate(orgId, user.sub, dto);
  }
}
