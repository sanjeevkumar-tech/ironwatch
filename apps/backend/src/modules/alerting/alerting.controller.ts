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
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { AlertingService } from './alerting.service';
import { AlertEngineService } from './alert-engine.service';
import type { CreateAlertRuleDto, UpdateAlertRuleDto, CreateChannelDto } from './alerting.service';
import { PaginationDto } from '../../common/dto/pagination.dto';

class AlertEventFilterDto extends PaginationDto {
  @ApiPropertyOptional() @IsOptional() @IsString() status?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() severity?: string;
}
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { Audited } from '../../common/interceptors/bmc-audit.interceptor';

class TelegramChatsDto {
  @IsOptional() @IsString() @MaxLength(200) botToken?: string;
}

@ApiTags('Alerting')
@ApiBearerAuth('JWT-auth')
@Controller('alerting')
export class AlertingController {
  constructor(
    private readonly alertingService: AlertingService,
    private readonly alertEngine: AlertEngineService,
  ) {}

  @Post('evaluate')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Evaluate all active alert rules for the organization now' })
  evaluate(@OrganizationId() orgId: string) {
    return this.alertEngine.evaluateOrg(orgId);
  }

  // ── Alert Rules ──────────────────────────────────────────────────────────

  @Get('rules')
  @ApiOperation({ summary: 'List alert rules for the organization' })
  getRules(@OrganizationId() orgId: string, @Query() pagination: PaginationDto) {
    return this.alertingService.getRules(orgId, pagination);
  }

  @Post('rules')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Create a new alert rule' })
  @Audited({ action: 'ALERT_RULE_CREATE', resource: 'alert-rule', bodyFields: ['name', 'metric', 'operator', 'condition', 'threshold', 'severity', 'enabled', 'assetId', 'channelIds'] })
  createRule(
    @OrganizationId() orgId: string,
    @Body() dto: CreateAlertRuleDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.alertingService.createRule(orgId, dto, user.sub);
  }

  @Get('rules/:id')
  @ApiOperation({ summary: 'Get a single alert rule' })
  getRule(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.alertingService.getRule(id, orgId);
  }

  @Patch('rules/:id')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Update an alert rule' })
  @Audited({ action: 'ALERT_RULE_UPDATE', resource: 'alert-rule', idParam: 'id', fieldNames: true })
  updateRule(
    @Param('id') id: string,
    @OrganizationId() orgId: string,
    @Body() dto: UpdateAlertRuleDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.alertingService.updateRule(id, orgId, dto, user);
  }

  @Delete('rules/:id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Delete an alert rule' })
  @Audited({ action: 'ALERT_RULE_DELETE', resource: 'alert-rule', idParam: 'id' })
  deleteRule(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.alertingService.deleteRule(id, orgId);
  }

  // ── Alert Events ─────────────────────────────────────────────────────────

  @Get('events')
  @ApiOperation({ summary: 'List alert events for the organization' })
  getEvents(
    @OrganizationId() orgId: string,
    @Query() query: AlertEventFilterDto,
  ) {
    return this.alertingService.getEvents(orgId, query, { status: query.status, severity: query.severity });
  }

  // Who acknowledged or resolved an alert is in the audit log (IW-AUD-048)
  @Audited({ action: 'ALERT_ACKNOWLEDGE', resource: 'alert-event', idParam: 'id' })
  @Post('events/:id/acknowledge')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Acknowledge an alert event' })
  acknowledgeEvent(@Param('id') id: string, @CurrentUser() user: JwtPayload, @OrganizationId() orgId: string) {
    return this.alertingService.acknowledgeEvent(id, user.sub, orgId);
  }

  @Audited({ action: 'ALERT_RESOLVE', resource: 'alert-event', idParam: 'id' })
  @Post('events/:id/resolve')
  @Roles(OrgRole.MEMBER)
  @ApiOperation({ summary: 'Resolve an alert event' })
  resolveEvent(@Param('id') id: string, @CurrentUser() user: JwtPayload, @OrganizationId() orgId: string) {
    return this.alertingService.resolveEvent(id, user.sub, orgId);
  }

  // ── Notification Channels ────────────────────────────────────────────────

  @Get('channels')
  @ApiOperation({ summary: 'List notification channels' })
  getChannels(@OrganizationId() orgId: string) {
    return this.alertingService.getChannels(orgId);
  }

  @Post('channels')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Create a notification channel' })
  @Audited({ action: 'ALERT_CHANNEL_CREATE', resource: 'alert-channel', bodyFields: ['name', 'type'], fieldNames: true })
  createChannel(
    @OrganizationId() orgId: string,
    @Body() dto: CreateChannelDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.alertingService.createChannel(orgId, dto, user.sub);
  }

  @Delete('channels/:id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Delete a notification channel' })
  @Audited({ action: 'ALERT_CHANNEL_DELETE', resource: 'alert-channel', idParam: 'id' })
  deleteChannel(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.alertingService.deleteChannel(id, orgId);
  }

  @Post('channels/:id/test')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Send a test notification via a channel' })
  testChannel(@Param('id') id: string, @OrganizationId() orgId: string) {
    return this.alertingService.testChannel(id, orgId);
  }

  @Get('channels/setup')
  @ApiOperation({ summary: 'What the server has set up for channels (e.g. whether email/SMTP works)' })
  channelSetup() {
    return this.alertingService.channelSetup();
  }

  @Post('telegram/chats')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'List chats that messaged a Telegram bot, to pick the chat id' })
  telegramChats(@Body() body: TelegramChatsDto) {
    return this.alertingService.findTelegramChats(body?.botToken ?? '');
  }
}
