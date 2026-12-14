import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, Interval, Timeout } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';
import { Tracked } from '../../common/ops/ops-registry';
import { agentForAddress, isPrivateAddress } from '../../common/utils/network-policy';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { AuditService } from '../audit/audit.service';
import type { HwInventory } from '../inventory/inventory.normalizer';
import { Cidr, cidrText, contains, nextFree, overlaps, parseCidr, splitCidr, toInt, toIp, usableRange, within } from './ipv4';
import { fromAgentArp, NeighborEntry } from './neighbors';
import { macVendor } from './oui';

/** An ARP entry older than this no longer counts as "in use" (it stays on record for the history) */
const NEIGHBOR_FRESH_MS = 7 * 86_400_000;
const NEIGHBOR_KEEP_DAYS = 30;
/** Splitting a block makes at most this many children at once (a /16 into /24s) */
const MAX_SPLIT_BITS = 8;
const BMC_TYPES = new Set(['BMC', 'OPENBMC', 'IDRAC', 'ILO']);

type Neighbor = { address: string; mac: string; source: string; sourceId: string; sourceName: string | null; interface: string | null; vlan: number | null; lastSeenAt: Date };
type ServerRef = { id: string; hostname: string | null };
type Server = { id: string; hostname: string | null; ipAddress: string | null; ipmiAddress: string | null };
type Alloc = { id: string; subnetId: string; address: string; status: string; assetId: string | null; customerId: string | null; description: string | null; auto: boolean; createdAt: Date };
type Block = { id: string; organizationId: string; cidr: string; parentId: string | null; gateway: string | null; block: Cidr };

type Actor = { sub: string };
export interface SubnetInput {
  cidr?: string;
  name?: string | null;
  vlan?: number | null;
  gateway?: string | null;
  purpose?: string | null;
  location?: string | null;
  notes?: string | null;
  scanEnabled?: boolean;
  scanEveryHours?: number;
  autoImport?: boolean;
}
export interface UnknownAddInput {
  address: string;
  mac?: string;
  type: string;
  hostname?: string;
}
export interface UnknownRecordInput {
  address: string;
  description?: string;
  status?: 'ASSIGNED' | 'RESERVED';
  customerId?: string;
}

const blank = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
const smallestFirst = (a: { block: Cidr }, b: { block: Cidr }) => a.block.size - b.block.size;

/**
 * IP address management: IPv4 blocks, which address belongs to which server or customer, and what is free.
 * Addresses already typed on servers (IP and BMC address) are recorded automatically, so nothing is handed
 * out twice; ARP tables from switches and DC agents show what answers on the network with no server in IronWatch.
 *
 * A block can hold child blocks (a /16 split into /24s). An address is always recorded in the smallest block
 * that contains it; a parent counts everything inside it, children included.
 */
