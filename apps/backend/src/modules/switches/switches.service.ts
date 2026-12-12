import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { bmcHostOf } from '../../common/utils/bmc-host';
import { Cron, Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import axios from 'axios';
import * as https from 'https';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';
import { Tracked } from '../../common/ops/ops-registry';
import { assertDirectBmcAllowed } from '../../common/utils/network-policy';
import { bmcLookup, verifyTls } from '../../common/utils/bmc-http';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { CredentialsService } from '../assets/credentials.service';
import type { HwInventory } from '../inventory/inventory.normalizer';
import { matchNeighbors, parseEnvironment, parsePorts, parseSystem, SwitchPort, SwitchSystem } from './arista';
import { IpamService } from '../ipam/ipam.service';
import { parseAristaArp } from '../ipam/neighbors';
import { buildTopology } from './topology';

const COMMANDS = ['show version', 'show interfaces status', 'show interfaces counters rates', 'show lldp neighbors detail'];
const ENV_COMMANDS = ['show environment temperature', 'show environment cooling', 'show environment power'];
const SAMPLE_SECONDS = 300;

/**
 * Network switches (Arista eAPI): every 5 minutes reads ports, LLDP neighbours, traffic and environment through the
 * switch's DC agent, links neighbours to servers, and keeps per-port traffic for graphs and monthly usage.
 */
@Injectable()
export class SwitchesService {
  private readonly logger = new Logger(SwitchesService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly credentials: CredentialsService,
    private readonly tunnel: AgentTunnelService,
    private readonly ipam: IpamService,
  ) {}

  /** JSON-RPC runCmds against one switch. */
  private async eapi(asset: { id: string; agentId: string | null; ipmiAddress: string | null; ipAddress: string | null }, cmds: string[]) {
    const cred = (await this.credentials.findByAsset(asset.id)).find((c) => c.type === 'EAPI');
    if (!cred) throw new BadRequestException('Add the switch\'s eAPI login under Credentials (type "Arista eAPI")');
    const host = bmcHostOf(asset);
    if (!host) throw new BadRequestException('The switch has no management address');
    if (!asset.agentId) await assertDirectBmcAllowed(host);
    const password = await this.credentials.decryptPassword(cred.id);
    const port = cred.port || 443;
    const res = await axios.post(
      `https://${host}:${port}/command-api`,
      { jsonrpc: '2.0', method: 'runCmds', params: { version: 1, cmds, format: 'json' }, id: 'ironwatch' },
      {
        auth: { username: cred.username ?? '', password },
        httpsAgent: asset.agentId ? this.tunnel.httpsAgentFor(asset.agentId) : new https.Agent({ rejectUnauthorized: verifyTls('REDFISH_VERIFY_SSL'), lookup: bmcLookup }),
        proxy: false,
        // The switch answers JSON-RPC itself: a redirect would take the login to another host
        maxRedirects: 0,
        timeout: 25_000,
      },
    );
    const body = res.data as { result?: unknown[]; error?: { message?: string; data?: Array<{ errors?: string[] }> } };
    if (body.error) throw new Error(body.error.data?.find((d) => d.errors?.length)?.errors?.[0] ?? body.error.message ?? 'eAPI error');
    return body.result ?? [];
  }

  /** Reads one switch now and stores the result. Errors are stored on the switch, not thrown, for the scheduler. */
  async collect(assetId: string) {
    const asset = await this.prisma.asset.findUniqueOrThrow({ where: { id: assetId }, select: { id: true, organizationId: true, agentId: true, ipmiAddress: true, ipAddress: true, status: true, hostname: true } });
    try {
      const [version, status, rates, lldp] = await this.eapi(asset, COMMANDS);
      // Environment commands differ between models; a failure there must not lose the port data
      const env = await this.eapi(asset, ENV_COMMANDS).catch(() => [] as unknown[]);
      // The switch's ARP table: which IP answers from which MAC, for the IP address pages
      const arp = await this.eapi(asset, ['show ip arp']).catch(() => null);
      if (arp) {
        await this.ipam.storeNeighbors(asset.organizationId, 'switch', assetId, asset.hostname, parseAristaArp(arp[0])).catch((e) => this.logger.warn(`Switch ${assetId}: ARP table not stored: ${e instanceof Error ? e.message : e}`));
      }
      const system = parseSystem(version);
      const ports = matchNeighbors(parsePorts(status, rates, lldp), await this.serverMacs(asset.organizationId));
      const environment = parseEnvironment(env[0], env[1], env[2]);
      const problem = environment.powerSupplies.some((p) => !p.ok) || environment.fans.some((f) => !f.ok) || environment.temperatures.some((t) => !t.ok);
      const now = new Date();
      await this.prisma.$transaction([
        this.prisma.switchState.upsert({
          where: { assetId },
          create: { assetId, collectedAt: now, system: system as unknown as Prisma.InputJsonValue, ports: ports as unknown as Prisma.InputJsonValue, environment: environment as unknown as Prisma.InputJsonValue, error: null },
          update: { collectedAt: now, system: system as unknown as Prisma.InputJsonValue, ports: ports as unknown as Prisma.InputJsonValue, environment: environment as unknown as Prisma.InputJsonValue, error: null },
        }),
        this.prisma.portSample.createMany({
          data: ports.filter((p) => p.status === 'up' && (p.inBps != null || p.outBps != null)).map((p) => ({ assetId, port: p.name, inBps: p.inBps ?? 0, outBps: p.outBps ?? 0, at: now })),
        }),
        this.prisma.asset.update({
          where: { id: assetId },
          data: {
            status: problem ? 'DEGRADED' : 'ONLINE',
            lastSeenAt: now,
            ...(system.serial && { serialNumber: system.serial }),
            ...(system.model && { model: system.model }),
          },
        }),
      ]);
      return { ok: true, ports: ports.length };
    } catch (err) {
      const message = axios.isAxiosError(err) ? (err.response ? `HTTP ${err.response.status}` : err.message) : err instanceof Error ? err.message : String(err);
      const unreachable = !axios.isAxiosError(err) || !err.response;
      await this.prisma.switchState.upsert({ where: { assetId }, create: { assetId, error: message }, update: { error: message } });
      if (unreachable) await this.prisma.asset.update({ where: { id: assetId }, data: { status: 'OFFLINE' } });
      this.logger.warn(`Switch ${assetId}: ${message}`);
      return { ok: false, error: message };
    }
  }

  /** MAC addresses of every server (its own and its network cards) for neighbour matching. */
  private async serverMacs(orgId: string) {
    const rows = await this.prisma.asset.findMany({
      where: { organizationId: orgId, assetType: { notIn: ['SWITCH', 'PDU', 'UPS'] } },
      select: { id: true, hostname: true, macAddress: true, hardwareInventory: { select: { data: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      hostname: r.hostname,
      macs: [r.macAddress, ...((r.hardwareInventory?.data as Partial<HwInventory> | undefined)?.network ?? []).map((n) => n.mac)].filter((m): m is string => !!m),
    }));
  }

  @Interval(SAMPLE_SECONDS * 1000)
  @Tracked('Switches: ports, traffic and health', 'every 5 min')
  async collectAll() {
    if (this.running) return;
    this.running = true;
    try {
      const switches = await this.prisma.asset.findMany({ where: { assetType: 'SWITCH', credentials: { some: { type: 'EAPI' } } }, select: { id: true } });
      for (const s of switches) await this.collect(s.id);
    } finally {
      this.running = false;
    }
  }

  @Cron('0 45 3 * * *')
  @Tracked('Switch traffic: delete after 40 days', 'daily')
  async prune() {
    await this.prisma.portSample.deleteMany({ where: { at: { lt: new Date(Date.now() - 40 * 86_400_000) } } });
  }

  // ── Reading ────────────────────────────────────────────────────────

  private async own(assetId: string, orgId: string) {
    const a = await this.prisma.asset.findFirst({ where: { id: assetId, organizationId: orgId }, select: { id: true, assetType: true, customerId: true, datacenter: true, rack: true, tags: true } });
    if (!a) throw new NotFoundException('Asset not found');
    await this.access.assertVisible(a);
    return a;
  }

  async state(assetId: string, orgId: string) {
    await this.own(assetId, orgId);
    const s = await this.prisma.switchState.findUnique({ where: { assetId } });
    const hasCredential = !!(await this.prisma.assetCredential.findFirst({ where: { assetId, type: 'EAPI' }, select: { id: true } }));
    return { hasCredential, state: s };
  }

  async traffic(assetId: string, orgId: string, port: string, hours: number) {
    await this.own(assetId, orgId);
    return this.prisma.portSample.findMany({
      where: { assetId, port, at: { gt: new Date(Date.now() - Math.min(hours, 24 * 40) * 3_600_000) } },
      select: { at: true, inBps: true, outBps: true },
      orderBy: { at: 'asc' },
    });
  }

  /** Data moved per port in a month (IST), from the 5-minute rates. */
  async usage(assetId: string, orgId: string, month: string) {
    await this.own(assetId, orgId);
    const m = /^(\d{4})-(\d{2})$/.exec(month);
    if (!m) throw new BadRequestException('Month must look like 2026-10');
    const ist = 5.5 * 3_600_000;
    const from = new Date(Date.UTC(+m[1], +m[2] - 1, 1) - ist);
    const to = new Date(Date.UTC(+m[1], +m[2], 1) - ist);
    const rows = await this.prisma.portSample.groupBy({ by: ['port'], where: { assetId, at: { gte: from, lt: to } }, _sum: { inBps: true, outBps: true }, _max: { inBps: true, outBps: true }, _count: true });
    const tb = (bpsSum: number | null) => Math.round((((bpsSum ?? 0) * SAMPLE_SECONDS) / 8 / 1e12) * 1000) / 1000;
    return rows.map((r) => ({ port: r.port, inTB: tb(r._sum.inBps), outTB: tb(r._sum.outBps), peakInBps: r._max.inBps, peakOutBps: r._max.outBps, samples: r._count })).sort((a, b) => b.inTB + b.outTB - (a.inTB + a.outTB));
  }

  /** Which switch ports a server is plugged into (from LLDP on the switches). */
  async connections(assetId: string, orgId: string) {
    await this.own(assetId, orgId);
    const states = await this.prisma.switchState.findMany({ where: { asset: { organizationId: orgId } }, select: { assetId: true, ports: true, asset: { select: { hostname: true } } } });
    const out: Array<{ switchId: string; switchName: string | null; port: string; status: string; speedMbps: number | null; vlan: number | null; serverPort: string | null }> = [];
    for (const s of states) {
      for (const p of (s.ports as unknown as SwitchPort[]) ?? []) {
        if (p.neighbor?.assetId === assetId) out.push({ switchId: s.assetId, switchName: s.asset.hostname, port: p.name, status: p.status, speedMbps: p.speedMbps, vlan: p.vlan, serverPort: p.neighbor.port });
      }
    }
    return out;
  }

  /** Network map of the servers the user may see: switches, links (LLDP + recorded cabling) and unknown neighbours. */
  async map(orgId: string) {
    const scope = await this.access.assetWhere();
    const switches = await this.prisma.asset.findMany({
      where: { organizationId: orgId, assetType: 'SWITCH', AND: [scope] },
      select: { id: true, hostname: true, status: true, model: true, datacenter: true, rack: true, switchState: { select: { collectedAt: true, error: true, ports: true, system: true } } },
      orderBy: { hostname: 'asc' },
    });
    const ids = switches.map((s) => s.id);
    const recorded = await this.prisma.assetConnection.findMany({ where: { kind: 'SWITCH', targetId: { in: ids } }, select: { assetId: true, targetId: true, port: true, localPort: true } });
    const { links, unknown } = buildTopology(
      switches.map((s) => ({
        id: s.id,
        hostname: s.hostname,
        status: s.status,
        model: s.model ?? (s.switchState?.system as unknown as SwitchSystem | undefined)?.model ?? null,
        datacenter: s.datacenter,
        rack: s.rack,
        collectedAt: s.switchState?.collectedAt ?? null,
        error: s.switchState?.error ?? null,
        ports: ((s.switchState?.ports as unknown as SwitchPort[] | undefined) ?? []),
      })),
      recorded,
    );
    // Devices at the other end, limited to what the user may see
    const targetIds = [...new Set(links.flatMap((l) => [l.targetId, l.mismatch?.recordedId].filter((x): x is string => !!x)))].filter((id) => !ids.includes(id));
    const devices = await this.prisma.asset.findMany({
      where: { id: { in: targetIds }, organizationId: orgId, AND: [scope] },
      select: { id: true, hostname: true, status: true, assetType: true, datacenter: true, rack: true, ipAddress: true },
    });
    const visible = new Set([...ids, ...devices.map((d) => d.id)]);
    return {
      switches: switches.map((s) => {
        const ports = (s.switchState?.ports as unknown as SwitchPort[] | undefined) ?? [];
        return {
          id: s.id,
          hostname: s.hostname,
          status: s.status,
          model: s.model,
          datacenter: s.datacenter,
          rack: s.rack,
          collectedAt: s.switchState?.collectedAt ?? null,
          error: s.switchState?.error ?? null,
          portsUp: ports.filter((p) => p.status === 'up').length,
          portsTotal: ports.length,
        };
      }),
      devices,
      links: links.filter((l) => visible.has(l.targetId)).map((l) => (l.mismatch?.recordedId && !visible.has(l.mismatch.recordedId) ? { ...l, mismatch: { ...l.mismatch, recordedId: null } } : l)),
      unknown,
    };
  }
}
