import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { AuditService } from './audit.service';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { OrgRole } from '@prisma/client';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

class AuditFilterDto extends PaginationDto {
  @ApiPropertyOptional() @IsOptional() @IsString() userId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() action?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() resource?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() resourceId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() startDate?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() endDate?: string;
}

@ApiTags('Audit')
@ApiBearerAuth('JWT-auth')
@Controller('audit')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  // Colleagues' e-mails, IP addresses and actions: administrators only (IW-AUD-061)
  @Get()
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Get audit logs for the organization (admins)' })
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query() query: AuditFilterDto,
  ) {
    return this.auditService.findAll(user.orgId!, query, {
      userId: query.userId,
      action: query.action,
      resource: query.resource,
      resourceId: query.resourceId,
      search: query.search,
      startDate: query.startDate ? new Date(query.startDate) : undefined,
      endDate: query.endDate ? new Date(query.endDate) : undefined,
    });
  }
}