@Injectable()
export class IpamService {
  private readonly logger = new Logger(IpamService.name);
  private recording = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly tunnel: AgentTunnelService,
  ) {}

  private servers(orgId: string): Promise<Server[]> {
    return this.prisma.asset.findMany({ where: { organizationId: orgId }, select: { id: true, hostname: true, ipAddress: true, ipmiAddress: true } });
  }

  /** Every recorded address of the organization, whichever block holds it. */
  private allocations(orgId: string): Promise<Alloc[]> {
    return this.prisma.ipAllocation.findMany({
      where: { organizationId: orgId },
      select: { id: true, subnetId: true, address: true, status: true, assetId: true, customerId: true, description: true, auto: true, createdAt: true },
    });
  }

  /** Every managed block of the organization, parsed. */
  private async blocks(orgId: string): Promise<Block[]> {
    const rows = await this.prisma.subnet.findMany({ where: { organizationId: orgId }, select: { id: true, organizationId: true, cidr: true, parentId: true, gateway: true } });
    return rows.map((r) => ({ ...r, block: parseCidr(r.cidr)! })).filter((r) => r.block);
  }

  /** The smallest managed block that contains the address. */
  private mostSpecific<B extends { block: Cidr }>(blocks: B[], n: number): B | null {
    return blocks.filter((b) => contains(b.block, n)).sort(smallestFirst)[0] ?? null;
  }

  /** Blocks strictly inside `outer` (children, grandchildren…). */
  private descendants<B extends { block: Cidr; id: string }>(blocks: B[], outer: B): B[] {
    return blocks.filter((b) => b.id !== outer.id && within(b.block, outer.block));
  }

  /** ARP entries of the organization seen in the last week. */
  private neighbors(orgId: string): Promise<Neighbor[]> {
    return this.prisma.ipNeighbor.findMany({
      where: { organizationId: orgId, lastSeenAt: { gte: new Date(Date.now() - NEIGHBOR_FRESH_MS) } },
      select: { address: true, mac: true, source: true, sourceId: true, sourceName: true, interface: true, vlan: true, lastSeenAt: true },
    });
  }

  /** MAC → server (its own MAC, or one of its network cards from the hardware inventory). */
  private async serverMacs(orgId: string): Promise<Map<string, ServerRef>> {
    const rows = await this.prisma.asset.findMany({
      where: { organizationId: orgId, assetType: { notIn: ['SWITCH', 'PDU', 'UPS'] } },
      select: { id: true, hostname: true, macAddress: true, hardwareInventory: { select: { data: true } } },
    });
    const out = new Map<string, ServerRef>();
    for (const r of rows) {
      for (const m of [r.macAddress, ...((r.hardwareInventory?.data as Partial<HwInventory> | undefined)?.network ?? []).map((n) => n.mac)]) {
        const mac = m?.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
        if (mac?.length === 12) out.set(mac.match(/../g)!.join(':'), { id: r.id, hostname: r.hostname });
      }
    }
    return out;
  }

  /** The ARP entries inside a block, by address. */
  private activeIn(c: Cidr, rows: Neighbor[]) {
    const out = new Map<number, Neighbor[]>();
    for (const r of rows) {
      const n = toInt(r.address);
      if (n !== null && contains(c, n)) out.set(n, [...(out.get(n) ?? []), r]);
    }
    return out;
  }

  /**
   * Server addresses inside a block: ip → servers using it (as IP or BMC address). A device whose IP and BMC
   * address are the same (a BMC added by a scan) counts once, as its BMC address.
   */
  private seen(c: Cidr, servers: Server[]) {
    const out = new Map<number, Array<{ id: string; hostname: string | null; role: 'ip' | 'bmc' }>>();
    for (const s of servers) {
      for (const [addr, role] of [
        [s.ipmiAddress, 'bmc'],
        [s.ipAddress, 'ip'],
      ] as const) {
        const n = addr ? toInt(addr) : null;
        if (n === null || !contains(c, n)) continue;
        const users = out.get(n) ?? [];
        if (!users.some((u) => u.id === s.id)) out.set(n, [...users, { id: s.id, hostname: s.hostname, role }]);
      }
    }
    return out;
  }

  /** Recorded addresses inside a block, from whichever block row holds them. */
  private recordedIn<A extends { address: string }>(c: Cidr, allocs: A[]) {
    const out = new Map<number, A>();
    for (const a of allocs) {
      const n = toInt(a.address);
      if (n !== null && contains(c, n) && !out.has(n)) out.set(n, a);
    }
    return out;
  }

  /** Used / free counts of one block, children included. */
  private usage(c: Cidr, gateway: string | null, allocs: Alloc[], servers: Server[], neigh: Neighbor[]) {
    const { count } = usableRange(c);
    const gw = gateway ? toInt(gateway) : null;
    const recorded = this.recordedIn(c, allocs);
    const seen = this.seen(c, servers);
    const seenOnly = [...seen.keys()].filter((n) => !recorded.has(n)).length;
    // Answers on the network (ARP) but is neither recorded nor set on a server: an unknown device
    const unknown = [...this.activeIn(c, neigh).keys()].filter((n) => !recorded.has(n) && !seen.has(n) && n !== gw).length;
    let assigned = 0;
    let reserved = 0;
    for (const a of recorded.values()) {
      if (a.status === 'RESERVED') reserved++;
      else assigned++;
    }
    const used = assigned + reserved + seenOnly + unknown + (gateway ? 1 : 0);
    return { usable: count, assigned, reserved, seenOnly, unknown, free: Math.max(0, count - used), percent: Math.round((Math.min(used, count) / count) * 1000) / 10 };
  }

  private async own(id: string, orgId: string) {
    const s = await this.prisma.subnet.findFirst({ where: { id, organizationId: orgId } });
    if (!s) throw new NotFoundException('Subnet not found');
    return { ...s, block: parseCidr(s.cidr)! };
  }

  async list(orgId: string) {
    await this.access.assertUnrestricted();
    const [subnets, allocs, servers, neigh] = await Promise.all([this.prisma.subnet.findMany({ where: { organizationId: orgId } }), this.allocations(orgId), this.servers(orgId), this.neighbors(orgId)]);
    const parsed = subnets.map((s) => ({ ...s, block: parseCidr(s.cidr)! }));
    return parsed
      .map((s) => {
        const children = parsed.filter((x) => x.parentId === s.id);
        const { block, ...rest } = s;
        return {
          ...rest,
          ...this.usage(block, s.gateway, allocs, servers, neigh),
          children: children.length,
          // How much of the block its direct children cover
          childrenPercent: children.length ? Math.round((children.reduce((t, x) => t + x.block.size, 0) / block.size) * 1000) / 10 : 0,
        };
      })
      .sort((a, b) => (toInt(a.cidr.split('/')[0]) ?? 0) - (toInt(b.cidr.split('/')[0]) ?? 0) || Number(a.cidr.split('/')[1]) - Number(b.cidr.split('/')[1]));
  }

  /** The block address by address (for /22 and smaller), with who uses what and any double use. */
  async get(id: string, orgId: string) {
    await this.access.assertUnrestricted();
    const s = await this.own(id, orgId);
    const [subnets, allAllocs, servers, neigh, macs] = await Promise.all([this.prisma.subnet.findMany({ where: { organizationId: orgId } }), this.allocations(orgId), this.servers(orgId), this.neighbors(orgId), this.serverMacs(orgId)]);
    const parsed = subnets.map((x) => ({ ...x, block: parseCidr(x.cidr)! }));
    const children = parsed.filter((x) => x.parentId === s.id).sort((a, b) => a.block.network - b.block.network);
    const parent = s.parentId ? (parsed.find((x) => x.id === s.parentId) ?? null) : null;
    const inBlock = allAllocs.filter((a) => contains(s.block, toInt(a.address) ?? -1)).sort((x, y) => toInt(x.address)! - toInt(y.address)!);
    const assets = await this.prisma.asset.findMany({ where: { id: { in: inBlock.map((a) => a.assetId).filter((x): x is string => !!x) } }, select: { id: true, hostname: true } });
    const assetName = new Map(assets.map((a) => [a.id, a]));
    const allocations = inBlock.map((a) => ({ ...a, asset: a.assetId ? (assetName.get(a.assetId) ?? null) : null }));
    const active = this.activeIn(s.block, neigh);
    const customers = await this.prisma.customer.findMany({ where: { organizationId: orgId, id: { in: allocations.map((a) => a.customerId).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
    const customerName = new Map(customers.map((c) => [c.id, c.name]));
    const seen = this.seen(s.block, servers);
    const byAddr = new Map(allocations.map((a) => [toInt(a.address)!, a]));
    const range = usableRange(s.block);
    const gw = s.gateway ? toInt(s.gateway) : null;

    const conflicts: Array<{ address: string; reason: string }> = [];
    for (const [n, users] of seen) {
      if (users.length > 1) conflicts.push({ address: toIp(n), reason: `used by ${users.map((u) => `${u.hostname ?? 'a server'} (${u.role === 'bmc' ? 'BMC' : 'IP'})`).join(' and ')}` });
      const a = byAddr.get(n);
      if (a?.assetId && users.some((u) => u.id !== a.assetId)) conflicts.push({ address: toIp(n), reason: `given to ${a.asset?.hostname ?? 'another server'} but set on ${users.filter((u) => u.id !== a.assetId).map((u) => u.hostname).join(', ')}` });
      if (gw === n) conflicts.push({ address: toIp(n), reason: `is the gateway but set on ${users.map((u) => u.hostname).join(', ')}` });
    }
    // The network card of another server answers on an address that belongs to this one
    for (const [n, rows] of active) {
      const a = byAddr.get(n);
      const ownerId = a?.assetId ?? seen.get(n)?.[0]?.id ?? null;
      if (!ownerId) continue;
      const other = rows.find((r) => macs.get(r.mac) && macs.get(r.mac)!.id !== ownerId);
      if (other) conflicts.push({ address: toIp(n), reason: `answers from the network card ${other.mac} of ${macs.get(other.mac)!.hostname ?? 'another server'} though it belongs to ${a?.asset?.hostname ?? seen.get(n)?.[0]?.hostname ?? 'another server'}` });
    }

    const childOf = (n: number) => children.find((c) => contains(c.block, n));
    // Address grid only for blocks up to 1024 addresses; larger blocks list what is used
    const grid =
      s.block.size <= 1024
        ? Array.from({ length: s.block.size }, (_, i) => {
            const n = s.block.network + i;
            const a = byAddr.get(n);
            const users = seen.get(n);
            const arp = active.get(n);
            const state =
              n < range.first || n > range.last ? (n === s.block.network ? 'network' : 'broadcast') : n === gw ? 'gateway' : a ? (a.status === 'RESERVED' ? 'reserved' : 'assigned') : users ? 'seen' : arp ? 'active' : 'free';
            const child = childOf(n);
            return { address: toIp(n), state, label: a?.asset?.hostname ?? (a?.customerId ? customerName.get(a.customerId) : null) ?? a?.description ?? users?.[0]?.hostname ?? (arp ? (macs.get(arp[0].mac)?.hostname ?? arp[0].mac) : null), ...(child && { child: child.cidr }) };
          })
        : null;

    return {
      ...s,
      block: undefined,
      usable: range.count,
      firstUsable: toIp(range.first),
      lastUsable: toIp(range.last),
      parent: parent ? { id: parent.id, cidr: parent.cidr, name: parent.name } : null,
      // Direct child blocks with their own usage (the parent's counts include them)
      children: children.map((c) => ({ id: c.id, cidr: c.cidr, name: c.name, vlan: c.vlan, purpose: c.purpose, gateway: c.gateway, ...this.usage(c.block, c.gateway, allAllocs, servers, neigh) })),
      allocations: allocations.map((a) => ({ id: a.id, subnetId: a.subnetId, address: a.address, status: a.status, description: a.description, asset: a.asset, customer: a.customerId ? { id: a.customerId, name: customerName.get(a.customerId) ?? null } : null, createdAt: a.createdAt })),
      seenOnly: [...seen].filter(([n]) => !byAddr.has(n)).map(([n, users]) => ({ address: toIp(n), servers: users })),
      conflicts,
      grid,
      // The next address to give out directly in this block: never one inside a child block
      nextFree: this.firstFree(
        s.block,
        byAddr,
        seen,
        gw,
        active,
        children.map((c) => c.block),
      ),
      // Who answers on the network (ARP), newest address order; a MAC is matched to a server where its cards are known
      neighbors: [...active]
        .sort(([x], [y]) => x - y)
        .map(([n, rows]) => {
          const byMac = new Map<string, Neighbor[]>();
          for (const r of rows) byMac.set(r.mac, [...(byMac.get(r.mac) ?? []), r]);
          const a = byAddr.get(n);
          return {
            address: toIp(n),
            recorded: a ? { status: a.status, asset: a.asset, customer: a.customerId ? (customerName.get(a.customerId) ?? null) : null, description: a.description } : null,
            onServers: seen.get(n) ?? [],
            macs: [...byMac].map(([mac, rs]) => ({
              mac,
              vendor: macVendor(mac),
              server: macs.get(mac) ?? null,
              lastSeenAt: new Date(Math.max(...rs.map((r) => r.lastSeenAt.getTime()))),
              sources: rs.map((r) => ({ kind: r.source, name: r.sourceName, interface: r.interface, vlan: r.vlan, lastSeenAt: r.lastSeenAt })),
            })),
          };
        }),
    };
  }

  private firstFree(c: Cidr, byAddr: Map<number, unknown>, seen: Map<number, unknown>, gw: number | null, active: Map<number, unknown> = new Map(), excluded: Cidr[] = []) {
    const taken = new Set<number>([...byAddr.keys(), ...seen.keys(), ...active.keys(), ...(gw !== null ? [gw] : [])]);
    const n = nextFree(c, taken, excluded);
    return n === null ? null : toIp(n);
  }

  /**
   * Adds a block. Inside an existing block it becomes that block's child (the smallest one that contains it);
   * existing blocks inside it become its children (two CIDR blocks are always nested or disjoint).
   * Addresses the parent recorded in the new range move down to the new block.
   */
  async create(orgId: string, dto: SubnetInput & { cidr: string }, actor: Actor) {
    await this.access.assertUnrestricted();
    const c = parseCidr(dto.cidr);
    if (!c) throw new BadRequestException('Write the block like 163.227.190.0/24 (prefix /8 to /32)');
    const existing = await this.blocks(orgId);
    if (existing.some((e) => e.block.network === c.network && e.block.prefix === c.prefix)) throw new ConflictException(`${cidrText(c)} is already managed`);
    const containers = existing.filter((e) => within(c, e.block)).sort(smallestFirst);
    const parent = containers[0] ?? null;
    this.checkGateway(c, dto.gateway);
    const s = await this.prisma.subnet.create({
      data: {
        organizationId: orgId,
        cidr: cidrText(c),
        parentId: parent?.id ?? null,
        ...this.fields(dto),
        // A child is scanned as part of its parent unless asked otherwise
        scanEnabled: dto.scanEnabled ?? !parent,
      },
    });
    // Blocks inside the new one that hung directly under the same parent now hang under it
    const adopted = existing.filter((e) => within(e.block, c) && (e.parentId ?? null) === (parent?.id ?? null)).map((e) => e.id);
    if (adopted.length) await this.prisma.subnet.updateMany({ where: { id: { in: adopted } }, data: { parentId: s.id } });
    const moved = await this.moveDown(
      containers.map((x) => x.id),
      s.id,
      c,
    );
    await this.audit.log({ orgId, userId: actor.sub, action: 'SUBNET_CREATE', resource: 'subnet', resourceId: s.id, newValue: { cidr: s.cidr, parent: parent?.cidr ?? null, adopted: adopted.length, moved } });
    return s;
  }

  /** Recorded addresses of the given blocks that fall inside `c` move to block `toId`. */
  private async moveDown(fromIds: string[], toId: string, c: Cidr) {
    if (!fromIds.length) return 0;
    const rows = await this.prisma.ipAllocation.findMany({ where: { subnetId: { in: fromIds } }, select: { id: true, address: true } });
    const ids = rows.filter((r) => contains(c, toInt(r.address) ?? -1)).map((r) => r.id);
    if (!ids.length) return 0;
    return (await this.prisma.ipAllocation.updateMany({ where: { id: { in: ids } }, data: { subnetId: toId } })).count;
  }

  /**
   * Splits a block into children of the given prefix (a /16 into /24s). A range an existing block already covers
   * is left alone; smaller blocks inside a new child move under that child.
   */
  async split(id: string, orgId: string, prefix: number, actor: Actor) {
    await this.access.assertUnrestricted();
    const s = await this.own(id, orgId);
    if (!Number.isInteger(prefix) || prefix <= s.block.prefix || prefix > 30) throw new BadRequestException(`Choose a prefix longer than /${s.block.prefix}, up to /30`);
    if (prefix - s.block.prefix > MAX_SPLIT_BITS) throw new BadRequestException(`That makes ${2 ** (prefix - s.block.prefix)} blocks; split into at most ${2 ** MAX_SPLIT_BITS} at a time (e.g. /${s.block.prefix + MAX_SPLIT_BITS}), then split those`);
    const existing = (await this.blocks(orgId)).filter((e) => e.id !== s.id && within(e.block, s.block));
    const parts = splitCidr(s.block, prefix).filter((p) => !existing.some((e) => within(p, e.block)));
    if (!parts.length) throw new ConflictException('Every range is already covered by a child block');
    const gw = s.gateway ? toInt(s.gateway) : null;
    await this.prisma.subnet.createMany({
      data: parts.map((p) => ({
        organizationId: orgId,
        cidr: cidrText(p),
        parentId: s.id,
        vlan: s.vlan,
        purpose: s.purpose,
        location: s.location,
        // The parent's gateway stays marked in the child that holds it
        gateway: gw !== null && contains(p, gw) ? s.gateway : null,
        scanEnabled: false,
        scanEveryHours: s.scanEveryHours,
        autoImport: s.autoImport,
      })),
    });
    const created = await this.prisma.subnet.findMany({ where: { parentId: s.id, cidr: { in: parts.map(cidrText) } }, select: { id: true, cidr: true } });
    let moved = 0;
    for (const ch of created) {
      const c = parseCidr(ch.cidr)!;
      // Blocks that hung directly under this one and sit inside the new child now hang under the child
      const adopted = existing.filter((e) => e.parentId === s.id && within(e.block, c)).map((e) => e.id);
      if (adopted.length) await this.prisma.subnet.updateMany({ where: { id: { in: adopted } }, data: { parentId: ch.id } });
      moved += await this.moveDown([s.id], ch.id, c);
    }
    await this.audit.log({ orgId, userId: actor.sub, action: 'SUBNET_SPLIT', resource: 'subnet', resourceId: id, newValue: { prefix, created: created.length, moved } });
    return { created: created.length, moved };
  }

  async update(id: string, orgId: string, dto: SubnetInput, actor: Actor) {
    await this.access.assertUnrestricted();
    const s = await this.own(id, orgId);
    if (dto.gateway !== undefined) this.checkGateway(s.block, dto.gateway);
    if (dto.gateway && (await this.prisma.ipAllocation.findFirst({ where: { organizationId: orgId, address: dto.gateway.trim() } }))) throw new ConflictException('That address is already given out');
    const u = await this.prisma.subnet.update({ where: { id }, data: this.fields(dto) });
    await this.audit.log({ orgId, userId: actor.sub, action: 'SUBNET_UPDATE', resource: 'subnet', resourceId: id, newValue: { ...dto } });
    return u;
  }

  /** Removes a block. Its children move up to its parent, and so do its recorded addresses when it has one. */
  async remove(id: string, orgId: string, actor: Actor) {
    await this.access.assertUnrestricted();
    const s = await this.own(id, orgId);
    const children = await this.prisma.subnet.updateMany({ where: { parentId: id }, data: { parentId: s.parentId } });
    const kept = s.parentId ? (await this.prisma.ipAllocation.updateMany({ where: { subnetId: id }, data: { subnetId: s.parentId } })).count : 0;
    await this.prisma.subnet.delete({ where: { id } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'SUBNET_DELETE', resource: 'subnet', resourceId: id, oldValue: { cidr: s.cidr, childrenMovedUp: children.count, addressesMovedUp: kept } });
    return { deleted: true };
  }

  /**
   * Gives an address (or the first free one) to a server and/or customer, or holds it back. An address inside a
   * child block is recorded in that child; "first free" in a parent skips its children.
   */
  async allocate(id: string, orgId: string, dto: { address?: string; assetId?: string; customerId?: string; status?: 'ASSIGNED' | 'RESERVED'; description?: string }, actor: Actor) {
    await this.access.assertUnrestricted();
    let s = await this.own(id, orgId);
    const [servers, neigh, macs, allocs, blocks] = await Promise.all([this.servers(orgId), this.neighbors(orgId), this.serverMacs(orgId), this.allocations(orgId), this.blocks(orgId)]);
    const children = this.descendants(blocks, s).filter((b) => b.parentId === s.id);

    let n: number | null;
    if (dto.address) {
      n = toInt(dto.address);
      if (n === null || !contains(s.block, n)) throw new BadRequestException(`${dto.address} is not an address of ${s.cidr}`);
      const target = this.mostSpecific(this.descendants(blocks, s), n);
      if (target) s = await this.own(target.id, orgId);
    } else {
      const gw = s.gateway ? toInt(s.gateway) : null;
      const taken = new Set<number>([...this.recordedIn(s.block, allocs).keys(), ...this.seen(s.block, servers).keys(), ...this.activeIn(s.block, neigh).keys(), ...(gw !== null ? [gw] : [])]);
      n = nextFree(
        s.block,
        taken,
        children.map((c) => c.block),
      );
      if (n === null) throw new ConflictException(children.length ? 'No free address left outside the child blocks; give one inside a child' : 'No free address left in this block');
    }
    const gw = s.gateway ? toInt(s.gateway) : null;
    const r = usableRange(s.block);
    if (n < r.first || n > r.last) throw new BadRequestException(`${toIp(n)} is not a usable address of ${s.cidr}`);
    if (n === gw) throw new ConflictException('That is the gateway');
    if (this.recordedIn(s.block, allocs).has(n)) throw new ConflictException('That address is already given out');
    const seen = this.seen(s.block, servers);
    const users = seen.get(n) ?? [];
    if (users.some((u) => u.id !== dto.assetId)) throw new ConflictException(`That address is set on ${users.map((u) => u.hostname).join(', ')}`);
    // Something answers on it that is not the server it is being given to
    const arp = this.activeIn(s.block, neigh).get(n) ?? [];
    if (dto.address && !users.length && arp.length && !arp.some((x) => macs.get(x.mac)?.id === dto.assetId)) {
      const who = macs.get(arp[0].mac)?.hostname;
      throw new ConflictException(`${toIp(n)} answers on the network from ${who ? `${who} (${arp[0].mac})` : `MAC ${arp[0].mac}, an unknown device`}`);
    }
    if (dto.assetId && !(await this.prisma.asset.findFirst({ where: { id: dto.assetId, organizationId: orgId }, select: { id: true } }))) throw new BadRequestException('Server not found');
    if (dto.customerId && !(await this.prisma.customer.findFirst({ where: { id: dto.customerId, organizationId: orgId }, select: { id: true } }))) throw new BadRequestException('Customer not found');

    try {
      const a = await this.prisma.ipAllocation.create({
        data: {
          organizationId: orgId,
          subnetId: s.id,
          address: toIp(n),
          status: dto.status === 'RESERVED' ? 'RESERVED' : 'ASSIGNED',
          assetId: dto.assetId || null,
          customerId: dto.customerId || null,
          description: dto.description?.trim() || null,
        },
      });
      await this.audit.log({ orgId, userId: actor.sub, action: 'IP_ALLOCATE', resource: dto.assetId ? 'asset' : 'subnet', resourceId: dto.assetId ?? s.id, newValue: { address: a.address, status: a.status, customerId: a.customerId, subnet: s.cidr } });
      return a;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ConflictException('That address was just given out; try again');
      throw e;
    }
  }

  /** Releases a recorded address; the path's block may be the one that holds it or any block above it. */
  async release(id: string, allocationId: string, orgId: string, actor: Actor) {
    await this.access.assertUnrestricted();
    const s = await this.own(id, orgId);
    const a = await this.prisma.ipAllocation.findFirst({ where: { id: allocationId, organizationId: orgId } });
    if (!a || !contains(s.block, toInt(a.address) ?? -1)) throw new NotFoundException('Address not found');
    await this.prisma.ipAllocation.delete({ where: { id: a.id } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'IP_RELEASE', resource: a.assetId ? 'asset' : 'subnet', resourceId: a.assetId ?? a.subnetId, oldValue: { address: a.address } });
    return { released: true };
  }

  /** Records the addresses already set on servers in this block (outside its children), each to its server. Double-used ones are left out. */
  async recordSeen(id: string, orgId: string, actor: Actor) {
    await this.access.assertUnrestricted();
    const s = await this.own(id, orgId);
    const [servers, allocs, blocks] = await Promise.all([this.servers(orgId), this.allocations(orgId), this.blocks(orgId)]);
    const inside = this.descendants(blocks, s);
    const existing = this.recordedIn(s.block, allocs);
    const gw = s.gateway ? toInt(s.gateway) : null;
    const rows = [...this.seen(s.block, servers)]
      .filter(([n, users]) => users.length === 1 && n !== gw && !existing.has(n) && !inside.some((b) => contains(b.block, n)))
      .map(([n, users]) => ({ organizationId: orgId, subnetId: id, address: toIp(n), status: 'ASSIGNED', assetId: users[0].id, description: users[0].role === 'bmc' ? 'BMC' : null, auto: true }));
    const r = await this.prisma.ipAllocation.createMany({ data: rows, skipDuplicates: true });
    await this.audit.log({ orgId, userId: actor.sub, action: 'IP_RECORD_SEEN', resource: 'subnet', resourceId: id, newValue: { count: r.count } });
    return { recorded: r.count };
  }

  // ── Unknown devices ────────────────────────────────────────────────────────

  /**
   * What answers on the network with no server behind it: fresh ARP entries whose address is not recorded, not
   * set on any device, not a gateway, and whose MAC is not a known network card of a server. With the maker from
   * the MAC prefix and the latest scan result for the address, when there is one.
   */
  async unknownDevices(orgId: string) {
    await this.access.assertUnrestricted();
    const [blocks, allocs, servers, neigh, macs] = await Promise.all([this.prisma.subnet.findMany({ where: { organizationId: orgId }, select: { id: true, cidr: true, name: true, purpose: true, gateway: true } }), this.allocations(orgId), this.servers(orgId), this.neighbors(orgId), this.serverMacs(orgId)]);
    const parsed = blocks.map((b) => ({ ...b, block: parseCidr(b.cidr)! })).filter((b) => b.block);
    const recorded = new Set(allocs.map((a) => toInt(a.address)));
    const onDevices = new Set(servers.flatMap((s) => [s.ipAddress, s.ipmiAddress]).map((a) => (a ? toInt(a) : null)));
    const gateways = new Set(blocks.map((b) => (b.gateway ? toInt(b.gateway) : null)));
    const byAddress = new Map<number, Neighbor[]>();
    for (const r of neigh) {
      const n = toInt(r.address);
      if (n === null || recorded.has(n) || onDevices.has(n) || gateways.has(n)) continue;
      byAddress.set(n, [...(byAddress.get(n) ?? []), r]);
    }
    const unknown = [...byAddress].filter(([, rows]) => !rows.some((r) => macs.has(r.mac))).sort(([x], [y]) => x - y);
    const scans = unknown.length
      ? await this.prisma.discoveryResult.findMany({
          where: { job: { organizationId: orgId }, ipAddress: { in: unknown.map(([n]) => toIp(n)) } },
          orderBy: { createdAt: 'desc' },
          select: { ipAddress: true, hostname: true, detectedType: true, vendor: true, model: true, openPorts: true, rawData: true, isOnline: true, createdAt: true },
        })
      : [];
    const latestScan = new Map<string, (typeof scans)[number]>();
    for (const r of scans) if (!latestScan.has(r.ipAddress)) latestScan.set(r.ipAddress, r);

    return unknown.map(([n, rows]) => {
      const address = toIp(n);
      const byMac = new Map<string, Neighbor[]>();
      for (const r of rows) byMac.set(r.mac, [...(byMac.get(r.mac) ?? []), r]);
      const sub = this.mostSpecific(parsed, n);
      const scan = latestScan.get(address);
      const raw = (scan?.rawData ?? {}) as { family?: string; confidence?: string };
      return {
        address,
        subnet: sub ? { id: sub.id, cidr: sub.cidr, name: sub.name, purpose: sub.purpose } : null,
        firstSeenAt: new Date(Math.min(...rows.map((r) => r.lastSeenAt.getTime()))),
        lastSeenAt: new Date(Math.max(...rows.map((r) => r.lastSeenAt.getTime()))),
        macs: [...byMac].map(([mac, rs]) => ({
          mac,
          vendor: macVendor(mac),
          lastSeenAt: new Date(Math.max(...rs.map((r) => r.lastSeenAt.getTime()))),
          sources: rs.map((r) => ({ kind: r.source, name: r.sourceName, interface: r.interface, vlan: r.vlan, lastSeenAt: r.lastSeenAt })),
        })),
        scan: scan ? { type: scan.detectedType, family: raw.family ?? null, confidence: raw.confidence ?? null, vendor: scan.vendor, model: scan.model, hostname: scan.hostname, openPorts: scan.openPorts, online: scan.isOnline, at: scan.createdAt } : null,
      };
    });
  }

  /**
   * Adds an unknown device to Servers (as "discovered", for a person to complete) and records its address.
   * A BMC type, or a server in a BMC/management block, gets the address as its BMC address.
   */
  async addUnknown(orgId: string, dto: UnknownAddInput, actor: Actor) {
    await this.access.assertUnrestricted();
    const address = dto.address.trim();
    const n = toInt(address);
    if (n === null) throw new BadRequestException('Not an IPv4 address');
    const taken = await this.prisma.asset.findFirst({ where: { organizationId: orgId, OR: [{ ipAddress: address }, { ipmiAddress: address }] }, select: { id: true, hostname: true } });
    if (taken) throw new ConflictException(`${address} is already on ${taken.hostname ?? 'a device'}`);
    const blocks = await this.prisma.subnet.findMany({ where: { organizationId: orgId }, select: { id: true, cidr: true, purpose: true } });
    const sub = this.mostSpecific(
      blocks.map((b) => ({ ...b, block: parseCidr(b.cidr)! })).filter((b) => b.block),
      n,
    );
    const mac = dto.mac?.trim().toLowerCase() || null;
    const vendor = mac ? macVendor(mac) : null;
    const maker = vendor && !vendor.startsWith('virtual') ? vendor : null;
    const scan = await this.prisma.discoveryResult.findFirst({ where: { job: { organizationId: orgId }, ipAddress: address }, orderBy: { createdAt: 'desc' }, select: { hostname: true, vendor: true, model: true, rawData: true } });
    const isBmc = BMC_TYPES.has(dto.type) || (dto.type === 'SERVER' && (sub?.purpose === 'ipmi' || sub?.purpose === 'management'));
    const agents = isPrivateAddress(address) ? await this.prisma.agent.findMany({ where: { organizationId: orgId }, select: { id: true, allowedNetworks: true } }) : [];
    const agentId = agentForAddress(agents, address)?.id;
    const family = (scan?.rawData as { family?: string } | null)?.family;
    const asset = await this.prisma.asset.create({
      data: {
        organizationId: orgId,
        hostname: dto.hostname?.trim() || scan?.hostname || `${family ?? scan?.vendor ?? maker ?? 'Device'} ${address}`,
        assetType: dto.type as never,
        ipAddress: address,
        ...(isBmc && { ipmiAddress: address }),
        ...(mac && { macAddress: mac }),
        vendor: scan?.vendor ?? maker ?? undefined,
        model: scan?.model ?? undefined,
        ...(agentId && { agentId }),
        // Not "Online" until IronWatch has read it with a login
        status: 'UNKNOWN',
        tags: ['discovered'],
        discoveredAt: new Date(),
        notes: `Added from IP addresses → Unknown devices: answered on the network${mac ? ` from ${mac}` : ''}${maker ? ` (${maker})` : ''}.`,
      },
    });
    if (sub) {
      await this.prisma.ipAllocation
        .create({ data: { organizationId: orgId, subnetId: sub.id, address, status: 'ASSIGNED', assetId: asset.id, description: isBmc ? 'BMC' : null, auto: true } })
        .catch((e) => {
          if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
        });
    }
    await this.audit.log({ orgId, userId: actor.sub, action: 'CREATE', resource: 'asset', resourceId: asset.id, newValue: { hostname: asset.hostname, ipAddress: address, assetType: asset.assetType, from: 'unknown-device' } });
    return { assetId: asset.id, hostname: asset.hostname };
  }

  /** Records an unknown device's address as known (a switch management port, a customer's own box…) without adding a server. */
  async recordUnknown(orgId: string, dto: UnknownRecordInput, actor: Actor) {
    await this.access.assertUnrestricted();
    const address = dto.address.trim();
    const n = toInt(address);
    if (n === null) throw new BadRequestException('Not an IPv4 address');
    const sub = this.mostSpecific(await this.blocks(orgId), n);
    if (!sub) throw new BadRequestException(`No managed block contains ${address}; add its block first`);
    const r = usableRange(sub.block);
    if (n < r.first || n > r.last) throw new BadRequestException(`${address} is the network or broadcast address of ${sub.cidr}`);
    if (sub.gateway && toInt(sub.gateway) === n) throw new ConflictException('That is the gateway');
    if (await this.prisma.ipAllocation.findFirst({ where: { organizationId: orgId, address }, select: { id: true } })) throw new ConflictException('That address is already recorded');
    if (dto.customerId && !(await this.prisma.customer.findFirst({ where: { id: dto.customerId, organizationId: orgId }, select: { id: true } }))) throw new BadRequestException('Customer not found');
    const a = await this.prisma.ipAllocation.create({
      data: { organizationId: orgId, subnetId: sub.id, address, status: dto.status === 'ASSIGNED' ? 'ASSIGNED' : 'RESERVED', customerId: dto.customerId || null, description: dto.description?.trim() || 'Known device (not managed here)' },
    });
    await this.audit.log({ orgId, userId: actor.sub, action: 'IP_ALLOCATE', resource: 'subnet', resourceId: sub.id, newValue: { address, status: a.status, customerId: a.customerId, from: 'unknown-device' } });
    return a;
  }

  // ── Automatic bookkeeping ──────────────────────────────────────────────────

  @Timeout(45_000)
  autoRecordSoon() {
    return this.autoRecord();
  }

  /**
   * Every block: an address set on exactly one server (IP or BMC) and not recorded is recorded to that server,
   * in the smallest block that contains it; an address recorded this way whose server no longer has it, or that
   * now falls inside a child block, is released (the child records it on the next pass). Hand-recorded addresses
   * are never touched, and an address two servers claim is left for a person (it shows as a conflict).
   */
  @Interval(10 * 60_000)
  @Tracked('IP addresses: record addresses set on servers', 'every 10 min')
  async autoRecord() {
    if (this.recording) return;
    this.recording = true;
    try {
      const subnets = (await this.prisma.subnet.findMany({ include: { allocations: { select: { id: true, address: true, assetId: true, auto: true } } } })).map((s) => ({ ...s, block: parseCidr(s.cidr)! })).filter((s) => s.block);
      const serversByOrg = new Map<string, Server[]>();
      let recorded = 0;
      let released = 0;
      for (const s of subnets) {
        let servers = serversByOrg.get(s.organizationId);
        if (!servers) serversByOrg.set(s.organizationId, (servers = await this.servers(s.organizationId)));
        const inside = this.descendants(
          subnets.filter((x) => x.organizationId === s.organizationId),
          s,
        );
        const inChild = (n: number) => inside.some((b) => contains(b.block, n));
        const seen = this.seen(s.block, servers);
        const gw = s.gateway ? toInt(s.gateway) : null;
        const existing = new Set(s.allocations.map((a) => toInt(a.address)));
        const rows = [...seen]
          .filter(([n, users]) => users.length === 1 && n !== gw && !existing.has(n) && !inChild(n))
          .map(([n, users]) => ({ organizationId: s.organizationId, subnetId: s.id, address: toIp(n), status: 'ASSIGNED', assetId: users[0].id, description: users[0].role === 'bmc' ? 'BMC' : null, auto: true }));
        if (rows.length) recorded += (await this.prisma.ipAllocation.createMany({ data: rows, skipDuplicates: true })).count;
        const stale = s.allocations.filter((a) => a.auto && (inChild(toInt(a.address)!) || !(seen.get(toInt(a.address)!) ?? []).some((u) => u.id === a.assetId))).map((a) => a.id);
        if (stale.length) released += (await this.prisma.ipAllocation.deleteMany({ where: { id: { in: stale } } })).count;
      }
      if (recorded || released) this.logger.log(`IP addresses: ${recorded} recorded from servers, ${released} released (the server no longer has the address, or a child block holds it now)`);
      return { recorded, released };
    } finally {
      this.recording = false;
    }
  }

  /** Stores what one source (a switch's ARP table, a DC agent's ARP cache) sees right now. */
  async storeNeighbors(orgId: string, source: 'switch' | 'agent', sourceId: string, sourceName: string | null, entries: NeighborEntry[]) {
    const now = new Date();
    const unique = new Map<string, NeighborEntry>();
    for (const e of entries) unique.set(`${e.address} ${e.mac}`, e);
    const rows = [...unique.values()];
    for (let i = 0; i < rows.length; i += 200) {
      await this.prisma.$transaction(
        rows.slice(i, i + 200).map((e) =>
          this.prisma.ipNeighbor.upsert({
            where: { organizationId_address_mac_source_sourceId: { organizationId: orgId, address: e.address, mac: e.mac, source, sourceId } },
            create: { organizationId: orgId, address: e.address, mac: e.mac, source, sourceId, sourceName, interface: e.interface, vlan: e.vlan, firstSeenAt: now, lastSeenAt: now },
            update: { sourceName, interface: e.interface, vlan: e.vlan, lastSeenAt: now },
          }),
        ),
      );
    }
    return rows.length;
  }

  /** Every connected DC agent (1.3+) reports the ARP cache of its machine for its networks. */
  @Interval(5 * 60_000)
  @Tracked('IP addresses: ARP caches of DC agents', 'every 5 min')
  async pollAgentArp() {
    for (const a of this.tunnel.online()) {
      try {
        const entries = await this.tunnel.readArp(a.agentId);
        if (entries === null) continue; // offline, or an agent before 1.3
        await this.storeNeighbors(a.orgId, 'agent', a.agentId, a.name, fromAgentArp(entries));
      } catch (e) {
        this.logger.warn(`ARP from DC agent "${a.name}": ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  @Cron('0 50 3 * * *')
  @Tracked('IP addresses: forget ARP entries after 30 days', 'daily')
  async pruneNeighbors() {
    await this.prisma.ipNeighbor.deleteMany({ where: { lastSeenAt: { lt: new Date(Date.now() - NEIGHBOR_KEEP_DAYS * 86_400_000) } } });
  }

  /** Addresses given to one server (for its page). */
  async forAsset(assetId: string, orgId: string) {
    const asset = await this.prisma.asset.findFirst({ where: { id: assetId, organizationId: orgId }, select: { id: true, customerId: true, datacenter: true, rack: true, tags: true, suspendedAt: true } });
    if (!asset) throw new NotFoundException('Asset not found');
    await this.access.assertVisible(asset);
    const rows = await this.prisma.ipAllocation.findMany({ where: { assetId, organizationId: orgId }, include: { subnet: { select: { id: true, cidr: true, gateway: true, vlan: true, name: true } } } });
    return rows.map((r) => ({ id: r.id, address: r.address, status: r.status, description: r.description, subnet: r.subnet, prefix: Number(r.subnet.cidr.split('/')[1]) })).sort((a, b) => toInt(a.address)! - toInt(b.address)!);
  }

  private checkGateway(c: Cidr, gateway: string | null | undefined) {
    if (!gateway?.trim()) return;
    const n = toInt(gateway);
    const r = usableRange(c);
    if (n === null || n < r.first || n > r.last) throw new BadRequestException(`Gateway must be a usable address of ${cidrText(c)}`);
  }

  private fields(d: SubnetInput) {
    return {
      name: blank(d.name),
      gateway: blank(d.gateway),
      purpose: blank(d.purpose),
      location: blank(d.location),
      notes: blank(d.notes),
      ...(d.vlan !== undefined && { vlan: d.vlan }),
      ...(d.scanEnabled !== undefined && { scanEnabled: d.scanEnabled }),
      ...(d.scanEveryHours !== undefined && { scanEveryHours: d.scanEveryHours }),
      ...(d.autoImport !== undefined && { autoImport: d.autoImport }),
    };
  }
}
