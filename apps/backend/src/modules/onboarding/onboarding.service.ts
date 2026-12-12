import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { impliedAddresses } from '../../common/utils/bmc-host';
import { AssetType, CredentialType, Prisma } from '@prisma/client';
import axios from 'axios';
import * as https from 'https';
import { isIP } from 'net';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';
import { assertDirectBmcAllowed } from '../../common/utils/network-policy';
import { bmcLookup, pinToBmc, verifyTls } from '../../common/utils/bmc-http';
import { AssetsService } from '../assets/assets.service';
import { CredentialsService } from '../assets/credentials.service';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import type { SwitchPort } from '../switches/arista';

export const INVENTORY_STATUSES = ['AVAILABLE', 'IN_USE', 'RESERVED', 'FAULTY', 'DECOMMISSIONED'] as const;

export interface OnboardInput {
  name: string;
  type: AssetType;
  datacenter?: string;
  vendor?: string;
  model?: string;
  serialNumber?: string;
  inventoryStatus?: string;
  customerId?: string;
  rack?: string;
  rackUnit?: string;
  heightU?: number;
  ipAddress?: string;
  additionalIps?: string[];
  fqdn?: string;
  macAddress?: string;
  gateway?: string;
  netmask?: string;
  osType?: string;
  agentId?: string;
  switchId?: string;
  switchPort?: string;
  serverPort?: string;
  pduId?: string;
  pduOutlet?: string;
  bmcAddress?: string;
  bmcType?: 'REDFISH' | 'IPMI';
  bmcUsername?: string;
  bmcPassword?: string;
  bmcPort?: number;
}

export interface BmcTestInput {
  address: string;
  agentId?: string;
  type: 'REDFISH' | 'IPMI';
  username: string;
  password: string;
  port?: number;
}

/**
 * Adding a device in one go, like the EasyDCIM wizard: details, rack position, network, switch port, PDU outlet
 * and BMC login. Also: test a BMC login before saving, and the cables recorded by hand.
 */
