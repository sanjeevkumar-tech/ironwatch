import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';
import { AuditService } from '../audit/audit.service';
import { amps, layout } from './rack-layout';

type Actor = { sub: string };
const DOWN = new Set(['OFFLINE', 'CRITICAL']);
const key = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
/** Racks in the order people count them: by room, then R1R1, R1R2 ... R1R10 (not R1R1, R1R10, R1R2). */
export const byRackName = <T extends { name: string; room?: string | null }>(racks: T[]): T[] =>
  [...racks].sort((a, b) => natural.compare((a.room ?? '').trim(), (b.room ?? '').trim()) || natural.compare(a.name.trim(), b.name.trim()));
/** Worst first: the status a chassis without its own address shows for its nodes. */
const SEVERITY = ['CRITICAL', 'OFFLINE', 'DEGRADED', 'MAINTENANCE', 'ONLINE', 'UNKNOWN'];
const slotOrder = (s: string | null) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 999;
};

export interface LocationInput {
  name?: string;
  code?: string | null;
  city?: string | null;
  country?: string | null;
  address?: string | null;
  provider?: string | null;
  powerCapacityKw?: number | null;
  notes?: string | null;
}
export interface RackInput {
  name?: string;
  room?: string | null;
  heightU?: number;
  powerCapacityKw?: number | null;
  notes?: string | null;
}

const ASSET_FIELDS = {
  id: true,
  hostname: true,
  ipAddress: true,
  ipmiAddress: true,
  slot: true,
  status: true,
  assetType: true,
  vendor: true,
  model: true,
  datacenter: true,
  rack: true,
  rackUnit: true,
  heightU: true,
  parentId: true,
  customer: { select: { name: true } },
} satisfies Prisma.AssetSelect;
type AssetRow = Prisma.AssetGetPayload<{ select: typeof ASSET_FIELDS }>;

/**
 * Data centers and racks. Servers are linked by the names in their datacenter / rack fields, so everything that
 * already filters on those (access limits, reports, exports) keeps working.
 */
