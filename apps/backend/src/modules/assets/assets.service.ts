import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AssetStatus, AssetType, CredentialType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate, sortOf } from '../../common/dto/pagination.dto';

/** Columns a server list may be sorted by (IW-AUD-051). */
const ASSET_SORT_FIELDS = ['createdAt', 'updatedAt', 'hostname', 'ipAddress', 'ipmiAddress', 'status', 'vendor', 'model', 'serialNumber', 'datacenter', 'rack', 'assetType', 'lastSeenAt'] as const;
import { CreateAssetDto, UpdateAssetDto, AssetFilterDto } from './dto/asset.dto';
import { AuditService } from '../audit/audit.service';
import { bySerial } from '../../common/utils/serial-order';

/** Worst first: a chassis without its own address shows the first of these that one of its nodes has. */
const CHASSIS_SEVERITY: AssetStatus[] = ['CRITICAL', 'OFFLINE', 'DEGRADED', 'MAINTENANCE', 'ONLINE'];
import { AccessService } from '../../common/access/access.service';
import { agentForAddress, isPrivateAddress } from '../../common/utils/network-policy';
import { bmcHostOf, impliedAddresses } from '../../common/utils/bmc-host';

/** Date-only strings (2024-03-15) from the API become Dates; null clears the field. */
function withDates<T extends { purchaseDate?: string | null; warrantyExpiry?: string | null }>(dto: T) {
  const toDate = (v: string | null | undefined) => (v === undefined ? undefined : v === null ? null : new Date(v));
  return { ...dto, purchaseDate: toDate(dto.purchaseDate), warrantyExpiry: toDate(dto.warrantyExpiry) };
}

/** Asset types in each group of the Devices menu. */
const CATEGORY_TYPES: Record<string, AssetType[]> = {
  servers: ['SERVER', 'BMC', 'OPENBMC', 'IDRAC', 'ILO', 'VMWARE_HOST', 'PROXMOX_NODE', 'UNKNOWN'],
  blades: ['BLADE_CHASSIS'],
  network: ['SWITCH'],
  power: ['PDU', 'UPS'],
  storage: ['STORAGE'],
};

@Injectable()
export class AssetsService {
  constructor(
    private prisma: PrismaService,
    private auditService: AuditService,
    private access: AccessService,
  ) {}