@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly assets: AssetsService,
    private readonly credentials: CredentialsService,
    private readonly tunnel: AgentTunnelService,
  ) {}

  private async target(orgId: string, id: string, kind: 'SWITCH' | 'PDU') {
    const t = await this.prisma.asset.findFirst({ where: { id, organizationId: orgId }, select: { id: true, assetType: true, hostname: true } });
    if (!t) throw new BadRequestException(kind === 'SWITCH' ? 'Switch not found' : 'PDU not found');
    if (kind === 'SWITCH' && t.assetType !== 'SWITCH') throw new BadRequestException(`${t.hostname ?? 'That device'} is not a switch`);
    if (kind === 'PDU' && t.assetType !== 'PDU') throw new BadRequestException(`${t.hostname ?? 'That device'} is not a PDU`);
    return t;
  }

  async onboard(orgId: string, userId: string, d: OnboardInput) {
    await this.access.assertUnrestricted();
    if (d.inventoryStatus && !(INVENTORY_STATUSES as readonly string[]).includes(d.inventoryStatus)) throw new BadRequestException('Unknown inventory status');
    if (d.switchId && !d.switchPort?.trim()) throw new BadRequestException('Choose the switch port');
    if (d.pduId && !d.pduOutlet?.trim()) throw new BadRequestException('Choose the PDU outlet');
    if (d.bmcPassword && !d.bmcAddress) throw new BadRequestException('Enter the BMC address for the login');
    // Check the links before anything is saved
    if (d.customerId && !(await this.prisma.customer.findFirst({ where: { id: d.customerId, organizationId: orgId }, select: { id: true } }))) throw new BadRequestException('Customer not found');
    if (d.switchId) await this.target(orgId, d.switchId, 'SWITCH');
    if (d.pduId) await this.target(orgId, d.pduId, 'PDU');
    // A device named by its IP ("10.12.14.153") is reached at that IP
    const addresses = impliedAddresses({ hostname: d.name.trim(), ipAddress: d.ipAddress?.trim() || undefined, ipmiAddress: d.bmcAddress?.trim() || undefined });
    if (addresses.ipmiAddress) {
      const dupe = await this.prisma.asset.findFirst({ where: { organizationId: orgId, ipmiAddress: addresses.ipmiAddress }, select: { hostname: true } });
      if (dupe) throw new BadRequestException(`BMC ${addresses.ipmiAddress} is already in IronWatch as ${dupe.hostname ?? 'another device'}`);
    }

    const asset = await this.assets.create(
      orgId,
      {
        hostname: d.name.trim(),
        type: d.type,
        ipAddress: addresses.ipAddress,
        ipmiAddress: addresses.ipmiAddress,
        agentId: d.agentId || undefined,
        vendor: d.vendor?.trim() || undefined,
        model: d.model?.trim() || undefined,
        serialNumber: d.serialNumber?.trim() || undefined,
        macAddress: d.macAddress?.trim() || undefined,
        datacenter: d.datacenter?.trim() || undefined,
        rack: d.rack?.trim() || undefined,
        rackUnit: d.rackUnit?.trim() || undefined,
        heightU: d.heightU ?? undefined,
      },
      userId,
    );

    try {
      const network = {
        ...(d.additionalIps?.length && { additionalIps: d.additionalIps }),
        ...(d.fqdn && { fqdn: d.fqdn.trim() }),
        ...(d.gateway && { gateway: d.gateway.trim() }),
        ...(d.netmask && { netmask: d.netmask.trim() }),
      };
      await this.prisma.asset.update({
        where: { id: asset.id },
        data: {
          ...(d.inventoryStatus && { inventoryStatus: d.inventoryStatus }),
          ...(d.customerId && { customerId: d.customerId }),
          ...(d.osType && { osType: d.osType.trim() }),
          ...(Object.keys(network).length && { metadata: { network } as Prisma.InputJsonValue }),
        },
      });
      if (d.bmcPassword) {
        await this.credentials.create(asset.id, {
          type: d.bmcType === 'IPMI' ? CredentialType.IPMI : CredentialType.REDFISH,
          username: d.bmcUsername?.trim(),
          password: d.bmcPassword,
          port: d.bmcPort ?? (d.bmcType === 'IPMI' ? 623 : 443),
          isDefault: true,
        });
      }
      if (d.switchId) await this.prisma.assetConnection.create({ data: { assetId: asset.id, kind: 'SWITCH', targetId: d.switchId, port: d.switchPort!.trim(), localPort: d.serverPort?.trim() || null } });
      if (d.pduId) await this.prisma.assetConnection.create({ data: { assetId: asset.id, kind: 'PDU', targetId: d.pduId, port: d.pduOutlet!.trim() } });
    } catch (err) {
      // All or nothing: a half-added device is worse than none
      await this.prisma.asset.delete({ where: { id: asset.id } }).catch(() => undefined);
      throw err;
    }
    this.logger.log(`Device ${d.name} added with the wizard (${asset.id})`);
    return { id: asset.id };
  }

  /** Tries a BMC login before the device is saved; nothing is stored. */
  async bmcTest(orgId: string, t: BmcTestInput) {
    await this.access.assertUnrestricted();
    const host = t.address.trim();
    if (t.type === 'IPMI') {
      return { ok: false, error: 'IPMI logins are checked after saving (they need ipmitool on the server). Most BMCs also speak Redfish: switch "Redfish support" on to test now.' };
    }
    let agentId: string | null = null;
    if (t.agentId) {
      const agent = await this.prisma.agent.findFirst({ where: { id: t.agentId, organizationId: orgId }, select: { id: true } });
      if (!agent) throw new BadRequestException('DC agent not found');
      if (!this.tunnel.isOnline(agent.id)) return { ok: false, error: 'The DC agent for this network is offline' };
      agentId = agent.id;
    } else {
      await assertDirectBmcAllowed(host);
    }
    const port = t.port ?? 443;
    const httpsAgent = agentId ? this.tunnel.httpsAgentFor(agentId) : new https.Agent({ rejectUnauthorized: verifyTls('REDFISH_VERIFY_SSL'), lookup: bmcLookup });
    // Pinned to the address being tested: the Systems link comes from the BMC, and "@other-host/..." or an
    // absolute URL in it must not carry the typed login anywhere else (IW-AUD-005)
    const baseUrl = `https://${isIP(host) === 6 ? `[${host}]` : host}:${port}/redfish/v1`;
    const client = pinToBmc(axios.create({ baseURL: baseUrl, auth: { username: t.username, password: t.password }, httpsAgent, proxy: false, timeout: 25_000, validateStatus: () => true }), baseUrl);
    const get = (path: string) => client.get(path);
    try {
      const systems = await get('/redfish/v1/Systems');
      if (systems.status === 401 || systems.status === 403) return { ok: false, error: 'The BMC refused the login: wrong username or password' };
      if (systems.status >= 400) return { ok: false, error: `The BMC answered HTTP ${systems.status}; is this a Redfish BMC?` };
      const first = (systems.data as { Members?: Array<{ '@odata.id'?: string }> }).Members?.[0]?.['@odata.id'];
      const sys = first ? ((await get(first)).data as Record<string, unknown>) : {};
      return {
        ok: true,
        vendor: (sys.Manufacturer as string) ?? null,
        model: (sys.Model as string) ?? null,
        serialNumber: (sys.SerialNumber as string) ?? null,
        powerState: (sys.PowerState as string) ?? null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: /timeout|ETIMEDOUT|EHOSTUNREACH|ECONNREFUSED/i.test(msg) ? `No answer from ${host}:${port}. Check the address${agentId ? '' : ', or choose the DC agent for that network'}.` : msg };
    }
  }

  /** Cables recorded by hand for one device, with the switch port's live state where IronWatch reads that switch. */
  async connections(orgId: string, assetId: string) {
    const a = await this.prisma.asset.findFirst({ where: { id: assetId, organizationId: orgId }, select: { id: true, customerId: true, datacenter: true, rack: true, tags: true } });
    if (!a) throw new NotFoundException('Asset not found');
    await this.access.assertVisible(a);
    const rows = await this.prisma.assetConnection.findMany({
      where: { assetId },
      include: { target: { select: { id: true, hostname: true, assetType: true, switchState: { select: { ports: true } } } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => {
      const live = ((r.target.switchState?.ports as unknown as SwitchPort[] | undefined) ?? []).find((p) => p.name === r.port);
      return {
        id: r.id,
        kind: r.kind,
        targetId: r.targetId,
        targetName: r.target.hostname,
        port: r.port,
        localPort: r.localPort,
        status: live?.status ?? null,
        speedMbps: live?.speedMbps ?? null,
      };
    });
  }

  async addConnection(orgId: string, assetId: string, c: { kind: 'SWITCH' | 'PDU'; targetId: string; port: string; localPort?: string }) {
    await this.access.assertUnrestricted();
    const a = await this.prisma.asset.findFirst({ where: { id: assetId, organizationId: orgId }, select: { id: true } });
    if (!a) throw new NotFoundException('Asset not found');
    await this.target(orgId, c.targetId, c.kind);
    try {
      return await this.prisma.assetConnection.create({ data: { assetId, kind: c.kind, targetId: c.targetId, port: c.port.trim(), localPort: c.localPort?.trim() || null } });
    } catch {
      throw new BadRequestException('This connection is already recorded');
    }
  }

  async removeConnection(orgId: string, id: string) {
    await this.access.assertUnrestricted();
    const r = await this.prisma.assetConnection.deleteMany({ where: { id, asset: { organizationId: orgId } } });
    if (!r.count) throw new NotFoundException('Connection not found');
    return { ok: true };
  }
}
