import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import * as https from 'https';
import { Prisma, ProxmoxVmType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';
import { CredentialsService } from '../assets/credentials.service';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { AccessService } from '../../common/access/access.service';
import { agentForAddress, assertDirectBmcAllowed, isPrivateAddress } from '../../common/utils/network-policy';
import { bmcLookup } from '../../common/utils/bmc-http';

export interface AddClusterDto {
  name: string;
  host: string;
  port?: number;
  username: string;
  password: string;
  realm?: string;
  verifySsl?: boolean;
}

export type VmAction = 'start' | 'stop' | 'shutdown' | 'reboot' | 'suspend' | 'resume';
const VM_ACTIONS: VmAction[] = ['start', 'stop', 'shutdown', 'reboot', 'suspend', 'resume'];

interface ProxmoxTicketAuth {
  ticket: string;
  csrfPreventionToken: string;
}

interface PveNode {
  node: string;
  status?: string;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  uptime?: number;
}

interface PveGuest {
  vmid: number;
  name?: string;
  status?: string;
  cpus?: number;
  cpu?: number;
  mem?: number;
  maxmem?: number;
  maxdisk?: number;
  uptime?: number;
  template?: number | boolean;
  tags?: string;
}

function errMsg(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { errors?: Record<string, string>; message?: string } | undefined;
    if (data?.errors) return Object.entries(data.errors).map(([k, v]) => `${k}: ${v}`).join(', ');
    return data?.message || err.message || fallback;
  }
  return err instanceof Error ? err.message : fallback;
}

