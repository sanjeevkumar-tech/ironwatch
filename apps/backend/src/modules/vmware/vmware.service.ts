import { Injectable, NotFoundException, InternalServerErrorException, Logger } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import * as https from 'https';
import { isIP } from 'net';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';
import { AssetsService } from '../assets/assets.service';
import { CredentialsService } from '../assets/credentials.service';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { AccessService } from '../../common/access/access.service';
import { assertDirectBmcAllowed } from '../../common/utils/network-policy';
import { bmcLookup, verifyTls } from '../../common/utils/bmc-http';

export type VmPowerAction = 'start' | 'stop' | 'suspend' | 'reset';

@Injectable()
export class VmwareService {
  private readonly logger = new Logger(VmwareService.name);
  private readonly sessions = new Map<string, { client: AxiosInstance; sessionId: string }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly assetsService: AssetsService,
    private readonly credentialsService: CredentialsService,
    private readonly tunnel: AgentTunnelService,
    private readonly access: AccessService,
  ) {}

  private async buildVsphereClient(assetId: string, orgId: string): Promise<AxiosInstance> {
    const cacheKey = `${assetId}-${orgId}`;

    if (this.sessions.has(cacheKey)) {
      return this.sessions.get(cacheKey)!.client;
    }

    const asset = await this.assetsService.findOne(assetId, orgId);
    const credentials = await this.credentialsService.findByAsset(assetId);
    const cred = credentials.find((c) => c.type === 'VMWARE') || credentials[0];
    if (!cred) throw new NotFoundException('No VMware credentials found for asset');

    const host = (asset.ipAddress ?? '').trim();
    if (!host) throw new NotFoundException('This VMware host has no address');
    // A vCenter in a private network only through its DC agent; a direct one under the same
    // private-address policy as BMCs, re-checked when the name resolves (IW-AUD-022)
    if (!asset.agentId) await assertDirectBmcAllowed(host);
    const password = await this.credentialsService.decryptPassword(cred.id);
    const baseUrl = `https://${isIP(host) === 6 ? `[${host}]` : host}/api`;

    const httpClient = axios.create({
      baseURL: baseUrl,
      httpsAgent: asset.agentId
        ? this.tunnel.httpsAgentFor(asset.agentId)
        : new https.Agent({ rejectUnauthorized: verifyTls('VMWARE_VERIFY_SSL'), lookup: bmcLookup }),
      proxy: false,
      maxRedirects: 0,
      timeout: 20000,
    });

    // vSphere REST API session auth
    try {
      const sessionResp = await httpClient.post('/session', {}, {
        auth: { username: cred.username ?? '', password },
      });
      const sessionId = sessionResp.data;
      httpClient.defaults.headers.common['vmware-api-session-id'] = sessionId;
      this.sessions.set(cacheKey, { client: httpClient, sessionId });
      return httpClient;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new InternalServerErrorException(`VMware authentication failed: ${msg}`);
    }
  }

  async discoverHost(orgId: string, assetId: string) {
    const client = await this.buildVsphereClient(assetId, orgId);
    try {
      const [hostsResp, datastoresResp, networksResp] = await Promise.all([
        client.get('/vcenter/host'),
        client.get('/vcenter/datastore'),
        client.get('/vcenter/network'),
      ]);

      const data = {
        hosts: hostsResp.data,
        datastores: datastoresResp.data,
        networks: networksResp.data,
      };

      await this.prisma.asset.update({
        where: { id: assetId },
        data: {
          vmwareHostData: {
            upsert: {
              create: { datastores: data.datastores as object, networks: data.networks as object, lastSyncAt: new Date() },
              update: { datastores: data.datastores as object, networks: data.networks as object, lastSyncAt: new Date() },
            },
          },
        },
      });

      return data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new InternalServerErrorException(`VMware host discovery failed: ${msg}`);
    }
  }

  async syncHost(assetId: string, orgId: string) {
    return this.discoverHost(orgId, assetId);
  }

  async getVMs(hostId: string, orgId: string, pagination: PaginationDto) {
    const asset = await this.assetsService.findOne(hostId, orgId);
    const client = await this.buildVsphereClient(hostId, orgId);

    try {
      const resp = await client.get('/vcenter/vm', {
        params: { hosts: asset.ipAddress },
      });

      const vms: unknown[] = Array.isArray(resp.data) ? resp.data : [];
      const start = pagination.skip;
      const end = start + (pagination.limit ?? 20);
      const paged = vms.slice(start, end);

      return paginate(paged, vms.length, pagination);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new InternalServerErrorException(`Failed to get VMs: ${msg}`);
    }
  }

  /** The host asset of a VM stored for this organization; 404 for anything else. */
  async hostOfVm(vmId: string, orgId: string): Promise<string> {
    const vm = await this.prisma.vMwareVM.findFirst({ where: { id: vmId, host: { asset: { organizationId: orgId } } }, select: { host: { select: { assetId: true } } } });
    if (!vm?.host?.assetId) throw new NotFoundException('VM not found');
    return vm.host.assetId;
  }

  private async vmPowerAction(vmId: string, hostId: string, orgId: string, action: VmPowerAction) {
    const host = await this.assetsService.findOne(hostId, orgId);
    // Every route lands here: power permission and scope on the host server (IW-AUD-038). The VM id is
    // only ever sent to this host's own vCenter/ESXi session, so it cannot reach another host's VMs.
    await this.access.assertCan(host, 'power');
    const client = await this.buildVsphereClient(hostId, orgId);

    try {
      await client.post(`/vcenter/vm/${vmId}/power/${action}`);
      return { success: true, vm: vmId, action };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new InternalServerErrorException(`VM power action '${action}' failed: ${msg}`);
    }
  }

  async powerOnVM(vmId: string, hostId: string, orgId: string) {
    return this.vmPowerAction(vmId, hostId, orgId, 'start');
  }

  async powerOffVM(vmId: string, hostId: string, orgId: string) {
    return this.vmPowerAction(vmId, hostId, orgId, 'stop');
  }

  async suspendVM(vmId: string, hostId: string, orgId: string) {
    return this.vmPowerAction(vmId, hostId, orgId, 'suspend');
  }

  async rebootVM(vmId: string, hostId: string, orgId: string) {
    return this.vmPowerAction(vmId, hostId, orgId, 'reset');
  }

  async listHosts(orgId: string) {
    const assets = await this.prisma.asset.findMany({
      // Only the hosts in the user's scope (IW-AUD-065)
      where: { AND: [{ organizationId: orgId, OR: [{ assetType: 'VMWARE_HOST' }, { vmwareHostData: { isNot: null } }] }, await this.access.assetWhere()] },
      include: { vmwareHostData: { include: { vms: { select: { id: true } } } } },
      orderBy: { createdAt: 'asc' },
    });
    return {
      items: assets.map((a) => {
        const h = a.vmwareHostData;
        const connection = h?.connectionState ?? (a.status === 'ONLINE' ? 'connected' : a.status === 'OFFLINE' ? 'disconnected' : 'notResponding');
        return {
          id: a.id,
          hostname: a.hostname ?? a.ipAddress ?? a.id,
          ipAddress: a.ipAddress ?? '',
          version: h?.esxiVersion ?? a.osVersion ?? 'Unknown',
          status: connection === 'connected' ? 'connected' : connection === 'notResponding' ? 'notResponding' : 'disconnected',
          cpuUsageMhz: 0,
          cpuTotalMhz: h?.cpuMhz ?? 0,
          memoryUsageMb: 0,
          memoryTotalMb: h?.memorySize ? Math.round(Number(h.memorySize) / (1024 * 1024)) : 0,
          vmCount: h?.vms.length ?? 0,
          datastores: Array.isArray(h?.datastores) ? (h!.datastores as unknown[]).length : 0,
          lastSeen: (h?.lastSyncAt ?? a.lastSeenAt)?.toISOString(),
        };
      }),
    };
  }

  async getHostMetrics(assetId: string, orgId: string) {
    await this.assetsService.findOne(assetId, orgId);
    const client = await this.buildVsphereClient(assetId, orgId);

    try {
      const [cpuResp, memResp, storageResp] = await Promise.all([
        client.get('/vcenter/host/stats/cpu'),
        client.get('/vcenter/host/stats/memory'),
        client.get('/vcenter/datastore'),
      ]);

      return {
        cpu: cpuResp.data,
        memory: memResp.data,
        storage: storageResp.data,
        collectedAt: new Date(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new InternalServerErrorException(`Failed to get host metrics: ${msg}`);
    }
  }
}