@Injectable()
export class LocationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /** Servers in scope; a server without a height takes its model's height from the catalog. */
  private async assets(orgId: string, where: Prisma.AssetWhereInput = {}) {
    const [rows, models] = await Promise.all([
      this.prisma.asset.findMany({ where: { AND: [{ organizationId: orgId }, await this.access.assetWhere(), where] }, select: ASSET_FIELDS }),
      this.prisma.deviceModel.findMany({ where: { organizationId: orgId, heightU: { not: null } }, select: { vendor: true, model: true, heightU: true } }),
    ]);
    const height = new Map(models.map((m) => [`${key(m.vendor)}|${key(m.model)}`, m.heightU!]));
    return rows.map((a) => (a.heightU ? a : { ...a, heightU: height.get(`${key(a.vendor)}|${key(a.model)}`) ?? null }));
  }

  /** Blades sit in their chassis and take no rack units of their own. */
  private racked<T extends { parentId: string | null }>(rows: T[]) {
    return rows.filter((a) => !a.parentId);
  }

  /**
   * Nodes of every chassis among the rows, by slot. A chassis with no management address of its own takes the
   * worst status of its nodes, so a failed node shows on the rack (multi-node Supermicro chassis, blade enclosures).
   */
  private chassisNodes(rows: AssetRow[]) {
    const nodes = new Map<string, AssetRow[]>();
    for (const a of rows) if (a.parentId) nodes.set(a.parentId, [...(nodes.get(a.parentId) ?? []), a]);
    for (const list of nodes.values()) list.sort((x, y) => slotOrder(x.slot) - slotOrder(y.slot) || (x.slot ?? '').localeCompare(y.slot ?? ''));
    const statusOf = (a: AssetRow) => {
      const kids = nodes.get(a.id);
      if (!kids?.length || a.ipAddress?.trim() || a.ipmiAddress?.trim()) return a.status;
      return SEVERITY.find((s) => kids.some((k) => k.status === s)) ?? a.status;
    };
    return { nodes, statusOf };
  }

  /** Latest power reading (watts) of each server within the last 30 minutes. */
  async watts(assetIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!assetIds.length) return out;
    const rows = await this.prisma.metricReading.findMany({
      where: { assetId: { in: assetIds }, metricType: { in: ['POWER_USAGE', 'SYSTEM_WATTS'] }, timestamp: { gt: new Date(Date.now() - 30 * 60_000) } },
      select: { assetId: true, value: true, timestamp: true },
      orderBy: { timestamp: 'desc' },
    });
    const latest = new Map<string, number>();
    for (const r of rows) {
      const t = latest.get(r.assetId) ?? r.timestamp.getTime();
      latest.set(r.assetId, t);
      // Several readings per sample (PSU 1, PSU 2, system total): the largest of the newest sample is the total
      if (r.timestamp.getTime() === t && r.value > (out.get(r.assetId) ?? 0)) out.set(r.assetId, r.value);
    }
    return out;
  }

  private summary(assets: AssetRow[], watts: Map<string, number>) {
    const w = assets.reduce((s, a) => s + (watts.get(a.id) ?? 0), 0);
    return {
      devices: assets.length,
      up: assets.filter((a) => !DOWN.has(a.status)).length,
      down: assets.filter((a) => DOWN.has(a.status)).length,
      powerW: Math.round(w),
      powerA: amps(w),
      measured: assets.filter((a) => watts.has(a.id)).length,
    };
  }

  /** Every location with its devices, rack space and power; plus data-center names on servers with no location yet. */
  async list(orgId: string) {
    const [locations, assets] = await Promise.all([
      this.prisma.location.findMany({ where: { organizationId: orgId }, include: { racks: true }, orderBy: { name: 'asc' } }),
      this.assets(orgId),
    ]);
    const watts = await this.watts(assets.map((a) => a.id));
    const known = new Set(locations.map((l) => key(l.name)));
    const unlinked = new Map<string, number>();
    for (const a of assets) if (a.datacenter?.trim() && !known.has(key(a.datacenter))) unlinked.set(a.datacenter.trim(), (unlinked.get(a.datacenter.trim()) ?? 0) + 1);

    return {
      locations: locations.map((l) => {
        const here = assets.filter((a) => key(a.datacenter) === key(l.name));
        const totalU = l.racks.reduce((s, r) => s + r.heightU, 0);
        const usedU = l.racks.reduce((s, r) => s + layout(this.racked(here).filter((a) => key(a.rack) === key(r.name)), r.heightU).usedU, 0);
        const { racks, ...rest } = l;
        return {
          ...rest,
          racks: racks.length,
          rackSpace: { usedU, totalU, percent: totalU ? Math.round((usedU / totalU) * 1000) / 10 : null },
          ...this.summary(here, watts),
          notInARack: here.filter((a) => !l.racks.some((r) => key(r.name) === key(a.rack))).length,
        };
      }),
      unlinked: [...unlinked].map(([name, devices]) => ({ name, devices })).sort((a, b) => b.devices - a.devices),
      unassigned: assets.filter((a) => !a.datacenter?.trim()).length,
    };
  }

  async get(id: string, orgId: string) {
    const l = await this.prisma.location.findFirst({ where: { id, organizationId: orgId }, include: { racks: true } });
    if (!l) throw new NotFoundException('Location not found');
    l.racks = byRackName(l.racks);
    const here = await this.assets(orgId, { datacenter: { equals: l.name, mode: 'insensitive' } });
    const watts = await this.watts(here.map((a) => a.id));
    const rackNames = new Set(l.racks.map((r) => key(r.name)));
    const unknownRacks = new Map<string, number>();
    for (const a of here) if (a.rack?.trim() && !rackNames.has(key(a.rack))) unknownRacks.set(a.rack.trim(), (unknownRacks.get(a.rack.trim()) ?? 0) + 1);
    return {
      ...l,
      ...this.summary(here, watts),
      racks: l.racks.map((r) => {
        const inRack = here.filter((a) => key(a.rack) === key(r.name));
        const lay = layout(this.racked(inRack), r.heightU);
        return { ...r, usedU: lay.usedU, percent: Math.round((lay.usedU / r.heightU) * 1000) / 10, conflicts: lay.placed.filter((p) => p.conflict).length, ...this.summary(inRack, watts) };
      }),
      racksOnServersOnly: [...unknownRacks].map(([name, devices]) => ({ name, devices })),
      noRack: here.filter((a) => !a.rack?.trim()).map((a) => ({ id: a.id, hostname: a.hostname, status: a.status })),
    };
  }

  /** Latest intake-air temperature (°C) of each server within the last 30 minutes. */
  private async inletTemps(assetIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!assetIds.length) return out;
    const rows = await this.prisma.metricReading.findMany({
      where: { assetId: { in: assetIds }, metricType: { in: ['INLET_TEMP', 'AMBIENT_TEMP'] }, timestamp: { gt: new Date(Date.now() - 30 * 60_000) } },
      select: { assetId: true, value: true },
      orderBy: { timestamp: 'desc' },
    });
    for (const r of rows) if (!out.has(r.assetId)) out.set(r.assetId, Math.round(r.value * 10) / 10);
    return out;
  }

  /** Everything the 3D data-center view needs: each rack with its servers by U, status, power and intake air. */
  async scene(locationId: string, orgId: string) {
    const l = await this.prisma.location.findFirst({ where: { id: locationId, organizationId: orgId }, include: { racks: true } });
    if (!l) throw new NotFoundException('Location not found');
    l.racks = byRackName(l.racks);
    const here = await this.assets(orgId, { datacenter: { equals: l.name, mode: 'insensitive' } });
    const ids = here.map((a) => a.id);
    const [watts, temps] = await Promise.all([this.watts(ids), this.inletTemps(ids)]);
    const { nodes, statusOf } = this.chassisNodes(here);
    const base = (a: AssetRow) => ({ id: a.id, hostname: a.hostname ?? a.ipmiAddress ?? a.ipAddress, status: a.status, type: a.assetType, model: [a.vendor, a.model].filter(Boolean).join(' '), customer: a.customer?.name ?? null, powerW: watts.get(a.id) ?? null, inletC: temps.get(a.id) ?? null });
    const view = (a: AssetRow) => {
      const kids = nodes.get(a.id);
      const own = base(a);
      // A chassis draws no power of its own in the readings: show what its nodes draw
      const nodeW = kids?.reduce((sum, k) => sum + (watts.get(k.id) ?? 0), 0);
      return { ...own, status: statusOf(a), ...(kids?.length && { powerW: own.powerW ?? (nodeW || null), nodes: kids.map((k) => ({ ...base(k), slot: k.slot })) }) };
    };
    return {
      id: l.id,
      name: l.name,
      racks: l.racks.map((r) => {
        const lay = layout(this.racked(here.filter((a) => key(a.rack) === key(r.name))), r.heightU);
        return {
          id: r.id,
          name: r.name,
          room: r.room,
          heightU: r.heightU,
          usedU: lay.usedU,
          devices: lay.placed.map((p) => ({ bottom: p.bottom, units: p.units, conflict: p.conflict, ...view(p.item) })),
          unplaced: lay.unplaced.map(view),
        };
      }),
    };
  }

  /** The rack drawn from top to bottom with the servers in it. */
  async elevation(locationId: string, rackId: string, orgId: string) {
    const r = await this.prisma.rack.findFirst({ where: { id: rackId, locationId, organizationId: orgId }, include: { location: { select: { id: true, name: true } } } });
    if (!r) throw new NotFoundException('Rack not found');
    const inRack = await this.assets(orgId, { datacenter: { equals: r.location.name, mode: 'insensitive' }, rack: { equals: r.name, mode: 'insensitive' } });
    const watts = await this.watts(inRack.map((a) => a.id));
    const lay = layout(this.racked(inRack), r.heightU);
    const { nodes, statusOf } = this.chassisNodes(inRack);
    const view = (a: AssetRow) => {
      const kids = nodes.get(a.id);
      return {
        ...a,
        status: statusOf(a),
        customer: a.customer?.name ?? null,
        powerW: watts.get(a.id) ?? null,
        ...(kids?.length && { nodes: kids.map((k) => ({ id: k.id, hostname: k.hostname ?? k.ipmiAddress ?? k.ipAddress, status: k.status, slot: k.slot, powerW: watts.get(k.id) ?? null })) }),
      };
    };
    return {
      rack: { id: r.id, name: r.name, room: r.room, heightU: r.heightU, powerCapacityKw: r.powerCapacityKw, notes: r.notes, location: r.location },
      usedU: lay.usedU,
      ...this.summary(inRack, watts),
      placed: lay.placed.map((p) => ({ bottom: p.bottom, units: p.units, conflict: p.conflict, asset: view(p.item) })),
      unplaced: lay.unplaced.map(view),
    };
  }

  // ── Changes (admins) ───────────────────────────────────────────────

  async create(orgId: string, dto: LocationInput & { name: string }, actor: Actor) {
    const name = dto.name.trim();
    if (await this.prisma.location.findFirst({ where: { organizationId: orgId, name: { equals: name, mode: 'insensitive' } } })) throw new ConflictException('A location with this name exists');
    const l = await this.prisma.location.create({ data: { ...clean(dto), name, organizationId: orgId } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'LOCATION_CREATE', resource: 'location', resourceId: l.id, newValue: { name } });
    return l;
  }

  /** Renaming moves the servers (and staff access limits) along with it. */
  async update(id: string, orgId: string, dto: LocationInput, actor: Actor) {
    const l = await this.prisma.location.findFirst({ where: { id, organizationId: orgId } });
    if (!l) throw new NotFoundException('Location not found');
    const name = dto.name?.trim();
    const renamed = !!name && name !== l.name;
    if (renamed && (await this.prisma.location.findFirst({ where: { organizationId: orgId, name: { equals: name, mode: 'insensitive' }, NOT: { id } } }))) {
      throw new ConflictException('A location with this name exists');
    }
    const ops: Prisma.PrismaPromise<unknown>[] = [this.prisma.location.update({ where: { id }, data: { ...clean(dto), ...(name && { name }) } })];
    if (renamed) {
      ops.push(this.prisma.asset.updateMany({ where: { organizationId: orgId, datacenter: { equals: l.name, mode: 'insensitive' } }, data: { datacenter: name } }));
      ops.push(...(await this.renamePolicies(orgId, 'datacenter', (v) => (key(v) === key(l.name) ? name! : v))));
      ops.push(...(await this.renamePolicies(orgId, 'rack', (v) => (v.includes('/') && key(v.split('/')[0]) === key(l.name) ? `${name}/${v.split('/')[1]}` : v))));
    }
    const [updated] = await this.prisma.$transaction(ops);
    await this.audit.log({ orgId, userId: actor.sub, action: 'LOCATION_UPDATE', resource: 'location', resourceId: id, oldValue: { name: l.name }, newValue: { ...dto } });
    return updated;
  }

  async remove(id: string, orgId: string, actor: Actor) {
    const l = await this.prisma.location.findFirst({ where: { id, organizationId: orgId } });
    if (!l) throw new NotFoundException('Location not found');
    const n = await this.prisma.asset.count({ where: { organizationId: orgId, datacenter: { equals: l.name, mode: 'insensitive' } } });
    if (n) throw new ConflictException(`${n} server${n === 1 ? ' is' : 's are'} still in this location; move them first`);
    await this.prisma.location.delete({ where: { id } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'LOCATION_DELETE', resource: 'location', resourceId: id, oldValue: { name: l.name } });
    return { deleted: true };
  }

  async addRack(locationId: string, orgId: string, dto: RackInput & { name: string }, actor: Actor) {
    const l = await this.prisma.location.findFirst({ where: { id: locationId, organizationId: orgId } });
    if (!l) throw new NotFoundException('Location not found');
    const name = dto.name.trim();
    if (await this.prisma.rack.findFirst({ where: { locationId, name: { equals: name, mode: 'insensitive' } } })) throw new ConflictException('This location already has a rack with this name');
    const r = await this.prisma.rack.create({ data: { ...cleanRack(dto), name, locationId, organizationId: orgId } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'RACK_CREATE', resource: 'rack', resourceId: r.id, newValue: { location: l.name, name } });
    return r;
  }

  async updateRack(locationId: string, rackId: string, orgId: string, dto: RackInput, actor: Actor) {
    const r = await this.prisma.rack.findFirst({ where: { id: rackId, locationId, organizationId: orgId }, include: { location: true } });
    if (!r) throw new NotFoundException('Rack not found');
    const name = dto.name?.trim();
    const renamed = !!name && name !== r.name;
    if (renamed && (await this.prisma.rack.findFirst({ where: { locationId, name: { equals: name, mode: 'insensitive' }, NOT: { id: rackId } } }))) {
      throw new ConflictException('This location already has a rack with this name');
    }
    const ops: Prisma.PrismaPromise<unknown>[] = [this.prisma.rack.update({ where: { id: rackId }, data: { ...cleanRack(dto), ...(name && { name }) } })];
    if (renamed) {
      ops.push(
        this.prisma.asset.updateMany({
          where: { organizationId: orgId, datacenter: { equals: r.location.name, mode: 'insensitive' }, rack: { equals: r.name, mode: 'insensitive' } },
          data: { rack: name },
        }),
      );
      ops.push(...(await this.renamePolicies(orgId, 'rack', (v) => (v.includes('/') && key(v.split('/')[0]) === key(r.location.name) && key(v.split('/')[1]) === key(r.name) ? `${v.split('/')[0]}/${name}` : v))));
    }
    const [updated] = await this.prisma.$transaction(ops);
    await this.audit.log({ orgId, userId: actor.sub, action: 'RACK_UPDATE', resource: 'rack', resourceId: rackId, oldValue: { name: r.name }, newValue: { ...dto } });
    return updated;
  }

  async removeRack(locationId: string, rackId: string, orgId: string, actor: Actor) {
    const r = await this.prisma.rack.findFirst({ where: { id: rackId, locationId, organizationId: orgId }, include: { location: true } });
    if (!r) throw new NotFoundException('Rack not found');
    const n = await this.prisma.asset.count({ where: { organizationId: orgId, datacenter: { equals: r.location.name, mode: 'insensitive' }, rack: { equals: r.name, mode: 'insensitive' } } });
    if (n) throw new ConflictException(`${n} server${n === 1 ? ' is' : 's are'} still in this rack; move them first`);
    await this.prisma.rack.delete({ where: { id: rackId } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'RACK_DELETE', resource: 'rack', resourceId: rackId, oldValue: { name: r.name } });
    return { deleted: true };
  }

  /** Creates locations and racks for the names already typed on servers. Nothing on the servers changes. */
  async importFromServers(orgId: string, actor: Actor) {
    const assets = await this.prisma.asset.findMany({ where: { organizationId: orgId, datacenter: { not: null } }, select: { datacenter: true, rack: true } });
    const locations = await this.prisma.location.findMany({ where: { organizationId: orgId }, include: { racks: true } });
    const byName = new Map(locations.map((l) => [key(l.name), l]));
    let newLocations = 0;
    let newRacks = 0;
    for (const a of assets) {
      const dc = a.datacenter?.trim();
      if (!dc) continue;
      let l = byName.get(key(dc));
      if (!l) {
        l = { ...(await this.prisma.location.create({ data: { organizationId: orgId, name: dc } })), racks: [] };
        byName.set(key(dc), l);
        newLocations++;
      }
      const rack = a.rack?.trim();
      if (rack && !l.racks.some((r) => key(r.name) === key(rack))) {
        l.racks.push(await this.prisma.rack.create({ data: { organizationId: orgId, locationId: l.id, name: rack } }));
        newRacks++;
      }
    }
    await this.audit.log({ orgId, userId: actor.sub, action: 'LOCATION_IMPORT', resource: 'location', newValue: { newLocations, newRacks } });
    return { newLocations, newRacks };
  }

  /** Names for the pickers on the server page. */
  async names(orgId: string) {
    const locations = await this.prisma.location.findMany({ where: { organizationId: orgId }, select: { name: true, racks: { select: { name: true }, orderBy: { name: 'asc' } } }, orderBy: { name: 'asc' } });
    return locations.map((l) => ({ name: l.name, racks: byRackName(l.racks).map((r) => r.name) }));
  }

  private async renamePolicies(orgId: string, scopeType: string, map: (v: string) => string) {
    const policies = await this.prisma.accessPolicy.findMany({ where: { organizationId: orgId, scopeType }, select: { id: true, scopeValues: true } });
    return policies
      .map((p) => ({ id: p.id, values: p.scopeValues.map(map) }))
      .filter((p, i) => p.values.some((v, j) => v !== policies[i].scopeValues[j]))
      .map((p) => this.prisma.accessPolicy.update({ where: { id: p.id }, data: { scopeValues: p.values } }));
  }
}

const trimOrNull = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
function clean(d: LocationInput) {
  return {
    code: trimOrNull(d.code),
    city: trimOrNull(d.city),
    country: trimOrNull(d.country),
    address: trimOrNull(d.address),
    provider: trimOrNull(d.provider),
    notes: trimOrNull(d.notes),
    ...(d.powerCapacityKw !== undefined && { powerCapacityKw: d.powerCapacityKw }),
  };
}
function cleanRack(d: RackInput) {
  return {
    room: trimOrNull(d.room),
    notes: trimOrNull(d.notes),
    ...(d.heightU !== undefined && { heightU: d.heightU }),
    ...(d.powerCapacityKw !== undefined && { powerCapacityKw: d.powerCapacityKw }),
  };
}