  async findAll(orgId: string, pagination: PaginationDto, filters?: AssetFilterDto) {
    const search = pagination.search;

    // hasIpmi and search both need OR groups, so each goes in its own AND clause
    const bmcCapable: Prisma.AssetWhereInput = {
      OR: [
        { AND: [{ ipmiAddress: { not: null } }, { ipmiAddress: { not: '' } }] },
        { credentials: { some: { type: { in: [CredentialType.IPMI, CredentialType.REDFISH] } } } },
      ],
    };

    const where: Prisma.AssetWhereInput = {
      organizationId: orgId,
      ...(filters?.type && { assetType: filters.type }),
      ...(filters?.category && { assetType: { in: CATEGORY_TYPES[filters.category] } }),
      ...(filters?.parentId && { parentId: filters.parentId }),
      ...(filters?.status && { status: filters.status }),
      ...(filters?.datacenter && { datacenter: filters.datacenter }),
      ...(filters?.vendor && { vendor: { contains: filters.vendor, mode: 'insensitive' as const } }),
      ...(filters?.hasIpmi && { AND: [bmcCapable] }),
      ...(search && {
        OR: [
          { hostname: { contains: search, mode: 'insensitive' as const } },
          { ipAddress: { contains: search } },
          { serialNumber: { contains: search, mode: 'insensitive' as const } },
          { vendor: { contains: search, mode: 'insensitive' as const } },
          { model: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
    };

    // Only the servers this user may see (customers, staff with access policies)
    const scope = await this.access.assetWhere();
    const scoped: Prisma.AssetWhereInput = Object.keys(scope).length ? { AND: [where, scope] } : where;

    const include = {
      agent: { select: { id: true, name: true, location: true } },
      _count: {
        select: { metrics: true, eventLogs: true, alertEvents: true },
      },
    } satisfies Prisma.AssetInclude;

    // Without a chosen column, or sorted by IP: in address order (10.12.13.9 before .10), which the
    // database cannot do on text columns. Only ids and addresses are read for all rows, then one page.
    const sortBy = pagination.sortBy && (ASSET_SORT_FIELDS as readonly string[]).includes(pagination.sortBy) ? pagination.sortBy : undefined;
    if (!sortBy || sortBy === 'ipAddress' || sortBy === 'ipmiAddress') {
      const keys = await this.prisma.asset.findMany({ where: scoped, select: { id: true, hostname: true, ipAddress: true, ipmiAddress: true } });
      const ordered = sortBy === 'ipmiAddress' ? bySerial(keys.map((k) => ({ ...k, ipAddress: k.ipmiAddress }))) : bySerial(keys);
      if (sortBy && pagination.sortOrder === 'desc') ordered.reverse();
      const skip = pagination.skip ?? 0;
      const ids = ordered.slice(skip, skip + (pagination.limit || 20)).map((k) => k.id);
      const rows = await this.prisma.asset.findMany({ where: { id: { in: ids } }, include });
      const byId = new Map(rows.map((r) => [r.id, r]));
      const page = ids.map((id) => byId.get(id)).filter((r): r is (typeof rows)[number] => !!r);
      return paginate(await this.withChassisStatus(page), keys.length, pagination);
    }

    const [items, total] = await Promise.all([
      this.prisma.asset.findMany({
        where: scoped,
        include,
        orderBy: sortOf(pagination, ASSET_SORT_FIELDS),
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.asset.count({ where: scoped }),
    ]);

    return paginate(await this.withChassisStatus(items), total, pagination);
  }

  /**
   * A chassis with no management address of its own is never polled, so it would stay UNKNOWN: it shows
   * the worst status among its nodes instead, as in the rack views.
   */
  private async withChassisStatus<T extends { id: string; assetType: string; status: AssetStatus; ipAddress: string | null; ipmiAddress: string | null }>(rows: T[]): Promise<T[]> {
    const silent = rows.filter((r) => r.assetType === 'BLADE_CHASSIS' && !r.ipAddress?.trim() && !r.ipmiAddress?.trim());
    if (!silent.length) return rows;
    const kids = await this.prisma.asset.findMany({ where: { parentId: { in: silent.map((r) => r.id) } }, select: { parentId: true, status: true } });
    return rows.map((r) => {
      if (!silent.includes(r)) return r;
      const status = CHASSIS_SEVERITY.find((s) => kids.some((k) => k.parentId === r.id && k.status === s));
      return status ? { ...r, status } : r;
    });
  }

  async findOne(id: string, orgId: string) {
    const asset = await this.prisma.asset.findFirst({
      where: { id, organizationId: orgId },
      include: {
        credentials: {
          select: {
            id: true,
            type: true,
            username: true,
            port: true,
            isDefault: true,
            createdAt: true,
          },
        },
        agent: { select: { id: true, name: true, location: true } },
        parent: { select: { id: true, hostname: true } },
        children: { select: { id: true, hostname: true, status: true, slot: true, vendor: true, model: true }, orderBy: { slot: 'asc' } },
        service: { select: { id: true, number: true, status: true } },
        ipmiData: true,
        redfishData: true,
        vmwareHostData: true,
        proxmoxNodeData: true,
        projects: {
          include: {
            project: { select: { id: true, name: true, color: true } },
          },
        },
        _count: {
          select: {
            metrics: true,
            eventLogs: true,
            alertEvents: true,
            firmwareUpdates: true,
          },
        },
      },
    });

    if (!asset) throw new NotFoundException('Asset not found');
    await this.access.assertVisible(asset);
    return asset;
  }

  /** '' means "reach directly"; any other id must be a DC agent of this organization. */
  private async resolveAgentId(orgId: string, agentId: string | null | undefined): Promise<string | null | undefined> {
    if (agentId === undefined) return undefined;
    if (!agentId) return null;
    const agent = await this.prisma.agent.findFirst({ where: { id: agentId, organizationId: orgId }, select: { id: true } });
    if (!agent) throw new BadRequestException('DC agent not found');
    return agent.id;
  }

  /** The DC agent whose network holds a private BMC address, for a device whose "Reached via" was left to IronWatch. */
  private async agentFor(orgId: string, host: string | undefined): Promise<string | undefined> {
    if (!host || !isPrivateAddress(host)) return undefined;
    const agents = await this.prisma.agent.findMany({ where: { organizationId: orgId }, select: { id: true, allowedNetworks: true } });
    return agentForAddress(agents, host)?.id;
  }

  async create(orgId: string, dto: CreateAssetDto, userId: string) {
    await this.access.assertUnrestricted();
    const { type, agentId, ...given } = dto;
    // A device named by its IP ("10.12.14.153") is reached at that IP
    const rest = impliedAddresses(given);
    const resolvedAgentId = agentId === undefined ? await this.agentFor(orgId, bmcHostOf(rest)) : await this.resolveAgentId(orgId, agentId);
    const asset = await this.prisma.asset.create({
      data: {
        ...withDates(rest),
        ...(resolvedAgentId && { agentId: resolvedAgentId }),
        assetType: type,
        organizationId: orgId,
        discoveredAt: new Date(),
      },
    });

    void this.auditService.log({
      userId,
      orgId,
      action: 'CREATE',
      resource: 'asset',
      resourceId: asset.id,
      newValue: { hostname: asset.hostname, ipAddress: asset.ipAddress, assetType: asset.assetType },
    });

    return asset;
  }

  async update(id: string, orgId: string, dto: UpdateAssetDto, userId: string) {
    const existing = await this.findOne(id, orgId);
    const { type, agentId, customerId, parentId, slot, ...rest } = dto;
    if (parentId) {
      const chassis = await this.prisma.asset.findFirst({ where: { id: parentId, organizationId: orgId }, select: { id: true, assetType: true } });
      if (!chassis || chassis.assetType !== 'BLADE_CHASSIS') throw new BadRequestException('Pick a blade chassis of this organization');
      if (parentId === id) throw new BadRequestException('A chassis cannot sit in itself');
    }
    // An address given to a device that had no agent: reach it through the DC agent of that network
    const address = rest.ipmiAddress?.trim() || rest.ipAddress?.trim();
    const resolvedAgentId = agentId === undefined && address && !existing.agentId ? await this.agentFor(orgId, address) : await this.resolveAgentId(orgId, agentId);
    // A customer of this organization only
    if (customerId) {
      const c = await this.prisma.customer.findFirst({ where: { id: customerId, organizationId: orgId }, select: { id: true } });
      if (!c) throw new BadRequestException('Customer not found');
    }

    const asset = await this.prisma.asset.update({
      where: { id },
      data: {
        ...withDates(rest),
        ...(type && { assetType: type }),
        ...(resolvedAgentId !== undefined && { agentId: resolvedAgentId }),
        ...(customerId !== undefined && { customerId }),
        ...(parentId !== undefined && { parentId }),
        ...(slot !== undefined && { slot: slot?.trim() || null }),
      },
    });

    void this.auditService.log({
      userId,
      orgId,
      action: 'UPDATE',
      resource: 'asset',
      resourceId: id,
      oldValue: { status: existing.status, hostname: existing.hostname },
      newValue: { status: asset.status, hostname: asset.hostname },
    });

    return asset;
  }

  async remove(id: string, orgId: string, userId: string) {
    const asset = await this.findOne(id, orgId);
    await this.prisma.asset.delete({ where: { id } });

    void this.auditService.log({
      userId,
      orgId,
      action: 'DELETE',
      resource: 'asset',
      resourceId: id,
      oldValue: { hostname: asset.hostname, ipAddress: asset.ipAddress },
    });

    return { message: 'Asset deleted successfully' };
  }

  async updateStatus(id: string, orgId: string, status: AssetStatus) {
    return this.prisma.asset.update({
      where: { id },
      data: { status, lastSeenAt: status === AssetStatus.ONLINE ? new Date() : undefined },
    });
  }

  async getStats(orgId: string) {
    const where: Prisma.AssetWhereInput = { AND: [{ organizationId: orgId }, await this.access.assetWhere()] };
    const [total, byStatus, byType, activeAlerts] = await Promise.all([
      this.prisma.asset.count({ where }),
      this.prisma.asset.groupBy({
        by: ['status'],
        where,
        _count: { status: true },
      }),
      this.prisma.asset.groupBy({
        by: ['assetType'],
        where,
        _count: { assetType: true },
      }),
      this.prisma.alertEvent.count({
        where: { asset: where, status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
      }),
    ]);

    return {
      total,
      activeAlerts,
      byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count.status])),
      byType: Object.fromEntries(byType.map((t) => [t.assetType, t._count.assetType])),
    };
  }

  async getRecentlyAdded(orgId: string, limit = 10) {
    return this.prisma.asset.findMany({
      where: { AND: [{ organizationId: orgId }, await this.access.assetWhere()] },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        hostname: true,
        ipAddress: true,
        assetType: true,
        status: true,
        vendor: true,
        model: true,
        createdAt: true,
      },
    });
  }

  async getActivity(orgId: string, limit = 8) {
    // Restricted users only see activity on their own servers
    const scope = await this.access.assetWhere();
    const visible = Object.keys(scope).length
      ? (await this.prisma.asset.findMany({ where: { AND: [{ organizationId: orgId }, scope] }, select: { id: true } })).map((a) => a.id)
      : null;
    const logs = await this.prisma.auditLog.findMany({
      where: { orgId, resource: 'asset', ...(visible && { resourceId: { in: visible } }) },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: { user: { select: { username: true, firstName: true, lastName: true } } },
    });

    const assetIds = [...new Set(logs.map((l) => l.resourceId).filter(Boolean) as string[])];
    const assets = await this.prisma.asset.findMany({
      where: { id: { in: assetIds } },
      select: { id: true, hostname: true },
    });
    const assetMap = Object.fromEntries(assets.map((a) => [a.id, a.hostname]));

    return {
      items: logs.map((l) => ({
        id: l.id,
        assetId: l.resourceId ?? '',
        hostname: (l.resourceId && assetMap[l.resourceId]) ? assetMap[l.resourceId] : (l.newValue as Record<string, unknown>)?.hostname as string ?? 'Unknown',
        action: l.action,
        performedBy: l.user ? (l.user.firstName ? `${l.user.firstName} ${l.user.lastName ?? ''}`.trim() : l.user.username) : 'System',
        timestamp: l.createdAt.toISOString(),
      })),
    };
  }
}
