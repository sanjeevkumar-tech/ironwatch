import { Injectable, NotFoundException, Logger, BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  AlertCondition,
  AlertSeverity,
  AlertStatus,
  ChannelType,
  MetricType,
  OrgRole,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';
import { NotificationsService, SECRET_CONFIG_KEYS, stripSpaces } from '../notifications/notifications.service';
import { assertEgressUrl } from '../../common/utils/egress';

/** Config fields that are tokens or ids and can never contain spaces. */
const TOKEN_KEYS = ['botToken', 'accessToken', 'authToken', 'accountSid', 'phoneNumberId', 'chatId'];

/** Channel types that can actually deliver (PagerDuty, Teams and Opsgenie are not built yet). */
const SUPPORTED_CHANNELS: ChannelType[] = ['EMAIL', 'SLACK', 'WEBHOOK', 'TELEGRAM', 'WHATSAPP'];

/** Required config per type; each entry lists accepted names for one field. */
const REQUIRED_CONFIG: Partial<Record<ChannelType, string[][]>> = {
  EMAIL: [['to', 'email']],
  SLACK: [['webhookUrl']],
  WEBHOOK: [['url']],
  TELEGRAM: [['botToken'], ['chatId']],
  WHATSAPP: [['to']],
};

export type RuleOperator = 'gt' | 'lt' | 'gte' | 'lte' | 'eq' | 'ne';

export interface CreateAlertRuleDto {
  name: string;
  description?: string;
  metric?: string;
  operator?: RuleOperator;
  condition?: AlertCondition;
  threshold?: number;
  severity?: AlertSeverity;
  enabled?: boolean;
  assetId?: string;
  channels?: string[];
  channelIds?: string[];
  cooldownMinutes?: number;
  /** Minutes: a metric rule judges readings this recent; an OFFLINE rule fires once the server has not answered this long. */
  windowMinutes?: number;
}

export type UpdateAlertRuleDto = Partial<CreateAlertRuleDto>;

export interface CreateChannelDto {
  name: string;
  type: ChannelType;
  config: Record<string, unknown>;
  enabled?: boolean;
}

const OPERATOR_TO_CONDITION: Record<RuleOperator, AlertCondition> = {
  gt: 'GREATER_THAN',
  gte: 'GREATER_THAN_OR_EQUAL',
  lt: 'LESS_THAN',
  lte: 'LESS_THAN_OR_EQUAL',
  eq: 'EQUALS',
  ne: 'NOT_EQUALS',
};

const CONDITION_TO_OPERATOR: Partial<Record<AlertCondition, RuleOperator>> = {
  GREATER_THAN: 'gt',
  GREATER_THAN_OR_EQUAL: 'gte',
  LESS_THAN: 'lt',
  LESS_THAN_OR_EQUAL: 'lte',
  EQUALS: 'eq',
  NOT_EQUALS: 'ne',
};

const METRIC_ALIASES: Record<string, MetricType> = {
  CPU: 'CPU_USAGE',
  MEMORY: 'MEMORY_USAGE',
  MEM: 'MEMORY_USAGE',
  DISK: 'DISK_USAGE',
  TEMPERATURE: 'CPU_TEMP',
  TEMP: 'CPU_TEMP',
  POWER: 'POWER_USAGE',
  WATTS: 'SYSTEM_WATTS',
  FAN: 'FAN_SPEED',
  NETWORK: 'NETWORK_IN',
};

function toMetricType(metric?: string): MetricType | null {
  if (!metric) return null;
  const key = metric.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if ((Object.values(MetricType) as string[]).includes(key)) return key as MetricType;
  return METRIC_ALIASES[key] ?? null;
}

@Injectable()
export class AlertingService {
  private readonly logger = new Logger(AlertingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly access: AccessService,
  ) {}

  // ── Alert Rules ────────────────────────────────────────────────────────────

  private serializeRule(rule: {
    id: string;
    name: string;
    description: string | null;
    metricType: MetricType | null;
    condition: AlertCondition;
    threshold: number | null;
    severity: AlertSeverity;
    isActive: boolean;
    channelIds: string[];
    assetFilters: Prisma.JsonValue;
    cooldownMinutes: number;
    evaluationWindow: number;
    createdAt: Date;
    _count?: { events: number };
  }) {
    const filters = (rule.assetFilters ?? {}) as { metric?: string; assetId?: string };
    return {
      id: rule.id,
      name: rule.name,
      description: rule.description ?? undefined,
      enabled: rule.isActive,
      metric: rule.metricType ?? filters.metric ?? '',
      operator: CONDITION_TO_OPERATOR[rule.condition] ?? 'gt',
      condition: rule.condition,
      threshold: rule.threshold ?? 0,
      severity: rule.severity,
      channels: rule.channelIds,
      assetId: filters.assetId,
      cooldownMinutes: rule.cooldownMinutes,
      windowMinutes: rule.evaluationWindow,
      eventCount: rule._count?.events ?? 0,
      createdAt: rule.createdAt.toISOString(),
    };
  }

  private ruleDataFromDto(dto: UpdateAlertRuleDto): Prisma.AlertRuleUncheckedUpdateInput {
    const data: Prisma.AlertRuleUncheckedUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.threshold !== undefined) data.threshold = dto.threshold;
    if (dto.severity !== undefined) data.severity = dto.severity;
    if (dto.enabled !== undefined) data.isActive = dto.enabled;
    if (dto.cooldownMinutes !== undefined) data.cooldownMinutes = dto.cooldownMinutes;
    if (dto.windowMinutes !== undefined) {
      if (!Number.isInteger(dto.windowMinutes) || dto.windowMinutes < 1 || dto.windowMinutes > 1440) {
        throw new BadRequestException('windowMinutes must be a whole number of minutes between 1 and 1440');
      }
      data.evaluationWindow = dto.windowMinutes;
    }
    const channels = dto.channels ?? dto.channelIds;
    if (channels !== undefined) data.channelIds = channels;
    if (dto.condition) data.condition = dto.condition;
    else if (dto.operator) {
      const cond = OPERATOR_TO_CONDITION[dto.operator];
      if (!cond) throw new BadRequestException(`Unknown operator: ${dto.operator}`);
      data.condition = cond;
    }
    if (dto.metric !== undefined || dto.assetId !== undefined) {
      data.metricType = toMetricType(dto.metric);
      data.assetFilters = {
        ...(dto.metric !== undefined && { metric: dto.metric }),
        ...(dto.assetId !== undefined && { assetId: dto.assetId }),
      };
    }
    return data;
  }

  /**
   * A rule may only name this organization's channels and servers (IW-AUD-048): an id from another
   * organization would send its alerts nowhere, or tie the rule to a server that is not ours.
   */
  private async assertOwnTargets(orgId: string, dto: UpdateAlertRuleDto) {
    const channels = dto.channels ?? dto.channelIds;
    if (channels !== undefined) {
      if (!Array.isArray(channels) || channels.some((c) => typeof c !== 'string')) throw new BadRequestException('channels must be a list of channel ids');
      const unique = [...new Set(channels)];
      const found = unique.length ? await this.prisma.alertChannel.count({ where: { id: { in: unique }, organizationId: orgId } }) : 0;
      if (found !== unique.length) throw new BadRequestException('One of the channels does not exist in this organization');
    }
    if (dto.assetId) {
      const asset = await this.prisma.asset.findFirst({ where: { id: dto.assetId, organizationId: orgId }, select: { id: true } });
      if (!asset) throw new BadRequestException('The server does not exist in this organization');
    }
  }

  async createRule(orgId: string, dto: CreateAlertRuleDto, userId: string) {
    await this.assertOwnTargets(orgId, dto);
    const data = this.ruleDataFromDto(dto);
    if (!data.condition) throw new BadRequestException('operator or condition is required');

    const rule = await this.prisma.alertRule.create({
      data: {
        ...(data as Prisma.AlertRuleUncheckedCreateInput),
        name: dto.name,
        condition: data.condition as AlertCondition,
        organizationId: orgId,
        createdById: userId,
        isActive: dto.enabled ?? true,
        channelIds: dto.channels ?? dto.channelIds ?? [],
      },
      include: { _count: { select: { events: true } } },
    });
    return this.serializeRule(rule);
  }

  async getRules(orgId: string, pagination: PaginationDto) {
    const where = { organizationId: orgId };
    const [items, total] = await Promise.all([
      this.prisma.alertRule.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
        include: { _count: { select: { events: true } } },
      }),
      this.prisma.alertRule.count({ where }),
    ]);
    return paginate(items.map((r) => this.serializeRule(r)), total, pagination);
  }

  async getRule(id: string, orgId: string) {
    const rule = await this.prisma.alertRule.findFirst({
      where: { id, organizationId: orgId },
      include: {
        _count: { select: { events: true } },
        events: { orderBy: { createdAt: 'desc' }, take: 10 },
      },
    });
    if (!rule) throw new NotFoundException('Alert rule not found');
    return { ...this.serializeRule(rule), events: rule.events };
  }

  /**
   * Members change only the rules they made; switching off or retargeting someone else's rule (and so
   * silencing their alerts) is for owners and admins (IW-AUD-048).
   */
  async updateRule(id: string, orgId: string, dto: UpdateAlertRuleDto, actor?: { sub: string; isSuperAdmin?: boolean; orgRole?: OrgRole }) {
    await this.getRule(id, orgId);
    if (actor && !actor.isSuperAdmin && actor.orgRole !== OrgRole.OWNER && actor.orgRole !== OrgRole.ADMIN) {
      const own = await this.prisma.alertRule.findFirst({ where: { id, organizationId: orgId, createdById: actor.sub }, select: { id: true } });
      if (!own) throw new ForbiddenException('Only an owner or admin can change an alert rule someone else made');
    }
    await this.assertOwnTargets(orgId, dto);
    const rule = await this.prisma.alertRule.update({
      where: { id },
      data: this.ruleDataFromDto(dto),
      include: { _count: { select: { events: true } } },
    });
    return this.serializeRule(rule);
  }

  async deleteRule(id: string, orgId: string) {
    await this.getRule(id, orgId);
    await this.prisma.alertRule.delete({ where: { id } });
    return { message: 'Alert rule deleted' };
  }

  // ── Alert Events ───────────────────────────────────────────────────────────

  async getEvents(orgId: string, pagination: PaginationDto, filters?: { status?: string; severity?: string }) {
    const status = filters?.status?.toUpperCase();
    const severity = filters?.severity?.toUpperCase();
    const scope = await this.access.assetWhere();
    const where: Prisma.AlertEventWhereInput = {
      rule: { organizationId: orgId },
      ...(Object.keys(scope).length && { asset: scope }),
      ...(status && (Object.values(AlertStatus) as string[]).includes(status) && { status: status as AlertStatus }),
      ...(severity && (Object.values(AlertSeverity) as string[]).includes(severity) && { severity: severity as AlertSeverity }),
    };

    const [items, total] = await Promise.all([
      this.prisma.alertEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          rule: { select: { id: true, name: true, severity: true } },
          asset: { select: { id: true, hostname: true, ipAddress: true } },
        },
      }),
      this.prisma.alertEvent.count({ where }),
    ]);

    return paginate(
      items.map((e) => ({
        ...e,
        ruleName: e.rule?.name ?? '',
        assetHostname: e.asset?.hostname ?? e.asset?.ipAddress ?? '',
        acknowledgedBy: e.acknowledgedById ?? undefined,
      })),
      total,
      pagination,
    );
  }

  /** An alert of this organization that the user may see; anything else is "not found". */
  private async ownEvent(id: string, orgId: string) {
    const scope = await this.access.assetWhere();
    const event = await this.prisma.alertEvent.findFirst({
      where: { id, rule: { organizationId: orgId }, ...(Object.keys(scope).length && { asset: scope }) },
    });
    if (!event) throw new NotFoundException('Alert event not found');
    return event;
  }

  async acknowledgeEvent(id: string, userId: string, orgId: string) {
    await this.ownEvent(id, orgId);

    return this.prisma.alertEvent.update({
      where: { id },
      data: { status: 'ACKNOWLEDGED', acknowledgedById: userId, acknowledgedAt: new Date() },
    });
  }

  async resolveEvent(id: string, _userId: string, orgId: string) {
    await this.ownEvent(id, orgId);

    return this.prisma.alertEvent.update({
      where: { id },
      data: { status: 'RESOLVED', resolvedAt: new Date() },
    });
  }

  // ── Notification Channels ──────────────────────────────────────────────────

  private serializeChannel(c: {
    id: string;
    name: string;
    type: ChannelType;
    config: Prisma.JsonValue;
    isActive: boolean;
    createdAt: Date;
  }) {
    // Secrets never go back to the browser; it only learns that one is set
    const config = { ...((c.config ?? {}) as Record<string, unknown>) };
    for (const k of SECRET_CONFIG_KEYS) if (config[k]) config[k] = '••••••';
    return {
      id: c.id,
      name: c.name,
      type: c.type,
      config,
      enabled: c.isActive,
      createdAt: c.createdAt.toISOString(),
    };
  }

  async createChannel(orgId: string, dto: CreateChannelDto, userId: string) {
    if (!SUPPORTED_CHANNELS.includes(dto.type)) {
      throw new BadRequestException(`Unsupported channel type: ${dto.type}. Use ${SUPPORTED_CHANNELS.join(', ')}.`);
    }
    if (!dto.name?.trim()) throw new BadRequestException('Channel name is required');
    const config = Object.fromEntries(
      Object.entries(dto.config ?? {})
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => [k, typeof v !== 'string' ? v : TOKEN_KEYS.includes(k) ? stripSpaces(v) : v.trim()]),
    ) as Record<string, unknown>;
    const missing = (REQUIRED_CONFIG[dto.type] ?? [])
      .filter((keys) => !keys.some((k) => config[k]))
      .map((keys) => keys[0]);
    if (dto.type === 'WHATSAPP') {
      const twilio = config.provider === 'twilio';
      for (const k of twilio ? ['accountSid', 'authToken', 'from'] : ['phoneNumberId', 'accessToken']) if (!config[k]) missing.push(k);
    }
    if (missing.length) throw new BadRequestException(`Missing for ${dto.type}: ${missing.join(', ')}`);
    // Checked again on every send; refusing at save time tells the admin now (IW-AUD-022)
    if (dto.type === 'SLACK') await assertEgressUrl(config.webhookUrl, 'The Slack webhook URL');
    if (dto.type === 'WEBHOOK') await assertEgressUrl(config.url, 'The webhook URL');

    const channel = await this.prisma.alertChannel.create({
      data: {
        name: dto.name.trim(),
        type: dto.type,
        config: this.notificationsService.sealConfig(config) as Prisma.InputJsonValue,
        organizationId: orgId,
        createdById: userId,
        isActive: dto.enabled ?? true,
      },
    });
    return this.serializeChannel(channel);
  }

  async getChannels(orgId: string) {
    const channels = await this.prisma.alertChannel.findMany({
      where: { organizationId: orgId },
      orderBy: { name: 'asc' },
    });
    return { items: channels.map((c) => this.serializeChannel(c)), total: channels.length };
  }

  async deleteChannel(id: string, orgId: string) {
    const channel = await this.prisma.alertChannel.findFirst({ where: { id, organizationId: orgId } });
    if (!channel) throw new NotFoundException('Channel not found');
    await this.prisma.alertChannel.delete({ where: { id } });
    // Rules must not keep pointing at a channel that is gone
    const rules = await this.prisma.alertRule.findMany({ where: { organizationId: orgId, channelIds: { has: id } }, select: { id: true, channelIds: true } });
    for (const r of rules) await this.prisma.alertRule.update({ where: { id: r.id }, data: { channelIds: r.channelIds.filter((c) => c !== id) } });
    return { message: 'Channel deleted' };
  }

  channelSetup() {
    return { emailConfigured: this.notificationsService.emailConfigured, emailFrom: this.notificationsService.emailFrom };
  }

  findTelegramChats(botToken: string) {
    return this.notificationsService.findTelegramChats(botToken);
  }

  async testChannel(id: string, orgId: string) {
    const channel = await this.prisma.alertChannel.findFirst({
      where: { id, organizationId: orgId },
    });
    if (!channel) throw new NotFoundException('Channel not found');

    try {
      // Same path as a real alert, so a passing test means real alerts arrive too
      await this.notificationsService.sendAlert(
        { type: channel.type, config: (channel.config ?? {}) as Record<string, unknown> },
        {
          title: 'Test alert',
          message: `If you can read this, "${channel.name}" is ready to receive Webyne IronWatch alerts.`,
          severity: 'INFO',
          assetHostname: 'test-server',
          ruleName: 'Channel test',
          timestamp: new Date(),
        },
      );
      await this.prisma.alertChannel.update({ where: { id }, data: { testSentAt: new Date() } });
      return { success: true, message: `Test sent through ${channel.name}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Channel test failed for ${id}: ${msg}`);
      return { success: false, message: msg };
    }
  }
}