@Injectable()
export class ProxmoxService {
  private readonly logger = new Logger(ProxmoxService.name);
  private readonly ticketCache = new Map<string, { auth: ProxmoxTicketAuth; expiresAt: Date }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentialsService: CredentialsService,
    private readonly tunnel: AgentTunnelService,
    private readonly access: AccessService,
  ) {}

  /**
   * Sockets for a cluster's API: through the DC agent whose networks hold its address, otherwise a
   * direct connection under the same private-address policy as BMCs, re-checked when the name is
   * resolved (IW-AUD-022). The cluster's "verify certificate" setting applies to direct connections.
   */
  private async transport(cluster: { apiUrl: string; verifySsl: boolean; organizationId: string }): Promise<https.Agent> {
    const host = new URL(cluster.apiUrl).hostname.replace(/^\[|\]$/g, '');
    if (isPrivateAddress(host)) {
      const agents = await this.prisma.agent.findMany({ where: { organizationId: cluster.organizationId }, select: { id: true, allowedNetworks: true } });
      const agent = agentForAddress(agents, host);
      if (agent) return this.tunnel.httpsAgentFor(agent.id);
    }
    await assertDirectBmcAllowed(host);
    return new https.Agent({ rejectUnauthorized: cluster.verifySsl, lookup: bmcLookup });
  }

  // ── Auth / client ──────────────────────────────────────────────────────────

  private async getClusterAuth(clusterId: string, orgId?: string) {
    const cluster = await this.prisma.proxmoxCluster.findFirst({
      where: { id: clusterId, ...(orgId && { organizationId: orgId }) },
      include: { nodes: { include: { asset: { include: { credentials: { where: { type: 'PROXMOX' } } } } } } },
    });
    if (!cluster) throw new NotFoundException('Proxmox cluster not found');

    const cred = cluster.nodes.flatMap((n) => n.asset.credentials)[0];
    if (!cred) throw new BadRequestException('No Proxmox credentials stored for this cluster');

    const password = await this.credentialsService.decryptPassword(cred.id);
    const login = cred.username ?? '';
    const at = login.lastIndexOf('@');
    const username = at > 0 ? login.slice(0, at) : login;
    const realm = at > 0 ? login.slice(at + 1) : 'pam';

    return { cluster, username, realm, password };
  }

  private async getTicket(clusterId: string): Promise<ProxmoxTicketAuth> {
    const cached = this.ticketCache.get(clusterId);
    if (cached && cached.expiresAt > new Date()) return cached.auth;

    const { cluster, username, realm, password } = await this.getClusterAuth(clusterId);
    const client = axios.create({
      baseURL: `${cluster.apiUrl}/api2/json`,
      httpsAgent: await this.transport(cluster),
      proxy: false,
      maxRedirects: 0,
      timeout: 15000,
    });

    try {
      // In the form body, never the query string: a URL ends up in pveproxy and proxy access logs (IW-AUD-023)
      const resp = await client.post('/access/ticket', new URLSearchParams({ username: `${username}@${realm}`, password }).toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      const auth: ProxmoxTicketAuth = {
        ticket: resp.data.data.ticket,
        csrfPreventionToken: resp.data.data.CSRFPreventionToken,
      };
      this.ticketCache.set(clusterId, { auth, expiresAt: new Date(Date.now() + 90 * 60 * 1000) });
      return auth;
    } catch (err) {
      throw new InternalServerErrorException(`Proxmox authentication failed: ${errMsg(err, 'unknown error')}`);
    }
  }

  private async buildClient(clusterId: string): Promise<AxiosInstance> {
    const auth = await this.getTicket(clusterId);
    const cluster = await this.prisma.proxmoxCluster.findUnique({ where: { id: clusterId } });
    if (!cluster) throw new NotFoundException('Proxmox cluster not found');

    return axios.create({
      baseURL: `${cluster.apiUrl}/api2/json`,
      httpsAgent: await this.transport(cluster),
      proxy: false,
      maxRedirects: 0,
      timeout: 20000,
      headers: { Cookie: `PVEAuthCookie=${auth.ticket}`, CSRFPreventionToken: auth.csrfPreventionToken },
    });
  }

  // ── Clusters ───────────────────────────────────────────────────────────────

  async listClusters(orgId: string) {
    const clusters = await this.prisma.proxmoxCluster.findMany({
      where: { organizationId: orgId, isActive: true },
      include: {
        nodes: {
          include: { asset: { select: { hostname: true, ipAddress: true } }, vms: { select: { id: true, vmType: true } } },
          orderBy: { nodeName: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return {
      items: clusters.map((c) => ({
        id: c.id,
        name: c.name,
        apiUrl: c.apiUrl,
        lastSyncAt: c.lastSyncAt?.toISOString() ?? null,
        nodes: c.nodes.map((n) => ({
          id: n.id,
          name: n.nodeName,
          clusterId: c.id,
          status: n.status === 'online' ? 'online' : n.status === 'offline' ? 'offline' : 'unknown',
          cpuUsage: n.cpuUsage ?? 0,
          cpuCount: n.cpuCount ?? 0,
          memoryUsedBytes: n.usedMemory ? Number(n.usedMemory) : 0,
          memoryTotalBytes: n.totalMemory ? Number(n.totalMemory) : 0,
          diskUsedBytes: n.usedDisk ? Number(n.usedDisk) : 0,
          diskTotalBytes: n.totalDisk ? Number(n.totalDisk) : 0,
          uptime: n.uptime ? Number(n.uptime) : undefined,
          pveVersion: n.pveVersion ?? undefined,
          vmCount: n.vms.filter((v) => v.vmType === 'QEMU').length,
          ctCount: n.vms.filter((v) => v.vmType === 'LXC').length,
        })),
      })),
    };
  }

  async addCluster(orgId: string, dto: AddClusterDto, userId: string) {
    if (!dto?.name || !dto?.host || !dto?.username || !dto?.password) {
      throw new BadRequestException('name, host, username and password are required');
    }
    const port = dto.port || 8006;
    const realm = dto.realm || 'pam';
    const host = dto.host.replace(/^https?:\/\//, '').replace(/[/:].*$/, '');

    const cluster = await this.prisma.$transaction(async (tx) => {
      const created = await tx.proxmoxCluster.create({
        data: {
          name: dto.name,
          apiUrl: `https://${host}:${port}`,
          port,
          verifySsl: dto.verifySsl ?? false,
          organizationId: orgId,
        },
      });
      // The cluster entry point is modelled as a PROXMOX_NODE asset that carries the API credentials
      const asset = await tx.asset.create({
        data: {
          organizationId: orgId,
          hostname: host,
          ipAddress: host,
          assetType: 'PROXMOX_NODE',
          vendor: 'Proxmox',
          model: 'Proxmox VE',
          status: 'UNKNOWN',
        },
      });
      await tx.proxmoxNode.create({ data: { assetId: asset.id, clusterId: created.id, nodeName: host } });
      return { created, assetId: asset.id };
    });

    await this.credentialsService.create(cluster.assetId, {
      type: 'PROXMOX',
      username: `${dto.username}@${realm}`,
      password: dto.password,
      port,
      isDefault: true,
    });

    this.logger.log(`Proxmox cluster added: ${dto.name} (${host}) by user ${userId}`);

    let syncError: string | undefined;
    try {
      await this.syncCluster(cluster.created.id, orgId);
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Initial sync for cluster ${cluster.created.id} failed: ${syncError}`);
    }

    return { ...cluster.created, syncError };
  }

  async deleteCluster(clusterId: string, orgId: string) {
    const cluster = await this.prisma.proxmoxCluster.findFirst({
      where: { id: clusterId, organizationId: orgId },
      include: { nodes: { select: { assetId: true } } },
    });
    if (!cluster) throw new NotFoundException('Proxmox cluster not found');

    await this.prisma.$transaction([
      this.prisma.asset.deleteMany({ where: { id: { in: cluster.nodes.map((n) => n.assetId) } } }),
      this.prisma.proxmoxCluster.delete({ where: { id: clusterId } }),
    ]);
    this.ticketCache.delete(clusterId);
    return { message: 'Proxmox cluster removed' };
  }

  async syncCluster(clusterId: string, orgId: string) {
    const cluster = await this.prisma.proxmoxCluster.findFirst({
      where: { id: clusterId, organizationId: orgId },
      include: { nodes: true },
    });
    if (!cluster) throw new NotFoundException('Proxmox cluster not found');

    const client = await this.buildClient(clusterId);

    let nodes: PveNode[];
    let version: string | undefined;
    try {
      const [nodesResp, versionResp] = await Promise.all([
        client.get('/nodes'),
        client.get('/version').catch(() => null),
      ]);
      nodes = (nodesResp.data?.data ?? []) as PveNode[];
      version = versionResp?.data?.data?.version;
    } catch (err) {
      throw new InternalServerErrorException(`Proxmox sync failed: ${errMsg(err, 'unknown error')}`);
    }

    const existingByName = new Map(cluster.nodes.map((n) => [n.nodeName, n]));
    const realNames = new Set(nodes.map((n) => n.node));
    // The placeholder node created at addCluster (named after the host) is renamed to the first real node
    let placeholder = cluster.nodes.find((n) => !realNames.has(n.nodeName));

    let vmTotal = 0;
    for (const pve of nodes) {
      let node = existingByName.get(pve.node);
      const nodeData = {
        status: pve.status ?? 'unknown',
        cpuCount: pve.maxcpu ?? null,
        cpuUsage: pve.cpu ?? null,
        totalMemory: pve.maxmem != null ? BigInt(Math.round(pve.maxmem)) : null,
        usedMemory: pve.mem != null ? BigInt(Math.round(pve.mem)) : null,
        totalDisk: pve.maxdisk != null ? BigInt(Math.round(pve.maxdisk)) : null,
        usedDisk: pve.disk != null ? BigInt(Math.round(pve.disk)) : null,
        uptime: pve.uptime != null ? BigInt(Math.round(pve.uptime)) : null,
        pveVersion: version ?? null,
        lastSyncAt: new Date(),
      };

      if (!node && placeholder) {
        node = await this.prisma.proxmoxNode.update({
          where: { id: placeholder.id },
          data: { nodeName: pve.node, ...nodeData },
        });
        await this.prisma.asset.update({ where: { id: node.assetId }, data: { hostname: pve.node } });
        placeholder = undefined;
      } else if (!node) {
        const asset = await this.prisma.asset.create({
          data: {
            organizationId: orgId,
            hostname: pve.node,
            assetType: 'PROXMOX_NODE',
            vendor: 'Proxmox',
            model: 'Proxmox VE',
          },
        });
        node = await this.prisma.proxmoxNode.create({ data: { assetId: asset.id, clusterId, nodeName: pve.node, ...nodeData } });
      } else {
        node = await this.prisma.proxmoxNode.update({ where: { id: node.id }, data: nodeData });
      }
      existingByName.set(pve.node, node);

      await this.prisma.asset.update({
        where: { id: node.assetId },
        data: {
          status: pve.status === 'online' ? 'ONLINE' : pve.status === 'offline' ? 'OFFLINE' : 'UNKNOWN',
          lastSeenAt: pve.status === 'online' ? new Date() : undefined,
          osVersion: version ? `Proxmox VE ${version}` : undefined,
        },
      });

      vmTotal += await this.syncGuests(client, node.id, pve.node);
    }

    await this.prisma.proxmoxCluster.update({ where: { id: clusterId }, data: { lastSyncAt: new Date() } });
    return { synced: true, nodes: nodes.length, vms: vmTotal };
  }

  private async syncGuests(client: AxiosInstance, nodeId: string, nodeName: string): Promise<number> {
    const [qemu, lxc] = await Promise.all([
      client.get(`/nodes/${nodeName}/qemu`).then((r) => (r.data?.data ?? []) as PveGuest[]).catch(() => [] as PveGuest[]),
      client.get(`/nodes/${nodeName}/lxc`).then((r) => (r.data?.data ?? []) as PveGuest[]).catch(() => [] as PveGuest[]),
    ]);

    const guests: Array<PveGuest & { vmType: ProxmoxVmType }> = [
      ...qemu.map((g) => ({ ...g, vmType: 'QEMU' as ProxmoxVmType })),
      ...lxc.map((g) => ({ ...g, vmType: 'LXC' as ProxmoxVmType })),
    ];

    for (const g of guests) {
      const data = {
        name: g.name ?? `vm-${g.vmid}`,
        vmType: g.vmType,
        status: g.status ?? 'unknown',
        cpuCount: g.cpus ?? null,
        cpuUsage: g.cpu ?? null,
        memoryMB: g.maxmem != null ? Math.round(g.maxmem / (1024 * 1024)) : null,
        memoryUsage: g.maxmem ? (g.mem ?? 0) / g.maxmem : null,
        diskGB: g.maxdisk != null ? Math.round((g.maxdisk / (1024 * 1024 * 1024)) * 10) / 10 : null,
        uptime: g.uptime != null ? BigInt(Math.round(g.uptime)) : null,
        template: g.template === 1 || g.template === true,
        tags: g.tags ? g.tags.split(';').filter(Boolean) : [],
      };
      await this.prisma.proxmoxVM.upsert({
        where: { nodeId_vmId: { nodeId, vmId: g.vmid } },
        create: { nodeId, vmId: g.vmid, ...data },
        update: data,
      });
    }

    await this.prisma.proxmoxVM.deleteMany({ where: { nodeId, vmId: { notIn: guests.map((g) => g.vmid) } } });
    return guests.length;
  }

  // ── Nodes / VMs ────────────────────────────────────────────────────────────

  async getNodes(clusterId: string, orgId: string, pagination: PaginationDto) {
    await this.prisma.proxmoxCluster.findFirstOrThrow({ where: { id: clusterId, organizationId: orgId } });

    const where = { clusterId };
    const [items, total] = await Promise.all([
      this.prisma.proxmoxNode.findMany({ where, orderBy: { nodeName: 'asc' }, skip: pagination.skip, take: pagination.limit }),
      this.prisma.proxmoxNode.count({ where }),
    ]);
    return paginate(items.map((n) => ({ ...n, totalMemory: n.totalMemory?.toString(), usedMemory: n.usedMemory?.toString(), totalDisk: n.totalDisk?.toString(), usedDisk: n.usedDisk?.toString(), uptime: n.uptime?.toString() })), total, pagination);
  }

  private serializeVm(v: Prisma.ProxmoxVMGetPayload<{ include: { node: { select: { nodeName: true } } } }>) {
    return {
      id: v.id,
      vmid: v.vmId,
      name: v.name,
      nodeId: v.nodeId,
      nodeName: v.node.nodeName,
      type: v.vmType === 'LXC' ? 'lxc' : 'qemu',
      status: v.status ?? 'unknown',
      cpus: v.cpuCount ?? 0,
      maxmem: (v.memoryMB ?? 0) * 1024 * 1024,
      maxdisk: (v.diskGB ?? 0) * 1024 * 1024 * 1024,
      uptime: v.uptime ? Number(v.uptime) : undefined,
      cpu: v.cpuUsage ?? undefined,
      mem: v.memoryUsage != null && v.memoryMB ? v.memoryUsage * v.memoryMB * 1024 * 1024 : undefined,
      ip: v.ipAddress ?? undefined,
      template: v.template,
    };
  }

  async getVMs(nodeId: string, orgId: string, pagination: PaginationDto) {
    const node = await this.prisma.proxmoxNode.findFirst({
      where: { id: nodeId, cluster: { organizationId: orgId } },
    });
    if (!node) throw new NotFoundException('Proxmox node not found');

    const where = { nodeId };
    const [items, total] = await Promise.all([
      this.prisma.proxmoxVM.findMany({
        where,
        include: { node: { select: { nodeName: true } } },
        orderBy: { vmId: 'asc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.proxmoxVM.count({ where }),
    ]);
    return paginate(items.map((v) => this.serializeVm(v)), total, pagination);
  }

  async vmActionById(dbVmId: string, orgId: string, action: VmAction) {
    if (!VM_ACTIONS.includes(action)) throw new BadRequestException(`Unknown VM action: ${action}`);

    const vm = await this.prisma.proxmoxVM.findFirst({
      where: { id: dbVmId, node: { cluster: { organizationId: orgId } } },
      include: {
        node: { select: { nodeName: true, clusterId: true, asset: { select: { id: true, customerId: true, datacenter: true, rack: true, tags: true, suspendedAt: true } } } },
      },
    });
    if (!vm || !vm.node.clusterId) throw new NotFoundException('Proxmox VM not found');
    // Power permission and scope on the node's server, as for a physical server (IW-AUD-038)
    if (vm.node.asset) await this.access.assertCan(vm.node.asset, 'power');
    else await this.access.assertUnrestricted();

    const client = await this.buildClient(vm.node.clusterId);
    const kind = vm.vmType === 'LXC' ? 'lxc' : 'qemu';
    try {
      const resp = await client.post(`/nodes/${vm.node.nodeName}/${kind}/${vm.vmId}/status/${action}`);
      const optimistic = action === 'start' || action === 'resume' ? 'running' : action === 'suspend' ? 'paused' : action === 'reboot' ? 'running' : 'stopped';
      await this.prisma.proxmoxVM.update({ where: { id: vm.id }, data: { status: optimistic } });
      return { success: true, vmId: vm.vmId, action, upid: resp.data?.data };
    } catch (err) {
      throw new InternalServerErrorException(`VM action '${action}' failed: ${errMsg(err, 'unknown error')}`);
    }
  }

  async vmAction(vmId: string, nodeId: string, orgId: string, action: VmAction) {
    const vm = await this.prisma.proxmoxVM.findFirst({
      where: { nodeId, vmId: Number(vmId), node: { cluster: { organizationId: orgId } } },
    });
    if (!vm) throw new NotFoundException('Proxmox VM not found');
    return this.vmActionById(vm.id, orgId, action);
  }

  async getNodeMetrics(nodeId: string, orgId: string) {
    const node = await this.prisma.proxmoxNode.findFirst({ where: { id: nodeId, cluster: { organizationId: orgId } } });
    if (!node || !node.clusterId) throw new NotFoundException('Proxmox node not found');

    const client = await this.buildClient(node.clusterId);
    try {
      const [statusResp, rrdDataResp] = await Promise.all([
        client.get(`/nodes/${node.nodeName}/status`),
        client.get(`/nodes/${node.nodeName}/rrddata`, { params: { timeframe: 'hour' } }),
      ]);
      return { status: statusResp.data.data, rrdData: rrdDataResp.data.data, collectedAt: new Date() };
    } catch (err) {
      throw new InternalServerErrorException(`Failed to get node metrics: ${errMsg(err, 'unknown error')}`);
    }
  }
}
