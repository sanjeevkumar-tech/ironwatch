import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AssetStatus, MaintenanceWindow } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';
import { AssetFacts, policyMatches, policyWhere } from '../../common/access/access-rules';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from '../events/events.gateway';
import { bySerial } from '../../common/utils/serial-order';

export const MAINTENANCE_SCOPES = ['all', 'assets', 'datacenter', 'rack', 'tag', 'customer'] as const;
const MAX_DAYS = 30;
/** A server down this long gets a Maintenance button in the server list. */
export const LONG_DOWN_HOURS = 2;
/** A window covers servers the same way an access policy does. */
const scope = (w: { scopeType: string; scopeValues: string[] }) => ({ scopeType: w.scopeType, scopeValues: w.scopeValues, actions: [] });

export interface MaintenanceInput {
  title: string;
  notes?: string;
  startsAt?: string;
  endsAt: string;
  scopeType: string;
  scopeValues?: string[];
}

/**
 * Maintenance windows: planned work during which alerts for the covered servers are not raised or sent.
 * When a window ends and the problem is still there, the alert fires as usual.
 */
@Injectable()
export class MaintenanceService {
  /** Active windows per organization, re-read at most every 30 s (the alert engine asks for every server). */
  private active = new Map<string, { at: number; list: Promise<MaintenanceWindow[]> }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
  ) {}

  private activeWindows(orgId: string) {
    const hit = this.active.get(orgId);
    if (hit && Date.now() - hit.at < 30_000) return hit.list;
    const now = new Date();
    const list = this.prisma.maintenanceWindow.findMany({ where: { organizationId: orgId, cancelledAt: null, startsAt: { lte: now }, endsAt: { gt: now } } });
    this.active.set(orgId, { at: Date.now(), list });
    return list;
  }

  /** The active window covering this server, if any. */
  async windowFor(orgId: string, asset: AssetFacts): Promise<MaintenanceWindow | null> {
    const now = Date.now();
    const list = await this.activeWindows(orgId).catch(() => [] as MaintenanceWindow[]);
    return list.find((w) => w.startsAt.getTime() <= now && w.endsAt.getTime() > now && policyMatches(scope(w), asset)) ?? null;
  }

  private changed(orgId: string) {
    this.active.delete(orgId);
    this.events.emitToOrg(orgId, 'maintenance:changed', {});
  }

  async list(orgId: string, when: 'current' | 'past') {
    await this.access.assertUnrestricted();
    const now = new Date();
    const rows = await this.prisma.maintenanceWindow.findMany({
      where:
        when === 'current'
          ? { organizationId: orgId, cancelledAt: null, endsAt: { gt: now } }
          : { organizationId: orgId, OR: [{ endsAt: { lte: now } }, { cancelledAt: { not: null } }] },
      orderBy: when === 'current' ? { startsAt: 'asc' } : { endsAt: 'desc' },
      take: when === 'current' ? 200 : 100,
    });
    return Promise.all(
      rows.map(async (w) => ({
        ...w,
        servers: await this.prisma.asset.count({ where: { organizationId: orgId, ...policyWhere(scope(w)) } }),
        // A hand-picked list is shown by name
        names:
          w.scopeType === 'assets'
            ? (await this.prisma.asset.findMany({ where: { organizationId: orgId, id: { in: w.scopeValues.slice(0, 6) } }, select: { hostname: true } })).map((a) => a.hostname)
            : undefined,
        state: w.cancelledAt ? 'cancelled' : w.endsAt <= now ? 'finished' : w.startsAt <= now ? 'active' : 'planned',
      })),
    );
  }

  /** Active and planned windows that cover one server (for its page). */
  async forAsset(orgId: string, assetId: string) {
    const asset = await this.prisma.asset.findFirst({ where: { id: assetId, organizationId: orgId }, select: { id: true, customerId: true, datacenter: true, rack: true, tags: true } });
    if (!asset) throw new NotFoundException('Asset not found');
    await this.access.assertVisible(asset);
    const rows = await this.prisma.maintenanceWindow.findMany({
      where: { organizationId: orgId, cancelledAt: null, endsAt: { gt: new Date() } },
      orderBy: { startsAt: 'asc' },
    });
    return rows.filter((w) => policyMatches(scope(w), asset)).map((w) => ({ id: w.id, title: w.title, startsAt: w.startsAt, endsAt: w.endsAt, active: w.startsAt <= new Date() }));
  }

  /**
   * Servers that have been down (OFFLINE) for at least `hours`: not answering since lastSeenAt, or never answered and
   * added before then. Each row says until when an active window already covers it, so the list can offer
   * "Maintenance" only where it is still needed.
   */
  async longDown(orgId: string, hours = LONG_DOWN_HOURS) {
    await this.access.assertUnrestricted();
    const since = new Date(Date.now() - hours * 3_600_000);
    const rows = await this.prisma.asset.findMany({
      where: {
        organizationId: orgId,
        status: AssetStatus.OFFLINE,
        OR: [{ lastSeenAt: { lt: since } }, { lastSeenAt: null, createdAt: { lt: since } }],
      },
      select: { id: true, hostname: true, ipAddress: true, ipmiAddress: true, lastSeenAt: true, createdAt: true, customerId: true, datacenter: true, rack: true, tags: true },
      take: 1000,
    });
    const windows = rows.length ? await this.activeWindows(orgId).catch(() => [] as MaintenanceWindow[]) : [];
    const now = Date.now();
    const live = windows.filter((w) => w.startsAt.getTime() <= now && w.endsAt.getTime() > now);
    return bySerial(rows).map((a) => {
      const until = live.filter((w) => policyMatches(scope(w), a)).reduce<Date | null>((max, w) => (!max || w.endsAt > max ? w.endsAt : max), null);
      return { id: a.id, hostname: a.hostname, ipAddress: a.ipAddress || a.ipmiAddress || null, lastSeenAt: a.lastSeenAt, downSince: a.lastSeenAt ?? a.createdAt, maintenanceUntil: until };
    });
  }

  async create(orgId: string, user: { sub: string; name?: string }, input: MaintenanceInput) {
    await this.access.assertUnrestricted();
    const startsAt = input.startsAt ? new Date(input.startsAt) : new Date();
    const endsAt = new Date(input.endsAt);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) throw new BadRequestException('Start and end must be valid dates');
    if (endsAt <= startsAt) throw new BadRequestException('The end must be after the start');
    if (endsAt.getTime() <= Date.now()) throw new BadRequestException('The end is already in the past');
    if (endsAt.getTime() - startsAt.getTime() > MAX_DAYS * 86_400_000) throw new BadRequestException(`A maintenance window can last at most ${MAX_DAYS} days`);
    const values = [...new Set((input.scopeValues ?? []).map((v) => v.trim()).filter(Boolean))];
    if (input.scopeType !== 'all' && !values.length) throw new BadRequestException('Choose which servers the maintenance covers');
    if (input.scopeType === 'assets') {
      const found = await this.prisma.asset.count({ where: { organizationId: orgId, id: { in: values } } });
      if (found !== values.length) throw new BadRequestException('Some of the chosen servers do not exist');
    }
    const w = await this.prisma.maintenanceWindow.create({
      data: {
        organizationId: orgId,
        title: input.title.trim(),
        notes: input.notes?.trim() || null,
        startsAt,
        endsAt,
        scopeType: input.scopeType,
        scopeValues: input.scopeType === 'all' ? [] : values,
        createdById: user.sub,
        createdByName: user.name ?? null,
      },
    });
    void this.audit.log({ userId: user.sub, orgId, action: 'MAINTENANCE_CREATED', resource: 'maintenance', resourceId: w.id, newValue: { title: w.title, startsAt, endsAt, scopeType: w.scopeType, scopeValues: w.scopeValues } });
    this.changed(orgId);
    return w;
  }

  /** Ends an active window now, or cancels a planned one. */
  async end(orgId: string, userId: string, id: string) {
    await this.access.assertUnrestricted();
    const w = await this.prisma.maintenanceWindow.findFirst({ where: { id, organizationId: orgId } });
    if (!w) throw new NotFoundException('Maintenance window not found');
    const now = new Date();
    if (w.cancelledAt || w.endsAt <= now) throw new BadRequestException('This maintenance window is already over');
    const data = w.startsAt <= now ? { endsAt: now } : { cancelledAt: now };
    const updated = await this.prisma.maintenanceWindow.update({ where: { id }, data });
    void this.audit.log({ userId, orgId, action: w.startsAt <= now ? 'MAINTENANCE_ENDED' : 'MAINTENANCE_CANCELLED', resource: 'maintenance', resourceId: id, metadata: { title: w.title } });
    this.changed(orgId);
    return updated;
  }
}
